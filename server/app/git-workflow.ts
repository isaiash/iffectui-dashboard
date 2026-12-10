/**
 * Process manager for work on GitHub repositories.
 *
 * - RunStarted (with a repo) → fetch the repository and give the job its own
 *   working copy (a worktree on a new branch from the newest base branch).
 * - WorkspaceSyncRequested → fetch and merge the base branch into it.
 * - RunCompleted → bring it up to date once more, commit what the agents
 *   changed, and propose a pull request (opened right away with automatic PRs).
 * - PullRequestApproved → push the branch and open the pull request with gh.
 * - PullRequestMergeRequested → merge it with gh.
 *
 * Like the orchestrator, it only changes state by dispatching commands.
 */
import type { CommandBus, EventStore, StoredEvent } from '../cqrs/core';
import type { SessionState } from '../domain/session';
import type { EventPayloads } from '../domain/types';
import type { Integrations } from '../integrations';
import type { SessionRepository, SettingsRepository } from './commands';

const system = { actor: 'system' as const };
const MAX_BODY = 50_000;

export class GitWorkflow {
  constructor(private store: EventStore, private bus: CommandBus, private repo: SessionRepository, private settings: SettingsRepository, private integrations: Integrations) {}

  start() {
    this.recover();
    return this.store.subscribe((e) => this.on(e));
  }

  private get github() { return this.integrations.github; }

  private send(type: string, payload: { sessionId: string } & Record<string, unknown>) {
    return this.bus.dispatch({ type, payload, meta: system }, payload.sessionId).catch((err) => {
      console.error(`[git] ${type} failed:`, err?.message ?? err);
      return undefined;
    });
  }

  private on(e: StoredEvent) {
    const p = e.payload as any;
    switch (e.type) {
      case 'RunStarted': if ((p as EventPayloads['RunStarted']).repo) void this.prepare(p.sessionId, p.runId); break;
      case 'WorkspaceSyncRequested': void this.syncOrPrepare(p.sessionId, p.runId); break;
      case 'RunCompleted': void this.finish(p.sessionId, p.runId); break;
      case 'PullRequestApproved': void this.open(p.sessionId, p.prId); break;
      case 'PullRequestMergeRequested': void this.merge(p.sessionId, p.prId, p.method); break;
    }
  }

  private load(sessionId: string) { return this.repo.load(sessionId).state; }

  private async prepare(sessionId: string, runId: string) {
    const w = this.load(sessionId).runs.get(runId)?.workspace;
    if (!w) return;
    try {
      const ws = await this.github.prepareWorkspace({ repo: w.repo, sessionId, runId });
      await this.send('RecordWorkspaceReady', { sessionId, runId, ...ws });
    } catch (err: any) {
      await this.send('RecordWorkspaceFailed', { sessionId, runId, error: err?.message ?? String(err) });
    }
  }

  private async syncOrPrepare(sessionId: string, runId: string) {
    const w = this.load(sessionId).runs.get(runId)?.workspace;
    if (!w) return;
    if (!w.path) return this.prepare(sessionId, runId);
    await this.sync(sessionId, runId);
  }

  private async sync(sessionId: string, runId: string) {
    const w = this.load(sessionId).runs.get(runId)?.workspace;
    if (!w?.path) return undefined;
    try {
      const r = await this.github.syncWorkspace({ repo: w.repo, path: w.path });
      await this.send('RecordWorkspaceSynced', { sessionId, runId, ...r });
      return r;
    } catch (err: any) {
      await this.send('RecordWorkspaceFailed', { sessionId, runId, error: `Could not update from ${w.repo.baseBranch}: ${err?.message ?? err}` });
      return undefined;
    }
  }

  private async finish(sessionId: string, runId: string) {
    const s = this.load(sessionId);
    const run = s.runs.get(runId);
    const w = run?.workspace;
    if (!run || !w?.path || !w.branch || run.changes) return;
    const synced = await this.sync(sessionId, runId);
    try {
      const { title, body } = describe(s, runId);
      const changes = await this.github.collectChanges({ path: w.path, baseBranch: w.repo.baseBranch, message: title });
      if (!changes) { await this.send('RecordNoChanges', { sessionId, runId }); return; }
      await this.send('ProposePullRequest', { sessionId, runId, title, body, ...changes, ...(synced?.conflict ? { conflict: true } : {}) });
    } catch (err: any) {
      await this.send('RecordWorkspaceFailed', { sessionId, runId, error: `Could not commit the changes: ${err?.message ?? err}` });
    }
  }

  private async open(sessionId: string, prId: string) {
    const s = this.load(sessionId);
    const pr = s.prs.get(prId);
    const path = pr && s.runs.get(pr.runId)?.workspace?.path;
    if (!pr || !path) return;
    try {
      const opened = await this.github.openPullRequest({ repo: pr.repo, path, branch: pr.branch, title: pr.title, body: pr.body });
      await this.send('RecordPullRequestOpened', { sessionId, prId, ...opened });
    } catch (err: any) {
      await this.send('RecordPullRequestFailed', { sessionId, prId, stage: 'open', error: err?.message ?? String(err) });
    }
  }

  private async merge(sessionId: string, prId: string, method: 'squash' | 'merge' | 'rebase') {
    const pr = this.load(sessionId).prs.get(prId);
    if (!pr?.number) return;
    try {
      await this.github.mergePullRequest({ repo: pr.repo, number: pr.number, method });
      await this.refreshOne(sessionId, prId);
    } catch (err: any) {
      await this.send('RecordPullRequestFailed', { sessionId, prId, stage: 'merge', error: err?.message ?? String(err) });
    }
  }

  private async refreshOne(sessionId: string, prId: string) {
    const pr = this.load(sessionId).prs.get(prId);
    if (!pr?.number) return;
    const st = await this.github.pullRequestState({ repo: pr.repo, number: pr.number });
    await this.send('RecordPullRequestState', { sessionId, prId, ...st });
  }

  /** Reads the state of every open pull request from GitHub (merged, closed, review decision, checks). */
  async refreshPullRequests() {
    const jobs: Promise<unknown>[] = [];
    for (const sessionId of this.sessionIds()) {
      for (const pr of this.load(sessionId).prs.values()) {
        if (pr.number && (pr.status === 'open' || pr.status === 'merging')) jobs.push(this.refreshOne(sessionId, pr.id).catch((err) => console.error('[git] refresh failed:', err?.message ?? err)));
      }
    }
    await Promise.all(jobs);
    return jobs.length;
  }

  private sessionIds() { return new Set(this.store.readAll().filter((e) => e.type === 'SessionCreated').map((e) => e.streamId)); }

  /** Work that was cut off by a restart is picked up again, or handed back to you. */
  private recover() {
    for (const sessionId of this.sessionIds()) {
      const s = this.load(sessionId);
      for (const run of s.runs.values()) {
        if (run.status === 'running' && run.workspace?.status === 'preparing') void this.prepare(sessionId, run.id);
        else if (run.workspace?.syncing) void this.sync(sessionId, run.id);
        else if (run.status === 'done' && run.workspace?.status === 'ready' && !run.changes) void this.finish(sessionId, run.id);
      }
      for (const pr of s.prs.values()) {
        if (pr.status === 'opening') void this.send('RecordPullRequestFailed', { sessionId, prId: pr.id, stage: 'open', error: 'Interrupted: the server restarted. Approve it again to retry.' });
        if (pr.status === 'merging') void this.refreshOne(sessionId, pr.id).catch(() => undefined);
      }
    }
  }
}

/** Pull request title and body, from the request, the lead's answer and the crew. */
export function describe(s: SessionState, runId: string) {
  const run = s.runs.get(runId)!;
  const firstLine = run.prompt.split('\n').map((l) => l.trim()).find(Boolean) ?? 'Changes from the agents';
  const title = firstLine.length > 72 ? `${firstLine.slice(0, 71).trimEnd()}…` : firstLine;
  const crew = [...run.agents.values()].map((a) => `- **${a.spec.name}** (${a.spec.role}) · ${a.spec.provider}/${a.spec.model}`).join('\n');
  const result = (run.result ?? '').slice(0, MAX_BODY);
  const body = [
    `> ${run.prompt.replace(/\n/g, '\n> ')}`,
    result && `## Result\n\n${result}`,
    `## Crew\n\n${crew}`,
    `---\n_Opened by agents-dashboard from session “${s.name}”, run ${runId}._`,
  ].filter(Boolean).join('\n\n');
  return { title, body };
}
