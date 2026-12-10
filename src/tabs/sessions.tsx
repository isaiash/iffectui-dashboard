import { useState } from 'react';
import { ArchiveIcon, ArchiveRestoreIcon, FolderGit2Icon, GitPullRequestIcon, PencilIcon, PlusIcon } from 'lucide-react';
import { Button } from '@iffectui/components/ui/button';
import { Input } from '@iffectui/components/ui/input';
import { cn } from '@iffectui/lib/utils';
import type { ProviderView, SessionSummary } from '../../server/projections/views';
import { Panel, PanelHeader, PhasePill, ProviderMark, useCommand } from '../common';
import { modelLabel } from '../crew-model';
import { fmtAgo } from '../format';

export function SessionsTab({ sessions, current, providers, onOpen, onCreate }: {
  sessions: SessionSummary[]; current?: string; providers?: ProviderView[]; onOpen: (id: string) => void; onCreate: (name?: string) => void;
}) {
  const [name, setName] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const list = sessions.filter((s) => showArchived || s.status === 'active');
  const archived = sessions.length - sessions.filter((s) => s.status === 'active').length;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <Panel>
        <PanelHeader title="Sessions" description="Each session keeps its own requests, crews and runs. Several can run at the same time." actions={
          archived > 0 && <Button size="sm" variant="ghost" className="h-7 text-[12px]" onClick={() => setShowArchived((v) => !v)}>{showArchived ? 'Hide' : 'Show'} archived ({archived})</Button>
        } />
        <form className="flex gap-2 px-4 pb-4" onSubmit={(e) => { e.preventDefault(); onCreate(name.trim() || undefined); setName(''); }}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name a new session (optional)" aria-label="New session name" className="h-8 max-w-[360px] text-[13px]" />
          <Button type="submit" size="sm" className="h-8 gap-1.5 text-[12px]"><PlusIcon className="size-3.5" />New session</Button>
        </form>
      </Panel>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {list.map((s) => <SessionCard key={s.id} s={s} current={s.id === current} providers={providers} onOpen={() => onOpen(s.id)} />)}
      </div>
    </div>
  );
}

function SessionCard({ s, current, providers, onOpen }: { s: SessionSummary; current: boolean; providers?: ProviderView[]; onOpen: () => void }) {
  const { run } = useCommand();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(s.name);
  return (
    <div data-session={s.id} className={cn('group relative grid gap-2 rounded-[14px] bg-card p-3.5 shadow-aui-card transition-shadow hover:shadow-aui-pop', current && 'ring-2 ring-ring/40', s.status === 'archived' && 'opacity-70')}>
      <div className="flex items-center gap-2">
        {editing ? (
          <form className="flex-1" onSubmit={(e) => { e.preventDefault(); setEditing(false); if (name.trim() && name.trim() !== s.name) void run('RenameSession', { sessionId: s.id, name: name.trim() }); }}>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={(e) => e.currentTarget.form?.requestSubmit()} aria-label="Session name" className="h-7 text-[13px]" />
          </form>
        ) : (
          <button type="button" onClick={onOpen} className="min-w-0 flex-1 truncate text-left text-[14px] font-medium after:absolute after:inset-0 after:rounded-[14px]">{s.name}</button>
        )}
        <PhasePill phase={s.phase} className="relative" />
      </div>
      <p className="line-clamp-2 min-h-8 text-[12px] text-muted-foreground">{s.lastPrompt ?? 'No request yet.'}</p>
      <div className="flex items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
        <span>{s.agentCount ? `${s.agentCount} agents` : 'No crew'}</span>
        {s.running > 0 && <span className="text-info">{s.running} working</span>}
        <span>{s.runCount} run{s.runCount === 1 ? '' : 's'}</span>
        {s.prsInReview > 0 && <span className="flex items-center gap-1 text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]"><GitPullRequestIcon className="size-3" />{s.prsInReview} to review</span>}
        <span className="ml-auto">{fmtAgo(s.updatedAt)}</span>
      </div>
      <div className="relative flex items-center gap-1 border-t pt-2 text-[11px] text-muted-foreground">
        <ProviderMark provider={s.plannerProvider} className="size-3" />Planner: {modelLabel(providers, { provider: s.plannerProvider, model: s.plannerModel })}
        {s.repo && <span className="ml-2 flex min-w-0 items-center gap-1 truncate" title={`Works on ${s.repo.fullName}`}><FolderGit2Icon className="size-3 shrink-0" />{s.repo.fullName}</span>}
        <span className="ml-auto flex gap-0.5">
          <Button size="icon-xs" variant="ghost" aria-label={`Rename ${s.name}`} onClick={() => { setName(s.name); setEditing(true); }}><PencilIcon /></Button>
          {s.status === 'active'
            ? <Button size="icon-xs" variant="ghost" aria-label={`Archive ${s.name}`} onClick={() => void run('ArchiveSession', { sessionId: s.id }, { ok: `${s.name} archived` })}><ArchiveIcon /></Button>
            : <Button size="icon-xs" variant="ghost" aria-label={`Restore ${s.name}`} onClick={() => void run('RestoreSession', { sessionId: s.id }, { ok: `${s.name} restored` })}><ArchiveRestoreIcon /></Button>}
        </span>
      </div>
    </div>
  );
}
