import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app/app';
import { MemoryPersistence } from '../server/cqrs/core';
import { Integrations } from '../server/integrations';
import { CloudflareService } from '../server/integrations/cloudflare';
import { GitHubService } from '../server/integrations/github';
import { MockProvider } from '../server/providers/mock';
import { ProviderRegistry } from '../server/providers/registry';
import type { ConnectionView, SessionDetail } from '../server/projections/views';

const tmp = mkdtempSync(join(tmpdir(), 'iffectui-dashboard-cf-'));
const state = join(tmp, 'wrangler.json');
process.env.CLOUDFLARE_CLI_PATH = new URL('./fixtures/fake-wrangler.mjs', import.meta.url).pathname;
process.env.FAKE_WRANGLER_STATE = state;
after(() => rmSync(tmp, { recursive: true, force: true }));

const until = async (fn: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); }
};
const calls = () => JSON.parse(readFileSync(state, 'utf8')).calls as { args: string[]; token: string | null; account: string | null }[];

async function setup() {
  const integrations = new Integrations({ github: new GitHubService(join(tmp, 'ws')), cloudflare: new CloudflareService() });
  const app = await createApp({ persistence: new MemoryPersistence(), providers: new ProviderRegistry([new MockProvider()]), integrations });
  const send = (type: string, payload: Record<string, unknown> = {}) => app.commands.dispatch({ type, payload }, (payload.sessionId as string) ?? 'global');
  const get = (sessionId: string) => app.queries.ask<SessionDetail>('GetSession', { sessionId })!;
  const conn = (id: string) => app.queries.ask<ConnectionView[]>('ListConnections', {}).find((c) => c.id === id)!;
  return { app, send, get, conn };
}

test('Cloudflare Pages is set up in Connections and checked with wrangler', async () => {
  const t = await setup();
  assert.equal(t.conn('cloudflare').enabled, false);
  await assert.rejects(t.send('SetConnectionEnabled', { connectionId: 'cloudflare', enabled: true }), /Fill in Pages project/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { project: 'My Site!' } }), /lowercase letters/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { outputDir: '../elsewhere' } }), /inside the working copy/);
  await assert.rejects(t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { apiTokenEnv: 'cf-secret token' } }), /environment variable name/);
  await t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { project: 'my-site' } });
  await t.send('SetConnectionEnabled', { connectionId: 'cloudflare', enabled: true });

  const ok = await t.app.integrations.check('cloudflare', t.conn('cloudflare').config);
  assert.equal(ok.ok, true, ok.detail);
  assert.ok(ok.checks.some((c) => c.label === 'Signed in' && c.value === 'octo@example.com'));

  process.env.FAKE_WRANGLER_LOGGED_OUT = '1';
  const out = await t.app.integrations.check('cloudflare', { ...t.conn('cloudflare').config, project: 'other' });
  delete process.env.FAKE_WRANGLER_LOGGED_OUT;
  assert.equal(out.ok, false);
  assert.match(out.detail, /wrangler login/);
  await t.app.close();
});

test('a folder is deployed to Cloudflare Pages and the URL is recorded', async () => {
  const t = await setup();
  const site = join(tmp, 'site');
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, 'index.html'), '<h1>hi</h1>');
  const sessionId = (await t.send('CreateSession', { name: 'Site', plannerProvider: 'mock' })).events[0].streamId;

  await assert.rejects(t.send('DeploySite', { sessionId, dir: site }), /Cloudflare Pages is off/);
  process.env.MY_CF_TOKEN = 'token-value';
  await t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { project: 'my-site', accountId: 'acc123', apiTokenEnv: 'MY_CF_TOKEN' } });
  await t.send('SetConnectionEnabled', { connectionId: 'cloudflare', enabled: true });
  await assert.rejects(t.send('DeploySite', { sessionId, dir: 'relative/path' }), /absolute path/);
  await assert.rejects(t.send('DeploySite', { sessionId }), /Choose a run or a folder/);

  await t.send('DeploySite', { sessionId, dir: site });
  await until(() => t.get(sessionId).deployments[0]?.status === 'live');
  const d = t.get(sessionId).deployments[0];
  assert.equal(d.url, 'https://abc123.my-site.pages.dev');
  assert.equal(d.branch, 'main');
  const deploy = calls().find((c) => c.args[1] === 'deploy')!;
  assert.deepEqual(deploy.args, ['pages', 'deploy', site, '--project-name', 'my-site', '--branch', 'main', '--commit-dirty=true']);
  // The token comes from the named variable and is never written to the event log.
  assert.equal(deploy.token, 'token-value');
  assert.equal(deploy.account, 'acc123');
  assert.ok(!JSON.stringify(t.app.store.readAll()).includes('token-value'));

  // A second deploy reuses the project (wrangler says it already exists) and a preview branch gets its alias URL.
  await t.send('DeploySite', { sessionId, dir: site, branch: 'preview' });
  await until(() => t.get(sessionId).deployments[0]?.status === 'live' && t.get(sessionId).deployments.length === 2);
  assert.equal(t.get(sessionId).deployments[0].url, 'https://preview.my-site.pages.dev');

  // Failures are recorded with wrangler's message.
  process.env.FAKE_WRANGLER_FAIL = '1';
  await t.send('DeploySite', { sessionId, dir: site });
  await until(() => t.get(sessionId).deployments[0]?.status === 'failed');
  delete process.env.FAKE_WRANGLER_FAIL;
  assert.match(t.get(sessionId).deployments[0].error!, /Upload failed/);

  await t.send('DeploySite', { sessionId, dir: join(tmp, 'missing') });
  await until(() => t.get(sessionId).deployments[0]?.status === 'failed');
  assert.match(t.get(sessionId).deployments[0].error!, /not a folder/);
  await t.app.close();
});

test('sessions can be renamed', async () => {
  const t = await setup();
  const sessionId = (await t.send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  await t.send('RenameSession', { sessionId, name: 'Website launch' });
  assert.equal(t.get(sessionId).name, 'Website launch');
  await assert.rejects(t.send('RenameSession', { sessionId, name: '  ' }), /name/);
  await t.app.close();
});
