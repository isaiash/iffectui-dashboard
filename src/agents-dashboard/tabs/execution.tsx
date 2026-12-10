import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpIcon, PlayIcon, RotateCcwIcon, SquareIcon, TerminalIcon, ActivityIcon } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Switch } from '../../components/ui/switch';
import { cn } from '../../lib/utils';
import type { AgentRunView, ProviderView, RunView, SessionDetail } from '../../../server/projections/views';
import { AgentStatusPill, Empty, Panel, PanelHeader, PhasePill, ProviderMark, Stat, useCommand } from '../common';
import { modelLabel } from '../crew-model';
import { fmtCost, fmtDuration, fmtTime, fmtTokens } from '../format';
import { Markdown } from '../markdown';

export function ExecutionTab({ session, providers, agentId, onAgent }: { session: SessionDetail; providers?: ProviderView[]; agentId?: string; onAgent: (id: string) => void }) {
  const [runId, setRunId] = useState<string | undefined>();
  const run = session.runs.find((r) => r.id === runId) ?? session.activeRun;
  useEffect(() => setRunId(undefined), [session.id, session.activeRun?.id]);
  if (!run) return <Panel><Empty title="Nothing has run yet" icon={<TerminalIcon />}>Confirm a proposed crew on the Crew tab. Its execution streams here live.</Empty></Panel>;
  const selected = run.agents.find((a) => a.spec.id === agentId) ?? run.agents.find((a) => a.status === 'running') ?? run.agents.find((a) => a.status === 'failed') ?? run.agents[0];

  return (
    <div className="grid gap-4">
      <RunHeader session={session} run={run} runs={session.runs} onRun={setRunId} />
      <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <Panel aria-label="Agents in this run" className="self-start p-1.5">
          <ul className="grid gap-0.5">
            {run.agents.map((a, i) => (
              <li key={a.spec.id}>
                <button type="button" aria-current={a.spec.id === selected.spec.id ? 'true' : undefined} onClick={() => onAgent(a.spec.id)}
                  className={cn('grid w-full gap-0.5 rounded-[8px] px-2.5 py-2 text-left transition-colors hover:bg-accent', a.spec.id === selected.spec.id && 'bg-accent')}>
                  <span className="flex items-center gap-1.5">
                    <ProviderMark provider={a.spec.provider} className="size-3" />
                    <span className="truncate text-[13px] font-medium">{a.spec.name}</span>
                    {i === 0 && <span className="text-[11px] text-muted-foreground">lead</span>}
                    <AgentStatusPill status={a.status} className="ml-auto" />
                  </span>
                  <span className={cn('truncate text-[12px] text-muted-foreground', a.status === 'running' && 'dash-shine')}>{a.activity}</span>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
        <AgentPanel key={`${run.id}/${selected.spec.id}`} session={session} run={run} agent={selected} providers={providers} />
      </div>
    </div>
  );
}

function RunHeader({ session, run, runs, onRun }: { session: SessionDetail; run: RunView; runs: RunView[]; onRun: (id: string) => void }) {
  const { run: send } = useCommand();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (run.status !== 'running') return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [run.status]);
  const latest = run.id === session.activeRun?.id;
  return (
    <Panel aria-label="Run">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
        <div className="grid min-w-0 flex-1 gap-1">
          <span className="flex items-center gap-2"><PhasePill phase={run.status} /><span className="text-[12px] text-muted-foreground">Run {run.id} · started {fmtTime(run.startedAt)}</span></span>
          <span className="truncate text-[13px]" title={run.prompt}>{run.prompt}</span>
        </div>
        <Stat label="Time" value={fmtDuration((run.endedAt ? Date.parse(run.endedAt) : now) - Date.parse(run.startedAt))} />
        <Stat label="Input" value={fmtTokens(run.totals.inputTokens)} />
        <Stat label="Output" value={fmtTokens(run.totals.outputTokens)} />
        <Stat label="Cost" value={fmtCost(run.totals.cost)} />
        <div className="flex items-center gap-1.5">
          {runs.length > 1 && (
            <select aria-label="Run" value={run.id} onChange={(e) => onRun(e.target.value)} className="h-7 rounded-md bg-muted px-2 text-[12px] outline-none">
              {runs.map((r, i) => <option key={r.id} value={r.id}>{i === 0 ? 'Latest run' : `Run ${runs.length - i}`} · {r.status}</option>)}
            </select>
          )}
          {latest && (run.status === 'needs_attention' || run.status === 'stopped') && <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" onClick={() => void send('ResumeRun', { sessionId: session.id, runId: run.id }, { ok: 'Run resumed' })}><PlayIcon className="size-3.5" />Resume</Button>}
          {(run.status === 'running' || run.status === 'needs_attention') && <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" onClick={() => void send('StopRun', { sessionId: session.id, runId: run.id }, { ok: 'Run stopped' })}><SquareIcon className="size-3" />Stop run</Button>}
        </div>
      </div>
      {run.attention && <p role="alert" className="border-t px-4 py-2 text-[12px] text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]">{run.attention}</p>}
    </Panel>
  );
}

function AgentPanel({ session, run, agent, providers }: { session: SessionDetail; run: RunView; agent: AgentRunView; providers?: ProviderView[] }) {
  const { run: send, busy } = useCommand();
  const [note, setNote] = useState('');
  const [follow, setFollow] = useState(true);
  const [showSteps, setShowSteps] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const ref = { sessionId: session.id, runId: run.id, agentId: agent.spec.id };
  const latest = run.id === session.activeRun?.id;
  const deps = agent.spec.dependsOn.map((d) => run.agents.find((a) => a.spec.id === d)?.spec.name ?? d);
  const entries = useMemo(() => agent.output.filter((o) => showSteps || o.kind === 'text' || o.kind === 'error'), [agent.output, showSteps]);
  const size = agent.output.reduce((n, o) => n + o.text.length, 0);
  useEffect(() => { if (follow && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }, [size, follow, showSteps]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (agent.status !== 'running') return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [agent.status]);

  return (
    <Panel aria-label={`${agent.spec.name} output`} className="flex min-h-[520px] min-w-0 flex-col">
      <PanelHeader
        title={<span className="flex items-center gap-2">{agent.spec.name}<AgentStatusPill status={agent.status} />{agent.attempt > 1 && <span className="text-[11px] font-normal text-muted-foreground">attempt {agent.attempt}</span>}</span>}
        description={<span className="flex flex-wrap items-center gap-x-1.5"><ProviderMark provider={agent.spec.provider} className="size-3" />{modelLabel(providers, agent.spec)} · {agent.spec.id === run.lead ? 'Lead' : agent.spec.role}{deps.length > 0 && <> · after {deps.join(', ')}</>}</span>}
        actions={latest && <>
          {(agent.status === 'running' || agent.status === 'pending') && <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" disabled={busy.StopAgent} onClick={() => void send('StopAgent', ref, { ok: `${agent.spec.name} stopped` })}><SquareIcon className="size-3" />Stop</Button>}
          {(agent.status === 'failed' || agent.status === 'stopped') && run.status !== 'done' && <Button size="sm" className="h-7 gap-1.5 text-[12px]" disabled={busy.RetryAgent} onClick={() => void send('RetryAgent', ref, { ok: `${agent.spec.name} queued for retry` })}><RotateCcwIcon className="size-3.5" />Retry</Button>}
        </>}
      />
      <div className="flex flex-wrap gap-x-6 gap-y-2 border-b px-4 pb-3">
        <p className="min-w-[200px] flex-1 text-[12px] text-subtle-foreground"><span className="text-muted-foreground">Task · </span>{agent.spec.task}</p>
        <Stat label="Time" value={agent.startedAt ? fmtDuration((agent.endedAt ? Date.parse(agent.endedAt) : now) - Date.parse(agent.startedAt)) : '–'} />
        <Stat label="Tokens" value={fmtTokens(agent.inputTokens + agent.outputTokens)} />
        <Stat label="Cost" value={fmtCost(agent.cost)} />
      </div>
      <div className="flex items-center gap-4 px-4 py-2 text-[12px] text-muted-foreground">
        <label className="flex items-center gap-1.5"><Switch checked={showSteps} onCheckedChange={setShowSteps} aria-label="Show steps" />Steps</label>
        <label className="flex items-center gap-1.5"><Switch checked={follow} onCheckedChange={setFollow} aria-label="Follow output" />Follow</label>
        {agent.status === 'running' && <span className="ml-auto flex items-center gap-1.5 text-info"><ActivityIcon className="size-3.5" />Streaming</span>}
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4" style={{ maxHeight: 560 }} aria-live="polite">
        {entries.length === 0 ? (
          <p className="py-10 text-center text-[12px] text-muted-foreground">{agent.status === 'pending' ? (deps.length ? `Waiting for ${deps.join(', ')}.` : 'Waiting to start.') : 'No output.'}</p>
        ) : (
          <ol className="grid gap-2">
            {entries.map((o, i) => (
              <li key={i} className="dash-in">
                {o.kind === 'text' ? <Markdown text={o.text} /> : (
                  <span className={cn('inline-flex max-w-full items-center gap-1.5 rounded-[6px] px-2 py-1 text-[12px]',
                    o.kind === 'error' ? 'bg-destructive/10 text-destructive' : o.kind === 'tool' ? 'bg-muted font-mono text-[11.5px] text-subtle-foreground' : o.kind === 'note' ? 'bg-info/10 text-info' : 'text-muted-foreground')}>
                    <span className="truncate">{o.text}</span><span className="shrink-0 text-[10.5px] opacity-60">{fmtTime(o.at)}</span>
                  </span>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>
      {latest && run.status !== 'done' && (
        <form className="flex gap-1.5 border-t p-3" onSubmit={async (e) => { e.preventDefault(); if (!note.trim()) return; const ok = await send('MessageAgent', { ...ref, text: note.trim() }, { ok: 'Note saved. It applies on the next attempt.' }); if (ok) setNote(''); }}>
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={`Note for ${agent.spec.name} (applies on its next attempt)…`} aria-label={`Note for ${agent.spec.name}`} className="h-8 text-[12px] md:text-[12px]" />
          <Button type="submit" size="icon-sm" aria-label="Send note" disabled={!note.trim()} className="size-8"><ArrowUpIcon className="size-4" /></Button>
        </form>
      )}
    </Panel>
  );
}
