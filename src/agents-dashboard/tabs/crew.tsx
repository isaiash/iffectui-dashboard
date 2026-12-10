import { useEffect, useMemo, useState } from 'react';
import { ArrowUpIcon, CheckIcon, PlayIcon, RotateCcwIcon, SparklesIcon, SquareIcon, Trash2Icon, UsersIcon, XIcon } from 'lucide-react';
import { AgentCrew, type CrewAgent, type CrewSteerAction } from '../../agents-ui/components/agent-crew/agent-crew';
import { Button } from '../../components/ui/button';
import { Textarea } from '../../components/ui/textarea';
import { cn } from '../../lib/utils';
import type { AgentSpec, ProviderId } from '../../../server/domain/types';
import type { ProposalView, ProviderView, RunView, SessionDetail, SessionSummary } from '../../../server/projections/views';
import { AgentStatusPill, Empty, Panel, PanelHeader, PhasePill, ProviderMark, Stat, useCommand, useToast } from '../common';
import { crewHandoffs, crewTree, modelLabel } from '../crew-model';
import { ModelSelect } from '../model-select';
import { fmtCost, fmtDuration, fmtTokens } from '../format';
import { Markdown } from '../markdown';

const EXAMPLES = [
  'Build a REST API for a todo app with tests and a code review',
  'Compare three pricing models for a developer tool and recommend one',
  'Write a launch blog post for our new agents dashboard',
];

export function CrewTab({ session, sessions, providers, theme, onSwitch, onOpenExecution }: {
  session: SessionDetail; sessions: SessionSummary[]; providers?: ProviderView[]; theme: string;
  onSwitch: (id: string) => void; onOpenExecution: (agentId?: string) => void;
}) {
  const proposal = session.currentProposal;
  const run = session.activeRun;
  const showProposal = proposal && proposal.status !== 'confirmed' && proposal.status !== 'rejected';
  const live = session.phase === 'planning' || session.phase === 'running';

  return (
    <div className="grid gap-4">
      <RequestComposer session={session} providers={providers} disabled={live || session.status === 'archived'} />
      {showProposal && proposal.status === 'planning' && <Planning proposal={proposal} providers={providers} />}
      {showProposal && proposal.status === 'failed' && <PlanningFailed proposal={proposal} sessionId={session.id} />}
      {showProposal && proposal.status === 'proposed' && <ProposalReview key={proposal.id} session={session} proposal={proposal} providers={providers} theme={theme} />}
      {!showProposal && run && <LiveCrew session={session} run={run} sessions={sessions} providers={providers} theme={theme} onSwitch={onSwitch} onOpenExecution={onOpenExecution} />}
      {!showProposal && !run && (
        <Panel>
          <Empty title="No crew yet" icon={<UsersIcon />}>
            Describe what you need above. The dashboard proposes a crew of agents, you review and confirm it, and then it runs here live.
          </Empty>
        </Panel>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 1. request */

function RequestComposer({ session, providers, disabled }: { session: SessionDetail; providers?: ProviderView[]; disabled: boolean }) {
  const [prompt, setPrompt] = useState('');
  const { run, busy } = useCommand();
  const submit = async () => {
    if (prompt.trim().length < 3 || disabled) return;
    const ack = await run('RequestCrew', { sessionId: session.id, prompt: prompt.trim() });
    if (ack) setPrompt('');
  };
  return (
    <Panel aria-label="New request">
      <form className="grid gap-2 p-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
          placeholder={disabled ? (session.status === 'archived' ? 'This session is archived.' : 'A crew is working in this session…') : 'What should the crew do?'}
          aria-label="Request"
          disabled={disabled}
          className="min-h-[76px] resize-none border-0 bg-transparent px-1.5 py-1 text-[14px] leading-5 shadow-none focus-visible:ring-0 dark:bg-transparent"
        />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[12px] text-muted-foreground">Planner</span>
          <ModelSelect
            providers={providers}
            provider={session.plannerProvider}
            model={session.plannerModel}
            disabled={disabled}
            label="Planner model"
            onChange={(p, m) => void run('ChangePlanner', { sessionId: session.id, plannerProvider: p, plannerModel: m })}
          />
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-[11px] text-muted-foreground sm:inline">⌘ Enter</span>
            <Button type="submit" size="sm" disabled={disabled || prompt.trim().length < 3 || busy.RequestCrew} className="h-7 gap-1.5 rounded-md px-2.5 text-[12px]">
              <SparklesIcon className="size-3.5" />Propose crew
            </Button>
          </div>
        </div>
        {!disabled && !prompt && !session.lastPrompt && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {EXAMPLES.map((x) => (
              <button key={x} type="button" onClick={() => setPrompt(x)} className="rounded-full bg-muted px-2.5 py-1 text-[12px] text-subtle-foreground transition-colors hover:bg-accent hover:text-foreground">{x}</button>
            ))}
          </div>
        )}
      </form>
    </Panel>
  );
}

/* ------------------------------------------------------------------ 2. planning */

function Planning({ proposal, providers }: { proposal: ProposalView; providers?: ProviderView[] }) {
  return (
    <Panel aria-busy="true">
      <PanelHeader title={<span className="dash-shine">Planning a crew…</span>} description={<>With {modelLabel(providers, { provider: proposal.plannerProvider, model: proposal.plannerModel })}. You will confirm the agents before anything runs.</>} />
      <p className="px-4 text-[13px] text-subtle-foreground">“{proposal.prompt}”</p>
      <div className="grid grid-cols-1 gap-2 p-4 sm:grid-cols-3">
        {[0, 1, 2].map((i) => <div key={i} className="dash-skeleton h-[92px] rounded-[10px]" style={{ animationDelay: `${i * 140}ms` }} />)}
      </div>
    </Panel>
  );
}

function PlanningFailed({ proposal, sessionId }: { proposal: ProposalView; sessionId: string }) {
  const { run, busy } = useCommand();
  return (
    <Panel role="alert">
      <PanelHeader title="Could not plan a crew" description={proposal.error} actions={
        <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" disabled={busy.RequestCrew} onClick={() => void run('RequestCrew', { sessionId, prompt: proposal.prompt })}><RotateCcwIcon className="size-3.5" />Try again</Button>
      } />
      <p className="px-4 pb-4 text-[13px] text-subtle-foreground">“{proposal.prompt}”</p>
    </Panel>
  );
}

/* ------------------------------------------------------------------ 3. review and confirm */

function ProposalReview({ session, proposal, providers, theme }: { session: SessionDetail; proposal: ProposalView; providers?: ProviderView[]; theme: string }) {
  const plan = proposal.plan!;
  const { run, busy } = useCommand();
  const root = useMemo(() => crewTree(plan, providers), [plan, providers]);
  const byProvider = [plan.lead, ...plan.agents].reduce<Record<string, number>>((acc, a) => ({ ...acc, [a.provider]: (acc[a.provider] ?? 0) + 1 }), {});
  return (
    <Panel aria-label="Proposed crew" className="overflow-hidden">
      <PanelHeader
        title={<span className="flex items-center gap-2">Proposed crew <PhasePill phase="proposed" /></span>}
        description={plan.summary}
        actions={<>
          <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-[12px]" disabled={busy.RejectProposal} onClick={() => void run('RejectProposal', { sessionId: session.id, proposalId: proposal.id }, { ok: 'Proposal discarded' })}><XIcon className="size-3.5" />Discard</Button>
          <Button size="sm" className="h-7 gap-1.5 text-[12px]" disabled={busy.ConfirmCrew} onClick={() => void run('ConfirmCrew', { sessionId: session.id, proposalId: proposal.id }, { ok: 'Crew confirmed. Running now.' })}><CheckIcon className="size-3.5" />Confirm and run</Button>
        </>}
      />
      <p className="px-4 text-[12px] text-muted-foreground">
        Request: <span className="text-subtle-foreground">“{proposal.prompt}”</span> · {plan.agents.length + 1} agents · {Object.entries(byProvider).map(([p, n]) => `${n} on ${providers?.find((x) => x.id === p)?.label ?? p}`).join(', ')}
      </p>
      <div className="grid gap-4 p-4 xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0 rounded-[12px] bg-stage p-4">
          <AgentCrew key={theme} root={root} title={session.name} />
        </div>
        <div className="grid content-start gap-2" aria-label="Edit agents">
          <p className="text-[12px] text-muted-foreground">Change providers, models or tasks before you confirm. Nothing runs until you do.</p>
          {[plan.lead, ...plan.agents].map((a) => (
            <ProposedAgent key={a.id} spec={a} isLead={a.id === plan.lead.id} plan={plan.agents} providers={providers} sessionId={session.id} proposalId={proposal.id} canRemove={plan.agents.length > 1} />
          ))}
        </div>
      </div>
    </Panel>
  );
}

function ProposedAgent({ spec, isLead, plan, providers, sessionId, proposalId, canRemove }: {
  spec: AgentSpec; isLead: boolean; plan: AgentSpec[]; providers?: ProviderView[]; sessionId: string; proposalId: string; canRemove: boolean;
}) {
  const { run } = useCommand();
  const [task, setTask] = useState(spec.task);
  const [editing, setEditing] = useState(false);
  useEffect(() => setTask(spec.task), [spec.task]);
  const update = (changes: Partial<AgentSpec>) => run('UpdateProposedAgent', { sessionId, proposalId, agentId: spec.id, changes }, { key: spec.id });
  const deps = spec.dependsOn.map((d) => plan.find((a) => a.id === d)?.name ?? d);
  return (
    <div data-agent={spec.id} className="grid gap-1.5 rounded-[10px] bg-background/60 p-2.5 ring-1 ring-border">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{spec.name} <span className="font-normal text-muted-foreground">· {isLead ? 'Lead' : spec.role}</span></span>
        <ModelSelect providers={providers} provider={spec.provider} model={spec.model} label={`Model for ${spec.name}`} onChange={(p: ProviderId, m) => void update({ provider: p, model: m })} className="max-w-[180px]" />
        {!isLead && (
          <Button size="icon-xs" variant="ghost" aria-label={`Remove ${spec.name}`} disabled={!canRemove} title={canRemove ? 'Remove from crew' : 'A crew needs at least one agent'}
            onClick={() => void run('RemoveProposedAgent', { sessionId, proposalId, agentId: spec.id })}><Trash2Icon /></Button>
        )}
      </div>
      {editing ? (
        <Textarea autoFocus value={task} onChange={(e) => setTask(e.target.value)} aria-label={`Task for ${spec.name}`}
          onBlur={() => { setEditing(false); if (task.trim() && task.trim() !== spec.task) void update({ task: task.trim() }); else setTask(spec.task); }}
          onKeyDown={(e) => { if (e.key === 'Escape') { setTask(spec.task); setEditing(false); } if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); (e.target as HTMLTextAreaElement).blur(); } }}
          className="min-h-[56px] resize-none text-[12px] md:text-[12px]" />
      ) : (
        <button type="button" onClick={() => setEditing(true)} title="Edit task" className="rounded-md px-1 -mx-1 text-left text-[12px] leading-4 text-subtle-foreground hover:bg-accent">{spec.task}</button>
      )}
      {(deps.length > 0 || (spec.tools?.length ?? 0) > 0 || isLead) && (
        <div className="flex flex-wrap gap-1 text-[11px] text-muted-foreground">
          {isLead && <span>Runs last, after every agent</span>}
          {deps.length > 0 && <span>After {deps.join(', ')}</span>}
          {spec.tools?.map((t) => <span key={t} className="rounded-[4px] bg-muted px-1.5">{t}</span>)}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ 4. live crew */

function LiveCrew({ session, run, sessions, providers, theme, onSwitch, onOpenExecution }: {
  session: SessionDetail; run: RunView; sessions: SessionSummary[]; providers?: ProviderView[]; theme: string; onSwitch: (id: string) => void; onOpenExecution: (agentId?: string) => void;
}) {
  const { run: send } = useCommand();
  const toast = useToast();
  const plan = useMemo(() => ({ summary: '', lead: run.agents[0].spec, agents: run.agents.slice(1).map((a) => a.spec) }), [run]);
  const root = useMemo(() => crewTree(plan, providers, run), [plan, providers, run]);
  const handoffs = useMemo(() => crewHandoffs(run), [run]);
  const projects = sessions.filter((s) => s.status === 'active' || s.id === session.id).map((s) => ({ id: s.id, name: s.name, working: s.running, needsYou: s.needsYou }));
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (run.status !== 'running') return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [run.status]);

  const steer = (agent: CrewAgent, action: CrewSteerAction, message?: string) => {
    const ref = { sessionId: session.id, runId: run.id, agentId: agent.id };
    const view = run.agents.find((a) => a.spec.id === agent.id);
    switch (action) {
      case 'pause': case 'stop':
        if (view?.status === 'stopped') { toast({ tone: 'ok', text: `${agent.name} is already stopped. Resume retries it.` }); return; }
        void send('StopAgent', ref, { ok: `${agent.name} stopped` }); break;
      case 'resume': case 'retry': void send('RetryAgent', ref, { ok: `${agent.name} queued for retry` }); break;
      case 'message': if (message) void send('MessageAgent', { ...ref, text: message }, { ok: `Note sent to ${agent.name}. It applies on the agent's next attempt.` }); break;
      default: break;
    }
  };

  const ended = run.endedAt ? Date.parse(run.endedAt) : now;
  const done = run.agents.filter((a) => a.status === 'done').length;
  const lead = run.agents[0];
  return (
    <div className="grid gap-4">
      <Panel aria-label="Run status">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <PhasePill phase={run.status} />
            <span className="truncate text-[13px] text-subtle-foreground" title={run.prompt}>“{run.prompt}”</span>
          </div>
          <Stat label="Agents" value={`${done}/${run.agents.length} done`} />
          <Stat label="Time" value={fmtDuration(ended - Date.parse(run.startedAt))} />
          <Stat label="Tokens" value={fmtTokens(run.totals.inputTokens + run.totals.outputTokens)} />
          <Stat label="Cost" value={fmtCost(run.totals.cost)} />
          <div className="flex gap-1.5">
            {(run.status === 'needs_attention' || run.status === 'stopped') && <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" onClick={() => void send('ResumeRun', { sessionId: session.id, runId: run.id }, { ok: 'Run resumed' })}><PlayIcon className="size-3.5" />Resume run</Button>}
            {(run.status === 'running' || run.status === 'needs_attention') && <Button size="sm" variant="secondary" className="h-7 gap-1.5 text-[12px]" onClick={() => void send('StopRun', { sessionId: session.id, runId: run.id }, { ok: 'Run stopped' })}><SquareIcon className="size-3" />Stop run</Button>}
            <Button size="sm" variant="ghost" className="h-7 text-[12px]" onClick={() => onOpenExecution()}>Open execution</Button>
          </div>
        </div>
        {run.attention && <p role="alert" className="border-t px-4 py-2 text-[12px] text-[color-mix(in_srgb,var(--warning)_75%,var(--foreground))]">{run.attention}</p>}
      </Panel>

      <div className="rounded-[14px] bg-stage p-5 shadow-aui-card">
        <AgentCrew key={theme} root={root} handoffs={handoffs} title={session.name} projects={projects} project={session.id} onProjectChange={onSwitch}
          onSteer={steer} formatCost={fmtCost} />
      </div>

      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4" aria-label="Agents">
        {run.agents.map((a) => (
          <button key={a.spec.id} type="button" onClick={() => onOpenExecution(a.spec.id)}
            className="grid gap-1 rounded-[10px] bg-card p-2.5 text-left shadow-aui-card transition-shadow hover:shadow-aui-pop">
            <span className="flex items-center gap-1.5"><ProviderMark provider={a.spec.provider} className="size-3" /><span className="truncate text-[12px] font-medium">{a.spec.name}</span><AgentStatusPill status={a.status} className="ml-auto" /></span>
            <span className={cn('truncate text-[12px] text-muted-foreground', a.status === 'running' && 'dash-shine')}>{a.activity}</span>
          </button>
        ))}
      </div>

      {lead.status === 'done' && lead.result && (
        <Panel aria-label="Final answer">
          <PanelHeader title="Final answer" description={`Written by ${lead.spec.name} from ${run.agents.length - 1} agents' results.`} />
          <div className="px-4 pb-4"><Markdown text={lead.result} /></div>
        </Panel>
      )}
    </div>
  );
}
