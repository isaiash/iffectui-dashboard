import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app/app';
import { MemoryPersistence } from '../server/cqrs/core';
import { Integrations } from '../server/integrations';
import { GitHubService } from '../server/integrations/github';
import { MockProvider } from '../server/providers/mock';
import { ProviderRegistry } from '../server/providers/registry';
import type { PullRequestDetail, PullRequestView, SessionDetail } from '../server/projections/views';

const until = async (fn: () => boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 25)); }
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let root: string;
let upstream: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'agents-dashboard-git-'));
  Object.assign(process.env, {
    GIT_REMOTE_BASE: `file://${root}/remote/`,
    GH_CLI_PATH: new URL('./fixtures/fake-gh.mjs', import.meta.url).pathname,
    FAKE_GH_STATE: join(root, 'gh.json'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  });
  // A "GitHub" repository: a bare repo with one commit on main, and a clone to push new commits to main.
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'remote/octo/app.git')]);
  upstream = join(root, 'upstream');
  execFileSync('git', ['clone', '-q', join(root, 'remote/octo/app.git'), upstream], { stdio: 'ignore' });
  writeFileSync(join(upstream, 'README.md'), '# app\n');
  git(upstream, 'add', '-A'); git(upstream, 'commit', '-q', '-m', 'init'); git(upstream, 'push', '-q', 'origin', 'HEAD:main');
});
after(() => { rmSync(root, { recursive: true, force: true }); });

async function setup() {
  const integrations = new Integrations({ github: new GitHubService(join(root, 'workspaces')) });
  const app = await createApp({ persistence: new MemoryPersistence(), providers: new ProviderRegistry([new MockProvider()]), integrations });
  const send = (type: string, payload: Record<string, unknown> = {}) => app.commands.dispatch({ type, payload }, (payload.sessionId as string) ?? 'global');
  const get = (sessionId: string) => app.queries.ask<SessionDetail>('GetSession', { sessionId });
  const prs = (sessionId?: string) => app.queries.ask<PullRequestView[]>('ListPullRequests', { sessionId });
  return { app, send, get, prs };
}

async function runCrew(t: Awaited<ReturnType<typeof setup>>, sessionId: string, prompt: string) {
  await t.send('RequestCrew', { sessionId, prompt });
  await until(() => t.get(sessionId).phase === 'proposed');
  await t.send('ConfirmCrew', { sessionId, proposalId: t.get(sessionId).currentProposal!.id });
  await until(() => t.get(sessionId).phase === 'done', 60_000);
  return t.get(sessionId).activeRun!;
}

test('gh status reports the signed-in account and a mismatch', async () => {
  const gh = new GitHubService(join(root, 'workspaces'));
  const ok = await gh.status('octo');
  assert.equal(ok.ok, true, ok.detail);
  assert.ok(ok.checks.some((c) => c.label === 'Account' && c.value === 'octo'));
  const other = await gh.status('someone-else');
  assert.equal(other.ok, false);
  assert.match(other.detail, /signed in as octo, not someone-else/);
  process.env.FAKE_GH_LOGGED_OUT = '1';
  const out = await gh.status();
  delete process.env.FAKE_GH_LOGGED_OUT;
  assert.equal(out.ok, false);
  assert.match(out.detail, /gh auth login/);
});

test('a run on a repository gets its own working copy, and its changes wait for approval as a pull request', async () => {
  const t = await setup();
  const sessionId = (await t.send('CreateSession', { name: 'Repo work', plannerProvider: 'mock' })).events[0].streamId;
  await t.send('SetSessionRepository', { sessionId, repo: 'https://github.com/octo/app.git' });
  assert.deepEqual(t.get(sessionId).repo, { fullName: 'octo/app', baseBranch: 'main' });

  const run = await runCrew(t, sessionId, 'Write a README section about setup');
  const w = run.workspace!;
  assert.equal(w.status, 'ready');
  assert.equal(w.branch, `agents/${run.id}`);
  assert.ok(existsSync(join(w.path!, 'README.md')), 'the working copy is a checkout of main');
  assert.equal(git(w.path!, 'rev-parse', '--abbrev-ref', 'HEAD'), w.branch);

  // Manual review: the pull request is proposed, not opened.
  await until(() => t.prs(sessionId).length === 1);
  const [pr] = t.prs(sessionId);
  assert.equal(pr.status, 'review');
  assert.equal(pr.title, 'Write a README section about setup');
  assert.ok(pr.files.some((f) => f.path.startsWith('.agents/')), 'the agents\' files are in the pull request');
  assert.ok(pr.additions > 0);
  const detail = t.app.queries.ask<PullRequestDetail>('GetPullRequest', { prId: pr.id });
  assert.match(detail.diff, /\+\+\+ b\/\.agents\//);
  assert.equal(t.get(sessionId).prsInReview, 1);
  assert.equal(JSON.parse(readFileSync(process.env.FAKE_GH_STATE!, 'utf8')).prs.length, 0, 'nothing is opened before you approve');

  // Main moves on; syncing brings the working copy up to date.
  writeFileSync(join(upstream, 'CHANGELOG.md'), '- new on main\n');
  git(upstream, 'add', '-A'); git(upstream, 'commit', '-q', '-m', 'main moves'); git(upstream, 'push', '-q', 'origin', 'HEAD:main');
  const mainSha = git(upstream, 'rev-parse', 'HEAD');
  await t.send('SyncWorkspace', { sessionId, runId: run.id });
  await until(() => t.get(sessionId).activeRun!.workspace!.baseSha === mainSha && !t.get(sessionId).activeRun!.workspace!.syncing);
  assert.ok(existsSync(join(w.path!, 'CHANGELOG.md')), 'the working copy has the new commit from main');

  // Approve: the branch is pushed and the pull request opened with gh.
  await t.send('ApprovePullRequest', { sessionId, prId: pr.id });
  await until(() => t.prs(sessionId)[0].status === 'open');
  const opened = t.prs(sessionId)[0];
  assert.equal(opened.number, 1);
  assert.equal(opened.url, 'https://github.com/octo/app/pull/1');
  assert.match(git(upstream, 'ls-remote', 'origin', w.branch!), new RegExp(`refs/heads/${w.branch}`));
  const ghState = JSON.parse(readFileSync(process.env.FAKE_GH_STATE!, 'utf8'));
  assert.deepEqual([ghState.prs[0].base, ghState.prs[0].head], ['main', w.branch]);
  assert.match(ghState.prs[0].body, /## Crew/);

  await assert.rejects(t.send('ApprovePullRequest', { sessionId, prId: pr.id }), /open/);
  await t.send('MergePullRequest', { sessionId, prId: pr.id });
  await until(() => t.prs(sessionId)[0].status === 'merged');
  assert.equal(JSON.parse(readFileSync(process.env.FAKE_GH_STATE!, 'utf8')).prs[0].method, '--squash');
  assert.equal(t.get(sessionId).prsInReview, 0);
  await t.app.close();
});

test('with automatic PRs the pull request is opened without a review step, and every PR stays listed', async () => {
  const t = await setup();
  const a = (await t.send('CreateSession', { name: 'Auto', plannerProvider: 'mock' })).events[0].streamId;
  await t.send('SetSessionRepository', { sessionId: a, repo: 'octo/app', baseBranch: 'main' });
  await t.send('SetAutoPr', { sessionId: a, autoPr: true });
  await runCrew(t, a, 'Write release notes for version 2');
  await until(() => t.prs(a)[0]?.status === 'open');
  assert.equal(t.prs(a)[0].auto, true);

  const b = (await t.send('CreateSession', { name: 'Manual', plannerProvider: 'mock' })).events[0].streamId;
  await t.send('SetSessionRepository', { sessionId: b, repo: 'octo/app' });
  await runCrew(t, b, 'Write a contributing guide');
  await until(() => t.prs(b)[0]?.status === 'review');
  await t.send('DiscardPullRequest', { sessionId: b, prId: t.prs(b)[0].id });
  await until(() => t.prs(b)[0].status === 'discarded');

  // All pull requests, from every session, are listed.
  const all = t.prs();
  assert.deepEqual(all.map((p) => [p.sessionName, p.status]).sort(), [['Auto', 'open'], ['Manual', 'discarded']]);
  await t.app.close();
});

test('a run on a missing branch needs your attention, and resuming prepares it again', async () => {
  const t = await setup();
  const sessionId = (await t.send('CreateSession', { plannerProvider: 'mock' })).events[0].streamId;
  await t.send('SetSessionRepository', { sessionId, repo: 'octo/app', baseBranch: 'release' });
  await t.send('RequestCrew', { sessionId, prompt: 'Write a summary of the code' });
  await until(() => t.get(sessionId).phase === 'proposed');
  await t.send('ConfirmCrew', { sessionId, proposalId: t.get(sessionId).currentProposal!.id });
  await until(() => t.get(sessionId).phase === 'needs_attention');
  const run = t.get(sessionId).activeRun!;
  assert.equal(run.workspace!.status, 'failed');
  assert.match(run.workspace!.error!, /no branch release/);
  assert.ok(run.agents.every((a) => a.status === 'pending'), 'no agent starts without a working copy');

  git(upstream, 'push', '-q', 'origin', 'HEAD:release');
  await t.send('ResumeRun', { sessionId, runId: run.id });
  await until(() => t.get(sessionId).phase === 'done', 60_000);
  assert.equal(t.get(sessionId).activeRun!.workspace!.status, 'ready');
  await t.app.close();
});

test('with Cloudflare Pages on, a finished run with changes is published to a preview URL', async () => {
  process.env.CLOUDFLARE_CLI_PATH = new URL('./fixtures/fake-wrangler.mjs', import.meta.url).pathname;
  process.env.FAKE_WRANGLER_STATE = join(root, 'wrangler.json');
  const t = await setup();
  await t.send('ConfigureConnection', { connectionId: 'cloudflare', config: { project: 'app-site', outputDir: '.agents' } });
  await t.send('SetConnectionEnabled', { connectionId: 'cloudflare', enabled: true });
  const sessionId = (await t.send('CreateSession', { name: 'Site', plannerProvider: 'mock' })).events[0].streamId;
  await t.send('SetSessionRepository', { sessionId, repo: 'octo/app' });

  const run = await runCrew(t, sessionId, 'Build a landing page');
  await until(() => t.get(sessionId)!.deployments[0]?.status === 'live');
  const d = t.get(sessionId)!.deployments[0];
  assert.equal(d.auto, true);
  assert.equal(d.runId, run.id);
  assert.equal(d.dir, join(run.workspace!.path!, '.agents'));
  assert.equal(d.branch, `run-${run.id.replace(/^r_/, '')}`);
  assert.equal(d.url, `https://${d.branch}.app-site.pages.dev`);

  // Deploying again by hand goes to the production branch.
  await t.send('DeploySite', { sessionId, runId: run.id });
  await until(() => t.get(sessionId)!.deployments.length === 2 && t.get(sessionId)!.deployments[0].status === 'live');
  assert.equal(t.get(sessionId)!.deployments[0].branch, 'main');
  delete process.env.CLOUDFLARE_CLI_PATH;
  await t.app.close();
});
