/** Projection: every pull request the dashboard proposed or opened, across all sessions. */
import type { Projection, StoredEvent } from '../cqrs/core';
import type { DomainEvent } from '../domain/types';
import type { PullRequestDetail, PullRequestView } from './views';

export class PullRequestsProjection implements Projection {
  name = 'pull-requests';
  private prs = new Map<string, PullRequestDetail>();
  private sessionNames = new Map<string, string>();

  list(q: { sessionId?: string } = {}): PullRequestView[] {
    return [...this.prs.values()].filter((p) => !q.sessionId || p.sessionId === q.sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ diff: _diff, ...rest }) => ({ ...rest, sessionName: this.sessionNames.get(rest.sessionId) ?? rest.sessionId }));
  }

  get(prId: string): PullRequestDetail | undefined {
    const p = this.prs.get(prId);
    return p && { ...p, sessionName: this.sessionNames.get(p.sessionId) ?? p.sessionId };
  }

  apply(stored: StoredEvent) {
    const e = stored as unknown as DomainEvent & StoredEvent;
    const at = stored.at;
    const pr = (id: string) => this.prs.get(id);
    const patch = (id: string, values: Partial<PullRequestDetail>) => { const p = pr(id); if (p) Object.assign(p, values, { updatedAt: at }); };
    switch (e.type) {
      case 'SessionCreated': this.sessionNames.set(stored.streamId, e.payload.name); break;
      case 'SessionRenamed': this.sessionNames.set(stored.streamId, e.payload.name); break;
      case 'PullRequestProposed': {
        const p = e.payload;
        this.prs.set(p.prId, {
          id: p.prId, sessionId: p.sessionId, sessionName: '', runId: p.runId, repo: p.repo, branch: p.branch, title: p.title, body: p.body, status: 'review', auto: false,
          commitSha: p.commitSha, files: p.files, diff: p.diff, conflict: p.conflict,
          additions: p.files.reduce((n, f) => n + f.additions, 0), deletions: p.files.reduce((n, f) => n + f.deletions, 0), createdAt: at, updatedAt: at,
        });
        break;
      }
      case 'PullRequestApproved': patch(e.payload.prId, { status: 'opening', auto: e.payload.auto, error: undefined }); break;
      case 'PullRequestDiscarded': patch(e.payload.prId, { status: 'discarded' }); break;
      case 'PullRequestOpened': patch(e.payload.prId, { status: 'open', number: e.payload.number, url: e.payload.url, error: undefined }); break;
      case 'PullRequestFailed': patch(e.payload.prId, { status: e.payload.stage === 'merge' ? 'open' : 'failed', error: e.payload.error }); break;
      case 'PullRequestMergeRequested': patch(e.payload.prId, { status: 'merging', error: undefined }); break;
      case 'PullRequestStateChanged': {
        const p = pr(e.payload.prId);
        if (p) patch(p.id, { status: p.status === 'merging' && e.payload.state === 'open' ? 'merging' : e.payload.state, reviewDecision: e.payload.reviewDecision, checks: e.payload.checks });
        break;
      }
    }
  }
}
