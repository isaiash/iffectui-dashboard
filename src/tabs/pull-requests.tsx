import { useState } from 'react';
import { CheckIcon, ChevronDownIcon, ExternalLinkIcon, FolderGit2Icon, GitMergeIcon, GitPullRequestIcon, RefreshCwIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import { Button } from '@iffectui/components/ui/button';
import { cn } from '@iffectui/lib/utils';
import type { PullRequestStatus } from '../../server/domain/types';
import type { PullRequestDetail, PullRequestView, RunView, SessionDetail } from '../../server/projections/views';
import { useQuery } from '../api';
import { Empty, Panel, PanelHeader, useCommand, useToast } from '../common';
import { fmtAgo } from '../format';

const STATUS: Record<PullRequestStatus, [string, string]> = {
  review: ['Needs your review', 'bg-warning/15 text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]'],
  opening: ['Opening', 'bg-info/12 text-info'],
  open: ['Open', 'bg-success/12 text-success'],
  merging: ['Merging', 'bg-info/12 text-info'],
  merged: ['Merged', 'bg-[color-mix(in_srgb,#8b5cf6_14%,transparent)] text-[#7c3aed] dark:text-[#a78bfa]'],
  closed: ['Closed', 'bg-muted text-muted-foreground'],
  discarded: ['Discarded', 'bg-muted text-muted-foreground'],
  failed: ['Could not open', 'bg-destructive/12 text-destructive'],
};
const PR_EVENTS = /^(PullRequest|Workspace|RunCompleted|Session(Renamed|Created))/;

export function PullRequestsTab({ session, onOpenConnections }: { session?: SessionDetail; onOpenConnections: () => void }) {
  const [scope, setScope] = useState<'session' | 'all'>('all');
  const sessionId = scope === 'session' ? session?.id : undefined;
  const { data } = useQuery<PullRequestView[]>(`/api/pull-requests${sessionId ? `?sessionId=${sessionId}` : ''}`, (e) => PR_EVENTS.test(e.type), 200);
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await fetch('/api/pull-requests/refresh', { method: 'POST' }).then((x) => x.json());
      toast({ tone: 'ok', text: r.checked ? `Checked ${r.checked} open pull request${r.checked === 1 ? '' : 's'} on GitHub` : 'No open pull requests to check' });
    } finally { setRefreshing(false); }
  };
  const list = data ?? [];
  const waiting = list.filter((p) => p.status === 'review' || p.status === 'failed');

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Panel>
        <PanelHeader
          title="Pull requests"
          description={`Every pull request the crews proposed or opened. ${waiting.length ? `${waiting.length} waiting for you.` : 'Nothing waiting for you.'}`}
          actions={<>
            <div className="flex rounded-md bg-muted p-0.5 text-[12px]" role="group" aria-label="Scope">
              {(['all', 'session'] as const).map((s) => (
                <button key={s} type="button" aria-pressed={scope === s} disabled={s === 'session' && !session} onClick={() => setScope(s)}
                  className={cn('h-6 rounded-[5px] px-2', scope === s ? 'bg-card shadow-aui-card' : 'text-muted-foreground')}>{s === 'all' ? 'All sessions' : 'This session'}</button>
              ))}
            </div>
            <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" disabled={refreshing} onClick={() => void refresh()}><RefreshCwIcon className={cn('size-3.5', refreshing && 'animate-spin')} />Refresh from GitHub</Button>
          </>}
        />
        {session && <WorkingCopy session={session} onOpenConnections={onOpenConnections} />}
        <div className="h-1.5" />
      </Panel>

      {data && !list.length && (
        <Panel>
          <Empty title="No pull requests yet" icon={<GitPullRequestIcon />}>
            Give a session a GitHub repository in Connections. When its crew finishes with changes, the pull request shows up here for you to review and approve, or opens by itself with automatic PRs.
          </Empty>
        </Panel>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-2.5">
        {list.map((pr) => <PullRequestCard key={pr.id} pr={pr} showSession={scope === 'all'} />)}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the current session's working copy */

function WorkingCopy({ session, onOpenConnections }: { session: SessionDetail; onOpenConnections: () => void }) {
  const { run, busy } = useCommand();
  const latest: RunView | undefined = session.runs.find((r) => r.workspace);
  const w = latest?.workspace;
  if (!session.repo) {
    return (
      <div className="flex flex-wrap items-center gap-2 border-t px-4 py-3 text-[12px] text-muted-foreground">
        <FolderGit2Icon className="size-3.5" />“{session.name}” does not work on a repository.
        <Button size="sm" variant="ghost" className="h-6 px-1.5 text-[12px]" onClick={onOpenConnections}>Choose one in Connections</Button>
      </div>
    );
  }
  return (
    <div className="grid gap-1.5 border-t px-4 py-3 text-[12px]" aria-label="Working copy">
      <div className="flex flex-wrap items-center gap-2">
        <FolderGit2Icon className="size-3.5 text-muted-foreground" />
        <span className="font-medium">{session.repo.fullName}</span>
        <span className="text-muted-foreground">base {session.repo.baseBranch} · automatic PRs {session.autoPr ? 'on' : 'off'}</span>
        {latest && w && (
          <Button size="sm" variant="secondary" className="ml-auto h-7 gap-1.5 text-[12px]" disabled={busy.SyncWorkspace || w.syncing || w.status === 'preparing'}
            onClick={() => void run('SyncWorkspace', { sessionId: session.id, runId: latest.id }, { ok: `Updating from ${w.repo.baseBranch}` })}>
            <RefreshCwIcon className={cn('size-3.5', (w.syncing || w.status === 'preparing') && 'animate-spin')} />Sync with {w.repo.baseBranch}
          </Button>
        )}
      </div>
      {!w && <p className="text-muted-foreground">The next run gets its own local copy of the repository, on a new branch from the newest {session.repo.baseBranch}.</p>}
      {w && (
        <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[12px]">
          <dt className="text-muted-foreground">Latest run</dt><dd>{latest!.prompt.slice(0, 90)}</dd>
          <dt className="text-muted-foreground">Status</dt>
          <dd className={cn(w.status === 'failed' && 'text-destructive')}>{w.status === 'preparing' ? 'Preparing…' : w.syncing ? `Updating from ${w.repo.baseBranch}…` : w.status === 'failed' ? 'Could not prepare' : 'Ready'}{w.syncedAt && w.status === 'ready' && <span className="text-muted-foreground"> · synced {fmtAgo(w.syncedAt)}</span>}</dd>
          {w.branch && <><dt className="text-muted-foreground">Branch</dt><dd className="font-mono text-[11.5px]">{w.branch}{w.headSha && <span className="text-muted-foreground"> @ {w.headSha.slice(0, 7)}</span>}</dd></>}
          {w.path && <><dt className="text-muted-foreground">Local copy</dt><dd className="truncate font-mono text-[11.5px]" title={w.path}>{w.path}</dd></>}
          {w.conflict && <><dt className="text-muted-foreground">Conflict</dt><dd className="text-destructive">{w.repo.baseBranch} does not merge cleanly; the merge was undone. Resolve it in the local copy.</dd></>}
          {w.error && <><dt className="text-muted-foreground">Error</dt><dd className="text-destructive">{w.error}</dd></>}
          {latest!.changes === 'none' && <><dt className="text-muted-foreground">Changes</dt><dd className="text-muted-foreground">The crew changed no files, so there is no pull request.</dd></>}
        </dl>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ one pull request */

function PullRequestCard({ pr, showSession }: { pr: PullRequestView; showSession: boolean }) {
  const { run, busy } = useCommand();
  const [open, setOpen] = useState(pr.status === 'review');
  const [label, tone] = STATUS[pr.status];
  const ref = { sessionId: pr.sessionId, prId: pr.id };
  const key = (k: string) => `${k}:${pr.id}`;
  return (
    <Panel data-pr={pr.id} className="overflow-hidden">
      <div className="flex flex-wrap items-start gap-3 px-4 pt-3.5 pb-3">
        <GitPullRequestIcon className={cn('mt-0.5 size-4 shrink-0', pr.status === 'merged' ? 'text-[#7c3aed]' : pr.status === 'open' ? 'text-success' : 'text-muted-foreground')} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold">{pr.title}</h3>
            <span className={cn('inline-flex h-5 items-center rounded-[5px] px-1.5 text-[11px] font-medium', tone)}>{label}</span>
            {pr.auto && <span className="text-[11px] text-muted-foreground">automatic</span>}
          </div>
          <p className="mt-0.5 text-[12px] text-muted-foreground">
            {pr.repo.fullName}{pr.number ? ` #${pr.number}` : ''} · <span className="font-mono text-[11.5px]">{pr.branch}</span> → {pr.repo.baseBranch}
            {showSession && <> · {pr.sessionName}</>} · {fmtAgo(pr.createdAt)}
          </p>
          <p className="mt-1 flex flex-wrap gap-3 text-[12px] tabular-nums">
            <span>{pr.files.length} file{pr.files.length === 1 ? '' : 's'}</span>
            <span className="text-success">+{pr.additions}</span><span className="text-destructive">−{pr.deletions}</span>
            {pr.checks && <span className={cn(/failing/.test(pr.checks) ? 'text-destructive' : 'text-muted-foreground')}>Checks {pr.checks}</span>}
            {pr.reviewDecision && <span className="text-muted-foreground">{pr.reviewDecision.toLowerCase().replace(/_/g, ' ')}</span>}
          </p>
          {pr.conflict && <p className="mt-1 flex items-center gap-1.5 text-[12px] text-destructive"><TriangleAlertIcon className="size-3.5" />Conflicts with {pr.repo.baseBranch}.</p>}
          {pr.error && <p role="alert" className="mt-1 text-[12px] text-destructive">{pr.error}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="ghost" className="h-7 gap-1 text-[12px]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {pr.status === 'review' ? 'Review changes' : 'Changes'}<ChevronDownIcon className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
          </Button>
          {(pr.status === 'review' || pr.status === 'failed') && <>
            <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-[12px]" disabled={busy[key('d')]} onClick={() => void run('DiscardPullRequest', ref, { ok: 'Discarded', key: key('d') })}><XIcon className="size-3.5" />Discard</Button>
            <Button size="sm" className="h-7 gap-1.5 text-[12px]" disabled={busy[key('a')]} onClick={() => void run('ApprovePullRequest', ref, { ok: 'Approved. Opening the pull request…', key: key('a') })}><CheckIcon className="size-3.5" />{pr.status === 'failed' ? 'Try again' : 'Approve and open PR'}</Button>
          </>}
          {pr.status === 'open' && (
            <Button size="sm" className="h-7 gap-1.5 text-[12px]" disabled={busy[key('m')]} onClick={() => void run('MergePullRequest', { ...ref, method: 'squash' }, { ok: 'Merging…', key: key('m') })}><GitMergeIcon className="size-3.5" />Squash and merge</Button>
          )}
          {pr.url && <Button asChild size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]"><a href={pr.url} target="_blank" rel="noreferrer"><ExternalLinkIcon className="size-3.5" />GitHub</a></Button>}
        </div>
      </div>
      {open && <Changes prId={pr.id} />}
    </Panel>
  );
}

function Changes({ prId }: { prId: string }) {
  const { data } = useQuery<PullRequestDetail>(`/api/pull-requests/${prId}`, () => false);
  if (!data) return <div className="dash-skeleton mx-4 mb-4 h-24 rounded-[10px]" />;
  return (
    <div className="dash-in grid gap-2 border-t px-4 py-3">
      <ul className="grid gap-0.5 text-[12px]" aria-label="Changed files">
        {data.files.map((f) => (
          <li key={f.path} className="flex items-center gap-3 tabular-nums">
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{f.path}</span>
            <span className="text-success">+{f.additions}</span><span className="w-10 text-right text-destructive">−{f.deletions}</span>
          </li>
        ))}
      </ul>
      <pre aria-label="Diff" className="max-h-[420px] overflow-auto rounded-[8px] bg-muted p-2.5 font-mono text-[11.5px] leading-[1.5]">
        {data.diff.split('\n').map((line, i) => (
          <div key={i} className={cn(
            line.startsWith('+') && !line.startsWith('+++') && 'bg-success/10 text-success',
            line.startsWith('-') && !line.startsWith('---') && 'bg-destructive/10 text-destructive',
            (line.startsWith('diff ') || line.startsWith('@@')) && 'text-info',
          )}>{line || ' '}</div>
        ))}
      </pre>
    </div>
  );
}
