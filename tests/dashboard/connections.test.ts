import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../server/app/app';
import { MemoryPersistence } from '../../server/cqrs/core';
import { defaultSettings, effectiveConnections } from '../../server/domain/connections';
import { Integrations } from '../../server/integrations';
import { GitHubService } from '../../server/integrations/github';
import { HindsightMemory, ObsidianMemory, PostgresMemory } from '../../server/integrations/memory';
import { MockProvider } from '../../server/providers/mock';
import { ProviderRegistry } from '../../server/providers/registry';
import type { AgentProvider } from '../../server/providers/types';
import type { ConnectionView, SessionDetail } from '../../server/projections/views';

const tmp = mkdtempSync(join(tmpdir(), 'agents-dashboard-conn-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const until = async (fn: () => boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); }
};

/** A stand-in for Claude that is "signed in", so turning it on and off can be tested without the CLI. */
function fakeClaude(): AgentProvider {
  const mock = new MockProvider();
  return {
    id: 'claude', label: 'Claude', description: '', models: [{ id: 'opus', label: 'Opus', contextLimit: 1 }, { id: 'sonnet', label: 'Sonnet', contextLimit: 1 }], defaultModel: 'opus',
    status: () => ({ configured: true, detail: 'ok', checks: [] }), plan: (i) => mock.plan(i), run: (i) => mock.run(i),
  };
}

async function setup() {
  const integrations = new Integrations({ github: new GitHubService(join(tmp, 'ws')) });
  const app = await createApp({ persistence: new MemoryPersistence(), providers: new ProviderRegistry([fakeClaude(), new MockProvider()]), integrations });
  const send = (type: string, payload: Record<string, unknown> = {}) => app.commands.dispatch({ type, payload }, (payload.sessionId as string) ?? 'global');
  const get = (sessionId: string) => app.queries.ask<SessionDetail>('GetSession', { sessionId });
  const connections = (sessionId?: string) => app.queries.ask<ConnectionView[]>('ListConnections', { sessionId });
  const conn = (id: string, sessionId?: string) => connections(sessionId).find((c) => c.id === id)!;
  return { app, send, get, connections, conn };
}

test('connections are switched on and off from settings, with checks on their config', async () => {
  const t = await setup();
  assert.deepEqual(t.connections().map((c) => c.id), ['claude', 'codex', 'hindsight', 'postgres', 'obsidian', 'github', 'skills']);
  assert.equal(t.conn('claude').enabled, true);
  assert.equal(t.conn('obsidian').enabled, false);

  await assert.rejects(t.send('SetConnectionEnabled', { connectionId: 'obsidian', enabled: true }), /Fill in Vault folder/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'hindsight', config: { apiKeyEnv: 'hs-live-secret-123' } }), /environment variable name/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'skills', config: { repo: 'not a repo' } }), /owner\/name/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'postgres', config: { table: 'x; drop table y' } }), /plain table name/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'claude', config: { defaultModel: 'gpt' } }), /no model gpt/);

  await t.send('ConfigureConnection', { connectionId: 'obsidian', config: { vaultPath: tmp } });
  await t.send('SetConnectionEnabled', { connectionId: 'obsidian', enabled: true });
  await t.send('SetConnectionEnabled', { connectionId: 'postgres', enabled: true });
  // Long-term memory is one choice: turning PostgreSQL on turned Obsidian off.
  assert.deepEqual(['hindsight', 'postgres', 'obsidian'].map((id) => t.conn(id).enabled), [false, true, false]);

  // A disabled provider cannot plan or run.
  await t.send('ConfigureConnection', { connectionId: 'claude', config: { defaultModel: 'sonnet' } });
  const s1 = (await t.send('CreateSession', {})).events[0];
  assert.deepEqual([(s1.payload as any).plannerProvider, (s1.payload as any).plannerModel], ['claude', 'sonnet'], 'new sessions use the default model from Connections');
  await t.send('SetConnectionEnabled', { connectionId: 'claude', enabled: false });
  await assert.rejects(t.send('ChangePlanner', { sessionId: s1.streamId, plannerProvider: 'claude', plannerModel: 'opus' }), /Claude is turned off/);
  const s2 = (await t.send('CreateSession', {})).events[0];
  assert.equal((s2.payload as any).plannerProvider, 'mock');
  await t.app.close();
});

test('each session can override or switch off the defaults', async () => {
  const t = await setup();
  const sessionId = (await t.send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  await t.send('ConfigureConnection', { connectionId: 'obsidian', config: { vaultPath: join(tmp, 'vault-a') } });
  await t.send('SetConnectionEnabled', { connectionId: 'obsidian', enabled: true });

  // Switch Claude off for this session only.
  await t.send('OverrideSessionConnection', { sessionId, connectionId: 'claude', enabled: false });
  assert.equal(t.conn('claude', sessionId).session!.enabled, false);
  assert.equal(t.conn('claude', sessionId).enabled, true, 'the default does not change');
  await assert.rejects(t.send('ChangePlanner', { sessionId, plannerProvider: 'claude', plannerModel: 'opus' }), /turned off for this session/);

  // Use another vault in this session; empty values fall back to the default.
  await t.send('OverrideSessionConnection', { sessionId, connectionId: 'obsidian', config: { vaultPath: join(tmp, 'vault-b'), folder: '' } });
  const obs = t.conn('obsidian', sessionId).session!;
  assert.deepEqual([obs.source, obs.config.vaultPath, obs.config.folder], ['session', join(tmp, 'vault-b'), 'Agents']);

  // Picking Hindsight for the session switches the inherited Obsidian off for it.
  await t.send('OverrideSessionConnection', { sessionId, connectionId: 'hindsight', enabled: true });
  assert.deepEqual(['hindsight', 'obsidian'].map((id) => t.conn(id, sessionId).session!.enabled), [true, false]);

  await t.send('ResetSessionConnection', { sessionId, connectionId: 'claude' });
  await t.send('OverrideSessionConnection', { sessionId, connectionId: 'hindsight', enabled: null });
  assert.equal(t.conn('claude', sessionId).session!.source, 'default');
  assert.equal(t.conn('obsidian', sessionId).session!.enabled, true);
  assert.deepEqual(Object.keys(t.get(sessionId).overrides), ['obsidian']);

  // Repository and automatic PRs are per session too.
  await assert.rejects(t.send('SetSessionRepository', { sessionId, repo: 'nope' }), /owner\/name/);
  await t.send('ConfigureConnection', { connectionId: 'github', config: { defaultBase: 'develop' } });
  await t.send('SetSessionRepository', { sessionId, repo: 'octo/app' });
  await t.send('SetAutoPr', { sessionId, autoPr: true });
  assert.deepEqual([t.get(sessionId).repo, t.get(sessionId).autoPr], [{ fullName: 'octo/app', baseBranch: 'develop' }, true]);
  await t.send('SetConnectionEnabled', { connectionId: 'github', enabled: false });
  await t.send('RequestCrew', { sessionId, prompt: 'Fix the login bug' });
  await until(() => t.get(sessionId).phase === 'proposed');
  await assert.rejects(t.send('ConfirmCrew', { sessionId, proposalId: t.get(sessionId).currentProposal!.id }), /GitHub is turned off/);
  await t.send('SetSessionRepository', { sessionId, repo: null });
  assert.equal(t.get(sessionId).repo, undefined);
  await t.app.close();
});

test('effective settings merge defaults and overrides without touching the defaults', () => {
  const g = defaultSettings();
  g.obsidian = { enabled: true, config: { vaultPath: '/v', folder: 'Agents' } };
  const eff = effectiveConnections(g, { postgres: { enabled: true }, codex: { enabled: false }, skills: { config: { repo: 'o/skills' } } });
  assert.equal(eff.postgres.enabled, true);
  assert.equal(eff.obsidian.enabled, false);
  assert.equal(eff.codex.enabled, false);
  assert.equal(eff.skills.config.repo, 'o/skills');
  assert.equal(eff.skills.enabled, false);
  assert.equal(g.obsidian.enabled, true);
});

test('Obsidian memory saves each finished run as a note and recalls it in later runs', async () => {
  const vault = join(tmp, 'vault');
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  const obsidian = new ObsidianMemory();
  const status = await obsidian.check({ vaultPath: vault, folder: 'Agents' });
  assert.equal(status.ok, true, status.detail);

  const t = await setup();
  await t.send('ConfigureConnection', { connectionId: 'obsidian', config: { vaultPath: vault, folder: 'Agents' } });
  await t.send('SetConnectionEnabled', { connectionId: 'obsidian', enabled: true });
  const sessionId = (await t.send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  const run = async (prompt: string) => {
    await t.send('RequestCrew', { sessionId, prompt });
    await until(() => t.get(sessionId).phase === 'proposed');
    await t.send('ConfirmCrew', { sessionId, proposalId: t.get(sessionId).currentProposal!.id });
    await until(() => t.get(sessionId).phase === 'done' && Boolean(t.get(sessionId).activeRun!.memory), 60_000);
    return t.get(sessionId).activeRun!;
  };
  const first = await run('Write a pricing page for the Falcon product');
  assert.equal(first.memory!.backend, 'obsidian');
  const notes = readdirSync(join(vault, 'Agents'));
  assert.equal(notes.length, 1);
  const note = readFileSync(join(vault, 'Agents', notes[0]), 'utf8');
  assert.match(note, /^---\nsession: /);
  assert.match(note, /# Write a pricing page for the Falcon product/);

  const second = await run('Update the Falcon pricing page copy');
  const output = second.agents.flatMap((a) => a.output.map((o) => o.text)).join('\n');
  assert.match(output, /Recalled 1 memory from Obsidian/);
  await t.app.close();
});

test('Hindsight memory uses its REST API, with the cloud key read from the environment', async () => {
  const seen: { method?: string; url?: string; auth?: string; body?: any }[] = [];
  const server = createHttpServer(async (req: IncomingMessage, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') return res.end('{"status":"healthy"}');
    if (req.url?.endsWith('/memories/recall')) return res.end(JSON.stringify({ results: [{ id: '1', text: 'Falcon costs $9', type: 'world' }] }));
    if (req.url?.endsWith('/memories')) return res.end('{"success":true}');
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const hs = new HindsightMemory();
  const cloud = { mode: 'cloud', url, bank: 'team', apiKeyEnv: 'TEST_HINDSIGHT_KEY' };

  assert.match((await hs.check(cloud)).detail, /Set TEST_HINDSIGHT_KEY/);
  process.env.TEST_HINDSIGHT_KEY = 'hk-test';
  assert.equal((await hs.check(cloud)).ok, true);
  assert.deepEqual(await hs.recall(cloud, 'pricing'), [{ text: 'Falcon costs $9', source: 'world' }]);
  assert.equal(await hs.retain(cloud, { title: 'T', text: 'body', sessionId: 's1', runId: 'r1', tags: ['x'] }), 'team/s1-r1');
  const retain = seen.find((s) => s.url === '/v1/default/banks/team/memories')!;
  assert.equal(retain.auth, 'Bearer hk-test');
  assert.equal(retain.body.items[0].document_id, 's1-r1');
  assert.equal(seen.find((s) => s.url?.endsWith('/recall'))!.body.query, 'pricing');

  // Local mode never sends the key.
  seen.length = 0;
  await hs.recall({ ...cloud, mode: 'local' }, 'pricing');
  assert.equal(seen[0].auth, undefined);
  delete process.env.TEST_HINDSIGHT_KEY;
  server.close();
  const down = await hs.check({ mode: 'local', url: 'http://127.0.0.1:9', bank: 'b' });
  assert.equal(down.ok, false);
  assert.match(down.detail, /Start Hindsight/);
});

test('PostgreSQL memory reports an unreachable server clearly', async () => {
  const st = await new PostgresMemory().check({ host: '127.0.0.1', port: '9', database: 'agents_memory', user: 'postgres', passwordEnv: '', table: 'agent_memories' });
  assert.equal(st.ok, false);
  assert.match(st.detail, /Cannot use postgres@127\.0\.0\.1:9\/agents_memory/);
});

test('connection checks run through the integrations and are served with the connections', async () => {
  const t = await setup();
  const missing = join(tmp, 'no-such-vault');
  await t.send('ConfigureConnection', { connectionId: 'obsidian', config: { vaultPath: missing } });
  await t.app.checkConnections({ id: 'obsidian' });
  const st = t.conn('obsidian').status;
  assert.equal(st.ok, false);
  assert.match(st.detail, /does not exist/);
  assert.equal(existsSync(missing), false);
  await t.app.close();
});

// Needs a local PostgreSQL: TEST_PG_PORT=5432 npm run test:dashboard (database agents_memory, trust auth).
test('PostgreSQL memory creates its table, retains and recalls with full-text search', { skip: !process.env.TEST_PG_PORT && 'set TEST_PG_PORT to run' }, async () => {
  const pg = new PostgresMemory();
  const table = `mem_test_${Date.now()}`;
  const config = { host: '127.0.0.1', port: process.env.TEST_PG_PORT!, database: 'agents_memory', user: 'postgres', passwordEnv: '', table };
  const st = await pg.check(config);
  assert.equal(st.ok, true, st.detail);
  assert.match(st.detail, /0 memories/);
  const ref = await pg.retain(config, { title: 'Falcon pricing', text: 'We chose usage-based pricing for Falcon.', sessionId: 's1', runId: 'r1', tags: ['demo'] });
  assert.match(ref, new RegExp(`^${table}#\\d+$`));
  await pg.retain(config, { title: 'Hiring plan', text: 'Two engineers in Q3.', sessionId: 's1', runId: 'r2', tags: [] });
  const hits = await pg.recall(config, 'What pricing did we pick for Falcon?');
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /usage-based pricing/);
});
