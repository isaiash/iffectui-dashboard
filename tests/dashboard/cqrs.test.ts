import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../server/app/app';
import { MemoryPersistence } from '../../server/cqrs/core';
import { ProviderRegistry } from '../../server/providers/registry';
import { MockProvider } from '../../server/providers/mock';
import type { SessionDetail } from '../../server/projections/views';

const fast = () => new ProviderRegistry([new MockProvider()]);
const until = async (fn: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); }
};

async function setup(persistence = new MemoryPersistence()) {
  const app = await createApp({ persistence, providers: fast() });
  const send = (type: string, payload: Record<string, unknown> = {}) => app.commands.dispatch({ type, payload }, (payload.sessionId as string) ?? 'global');
  const get = (sessionId: string) => app.queries.ask<SessionDetail>('GetSession', { sessionId });
  return { app, send, get };
}

test('a request is planned, confirmed and run to completion', async () => {
  const { app, send, get } = await setup();
  const created = await send('CreateSession', { name: 'Demo', plannerProvider: 'mock' });
  const sessionId = created.events[0].streamId;
  await send('RequestCrew', { sessionId, prompt: 'Write a short blog post about event sourcing' });
  assert.equal(get(sessionId).phase, 'planning');
  await until(() => get(sessionId).phase === 'proposed');

  const proposal = get(sessionId).currentProposal!;
  assert.ok(proposal.plan!.agents.length >= 2);
  // Nothing runs before the user confirms.
  assert.equal(get(sessionId).runs.length, 0);

  await send('ConfirmCrew', { sessionId, proposalId: proposal.id });
  await until(() => get(sessionId).phase === 'done', 30_000);
  const run = get(sessionId).activeRun!;
  assert.ok(run.agents.every((a) => a.status === 'done'));
  assert.ok(run.result && run.result.length > 10);
  assert.ok(run.totals.outputTokens > 0);
  await app.close();
});

test('commands that break a rule are rejected and append nothing', async () => {
  const { app, send, get } = await setup();
  const sessionId = (await send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  const before = app.store.position;
  await assert.rejects(send('ConfirmCrew', { sessionId, proposalId: 'p_missing' }), /not found/);
  await assert.rejects(send('RequestCrew', { sessionId, prompt: 'x' }), /prompt/);
  await send('ArchiveSession', { sessionId });
  await assert.rejects(send('RequestCrew', { sessionId, prompt: 'Plan a launch' }), /archived/);
  assert.equal(app.store.position, before + 1);
  assert.equal(get(sessionId).status, 'archived');
  await app.close();
});

test('a failed agent blocks the run until it is retried', async () => {
  const { app, send, get } = await setup();
  const sessionId = (await send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  await send('RequestCrew', { sessionId, prompt: 'Write a release note #fail' });
  await until(() => get(sessionId).phase === 'proposed');
  await send('ConfirmCrew', { sessionId, proposalId: get(sessionId).currentProposal!.id });
  await until(() => get(sessionId).phase === 'needs_attention', 30_000);
  const failed = get(sessionId).activeRun!.agents.find((a) => a.status === 'failed')!;
  assert.match(failed.error!, /Simulated failure/);
  await send('RetryAgent', { sessionId, runId: get(sessionId).activeRun!.id, agentId: failed.spec.id });
  await until(() => get(sessionId).phase === 'done', 30_000);
  assert.equal(get(sessionId).activeRun!.agents.find((a) => a.spec.id === failed.spec.id)!.attempt, 2);
  await app.close();
});

test('stopping a run aborts running agents', async () => {
  const { app, send, get } = await setup();
  const sessionId = (await send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  await send('RequestCrew', { sessionId, prompt: 'Build a REST API for todos' });
  await until(() => get(sessionId).phase === 'proposed');
  await send('ConfirmCrew', { sessionId, proposalId: get(sessionId).currentProposal!.id });
  await until(() => get(sessionId).running > 0);
  const runId = get(sessionId).activeRun!.id;
  await send('StopRun', { sessionId, runId });
  const position = app.store.position;
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(get(sessionId).phase, 'stopped');
  // Output from the aborted attempt is dropped, so the log does not grow.
  assert.equal(app.store.position, position);
  await app.close();
});

test('read models are rebuilt from the event log alone', async () => {
  const persistence = new MemoryPersistence();
  const first = await setup(persistence);
  const sessionId = (await first.send('CreateSession', { name: 'Replay', plannerProvider: 'mock' })).events[0].streamId;
  await first.send('RenameSession', { sessionId, name: 'Replayed' });
  await first.send('RequestCrew', { sessionId, prompt: 'Compare three pricing models' });
  await until(() => first.get(sessionId).phase === 'proposed');
  const snapshot = JSON.stringify(first.get(sessionId));
  await first.app.close();

  const second = await setup(persistence);
  assert.equal(JSON.stringify(second.get(sessionId)), snapshot);
  await second.app.close();
});

test('provider CLIs never see API keys, so they use the subscription login', async () => {
  const { subscriptionEnv } = await import('../../server/providers/cli');
  process.env.ANTHROPIC_API_KEY = 'sk-test';
  process.env.OPENAI_API_KEY = 'sk-test';
  const env = subscriptionEnv();
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.ok(env.PATH);
  delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
});

test('the Claude provider drives the signed-in CLI and streams its output', async () => {
  process.env.CLAUDE_CLI_PATH = new URL('./fixtures/fake-claude.mjs', import.meta.url).pathname;
  process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
  const { ClaudeProvider } = await import('../../server/providers/claude');
  const claude = new ClaudeProvider();
  const status = await claude.refresh();
  assert.equal(status.configured, true);
  assert.match(status.detail, /subscription \(max\)/);

  const signal = new AbortController().signal;
  const plan = await claude.plan({ prompt: 'Write a note', model: 'opus', available: [{ id: 'claude', models: ['opus', 'sonnet', 'haiku'], defaultModel: 'opus' }], signal });
  assert.deepEqual(plan.agents.map((a) => [a.id, a.model, a.dependsOn]), [['a', 'sonnet', []], ['b', 'haiku', ['a']]]);

  const chunks = [];
  for await (const c of claude.run({ agent: plan.agents[0], prompt: 'Write a note', inputs: [], notes: [], isLead: false, attempt: 1, signal })) chunks.push(c);
  assert.equal(chunks.filter((c) => c.type === 'text').map((c) => (c as any).text).join(''), 'Hello from Claude Code.');
  assert.ok(chunks.some((c) => c.type === 'tool' && c.text === 'Read: README.md'));
  assert.deepEqual(chunks.at(-1), { type: 'usage', inputTokens: 100, outputTokens: 7 });
  delete process.env.ANTHROPIC_API_KEY;
});
