/**
 * Projection: folds the event log into the session read models the UI reads.
 * It is the only writer of these views, and it never rejects an event.
 */
import type { Projection, StoredEvent } from '../cqrs/core';
import type { DomainEvent } from '../domain/types';
import type { AgentRunView, DeploymentView, ProposalView, RunView, SessionDetail, SessionPhase, SessionSummary } from './views';

const MAX_OUTPUT_ENTRIES = 600;
const MAX_TEXT = 200_000;

type Doc = { summary: SessionSummary; proposals: Map<string, ProposalView>; runs: Map<string, RunView>; currentProposal?: string; activeRun?: string; prs: Map<string, string>; deployments: Map<string, DeploymentView> };

export class SessionsProjection implements Projection {
  name = 'sessions';
  private docs = new Map<string, Doc>();
  private listeners = new Set<(sessionId: string, version: number) => void>();

  onChange(fn: (sessionId: string, version: number) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }

  list(includeArchived = true): SessionSummary[] {
    return [...this.docs.values()].map((d) => d.summary)
      .filter((s) => includeArchived || s.status === 'active')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): SessionDetail | undefined {
    const d = this.docs.get(id);
    if (!d) return undefined;
    const runs = [...d.runs.values()].reverse();
    return {
      ...d.summary,
      proposals: [...d.proposals.values()].reverse(),
      currentProposal: d.currentProposal ? d.proposals.get(d.currentProposal) : undefined,
      runs,
      activeRun: d.activeRun ? d.runs.get(d.activeRun) : undefined,
      deployments: [...d.deployments.values()].reverse(),
    };
  }

  apply(stored: StoredEvent) {
    const e = stored as unknown as DomainEvent & StoredEvent;
    const at = stored.at;
    if (e.type === 'SessionCreated') {
      this.docs.set(stored.streamId, {
        summary: { id: stored.streamId, name: e.payload.name, status: 'active', phase: 'empty', createdAt: at, updatedAt: at, plannerProvider: e.payload.plannerProvider, plannerModel: e.payload.plannerModel, agentCount: 0, running: 0, needsYou: 0, runCount: 0, cost: 0, version: stored.version, autoPr: false, overrides: {}, prsInReview: 0 },
        proposals: new Map(), runs: new Map(), prs: new Map(), deployments: new Map(),
      });
      this.emit(stored);
      return;
    }
    const d = this.docs.get(stored.streamId);
    if (!d) return;
    const s = d.summary;
    s.updatedAt = at;
    s.version = stored.version;
    const agent = (runId: string, agentId: string) => d.runs.get(runId)?.agents.find((a) => a.spec.id === agentId);

    switch (e.type) {
      case 'SessionRenamed': s.name = e.payload.name; break;
      case 'SessionArchived': s.status = 'archived'; break;
      case 'SessionRestored': s.status = 'active'; break;
      case 'SessionPlannerChanged': s.plannerProvider = e.payload.plannerProvider; s.plannerModel = e.payload.plannerModel; break;
      case 'CrewRequested':
        d.proposals.set(e.payload.proposalId, { id: e.payload.proposalId, status: 'planning', prompt: e.payload.prompt, plannerProvider: e.payload.plannerProvider, plannerModel: e.payload.plannerModel, createdAt: at, updatedAt: at });
        d.currentProposal = e.payload.proposalId;
        s.lastPrompt = e.payload.prompt;
        break;
      case 'CrewProposed': this.proposal(d, e.payload.proposalId, at, { status: 'proposed', plan: structuredClone(e.payload.plan) }); break;
      case 'CrewProposalFailed': this.proposal(d, e.payload.proposalId, at, { status: 'failed', error: e.payload.error }); break;
      case 'CrewProposalRejected': this.proposal(d, e.payload.proposalId, at, { status: 'rejected', reason: e.payload.reason }); break;
      case 'ProposedAgentUpdated': {
        const plan = d.proposals.get(e.payload.proposalId)?.plan;
        const a = plan && [plan.lead, ...plan.agents].find((x) => x.id === e.payload.agentId);
        if (a) Object.assign(a, e.payload.changes);
        this.proposal(d, e.payload.proposalId, at, {});
        break;
      }
      case 'ProposedAgentRemoved': {
        const plan = d.proposals.get(e.payload.proposalId)?.plan;
        if (plan) {
          plan.agents = plan.agents.filter((a) => a.id !== e.payload.agentId);
          for (const a of plan.agents) a.dependsOn = a.dependsOn.filter((x) => x !== e.payload.agentId);
        }
        this.proposal(d, e.payload.proposalId, at, {});
        break;
      }
      case 'CrewConfirmed': this.proposal(d, e.payload.proposalId, at, { status: 'confirmed', runId: e.payload.runId }); break;
      case 'RunStarted': {
        const plan = structuredClone(e.payload.plan);
        const view = (spec: typeof plan.lead): AgentRunView => ({ spec, status: 'pending', attempt: 0, activity: 'Waiting', output: [], inputTokens: 0, outputTokens: 0, cost: 0, notes: [] });
        d.runs.set(e.payload.runId, {
          id: e.payload.runId, proposalId: e.payload.proposalId, status: 'running', prompt: e.payload.prompt, startedAt: at, lead: plan.lead.id,
          agents: [plan.lead, ...plan.agents].map(view), totals: { inputTokens: 0, outputTokens: 0, cost: 0 },
          workspace: e.payload.repo ? { status: 'preparing', repo: e.payload.repo, syncing: false } : undefined,
        });
        for (const a of d.runs.get(e.payload.runId)!.agents) if (a.spec.dependsOn.length) a.activity = `Waiting for ${a.spec.dependsOn.length} input${a.spec.dependsOn.length > 1 ? 's' : ''}`;
        d.runs.get(e.payload.runId)!.agents[0].activity = 'Waiting for the crew';
        d.activeRun = e.payload.runId;
        s.runCount = d.runs.size;
        break;
      }
      case 'AgentStarted': {
        const a = agent(e.payload.runId, e.payload.agentId);
        if (!a) break;
        Object.assign(a, { status: 'running', attempt: e.payload.attempt, startedAt: at, endedAt: undefined, error: undefined, activity: 'Starting' });
        if (e.payload.attempt > 1) a.output.push({ kind: 'note', text: `Attempt ${e.payload.attempt}`, at, attempt: e.payload.attempt });
        // Show handoffs on the crew cards: the agent was handed its inputs.
        const run = d.runs.get(e.payload.runId)!;
        const from = a.spec.id === run.lead ? run.agents.filter((x) => x.spec.id !== run.lead).at(-1) : run.agents.find((x) => x.spec.id === a.spec.dependsOn.at(-1));
        a.last = from ? { from: from.spec.name, text: firstLine(from.result) } : { from: 'You', text: firstLine(run.prompt) };
        break;
      }
      case 'AgentOutputAppended': {
        const a = agent(e.payload.runId, e.payload.agentId);
        if (!a) break;
        const last = a.output.at(-1);
        if (e.payload.kind === 'text' && last?.kind === 'text' && last.attempt === a.attempt) last.text = (last.text + e.payload.text).slice(-MAX_TEXT);
        else a.output.push({ kind: e.payload.kind, text: e.payload.text, at, attempt: a.attempt });
        if (a.output.length > MAX_OUTPUT_ENTRIES) a.output.splice(0, a.output.length - MAX_OUTPUT_ENTRIES);
        if (e.payload.kind === 'activity') a.activity = e.payload.text;
        else if (e.payload.kind === 'tool') a.activity = e.payload.text;
        break;
      }
      case 'AgentUsageReported': {
        const a = agent(e.payload.runId, e.payload.agentId);
        const run = d.runs.get(e.payload.runId);
        if (!a || !run) break;
        a.inputTokens += e.payload.inputTokens; a.outputTokens += e.payload.outputTokens; a.cost += e.payload.cost ?? 0;
        run.totals.inputTokens += e.payload.inputTokens; run.totals.outputTokens += e.payload.outputTokens; run.totals.cost += e.payload.cost ?? 0;
        s.cost += e.payload.cost ?? 0;
        break;
      }
      case 'AgentCompleted': { const a = agent(e.payload.runId, e.payload.agentId); if (a) Object.assign(a, { status: 'done', result: e.payload.result, endedAt: at, activity: firstLine(e.payload.result) || 'Done' }); break; }
      case 'AgentFailed': {
        const a = agent(e.payload.runId, e.payload.agentId);
        if (a) { Object.assign(a, { status: 'failed', error: e.payload.error, endedAt: at, activity: e.payload.error }); a.output.push({ kind: 'error', text: e.payload.error, at, attempt: a.attempt }); }
        break;
      }
      case 'AgentStopped': {
        const a = agent(e.payload.runId, e.payload.agentId);
        if (a) { Object.assign(a, { status: 'stopped', endedAt: a.startedAt ? at : undefined, activity: e.payload.reason }); a.output.push({ kind: 'note', text: e.payload.reason, at, attempt: a.attempt }); }
        break;
      }
      case 'AgentRetryRequested': { const a = agent(e.payload.runId, e.payload.agentId); if (a) Object.assign(a, { status: 'pending', activity: 'Queued for retry', error: undefined }); break; }
      case 'AgentMessaged': { const a = agent(e.payload.runId, e.payload.agentId); if (a) { a.notes.push({ text: e.payload.text, at }); a.output.push({ kind: 'note', text: `You: ${e.payload.text}`, at, attempt: a.attempt }); } break; }
      case 'RunNeedsAttention': { const r = d.runs.get(e.payload.runId); if (r) Object.assign(r, { status: 'needs_attention', attention: e.payload.reason }); break; }
      case 'RunResumed': { const r = d.runs.get(e.payload.runId); if (r) Object.assign(r, { status: 'running', attention: undefined, endedAt: undefined }); break; }
      case 'RunStopped': { const r = d.runs.get(e.payload.runId); if (r) Object.assign(r, { status: 'stopped', endedAt: at, attention: undefined }); break; }
      case 'RunCompleted': { const r = d.runs.get(e.payload.runId); if (r) Object.assign(r, { status: 'done', endedAt: at, result: e.payload.result }); break; }

      case 'SessionConnectionOverridden': s.overrides = { ...s.overrides, [e.payload.connectionId]: e.payload.override }; break;
      case 'SessionConnectionReset': { const o = { ...s.overrides }; delete o[e.payload.connectionId]; s.overrides = o; break; }
      case 'SessionRepositoryChanged': s.repo = e.payload.repo; break;
      case 'SessionAutoPrChanged': s.autoPr = e.payload.autoPr; break;

      case 'WorkspacePrepared': { const w = d.runs.get(e.payload.runId)?.workspace; if (w) Object.assign(w, { status: 'ready', path: e.payload.path, branch: e.payload.branch, baseSha: e.payload.baseSha, headSha: e.payload.baseSha, syncedAt: at, syncing: false, error: undefined, conflict: undefined }); break; }
      case 'WorkspaceSyncRequested': { const w = d.runs.get(e.payload.runId)?.workspace; if (w) { if (w.status === 'failed') Object.assign(w, { status: 'preparing', error: undefined }); else w.syncing = true; } break; }
      case 'WorkspaceSynced': { const w = d.runs.get(e.payload.runId)?.workspace; if (w) Object.assign(w, { baseSha: e.payload.baseSha, headSha: e.payload.headSha, syncedAt: at, syncing: false, conflict: e.payload.conflict, error: undefined }); break; }
      case 'WorkspaceFailed': { const w = d.runs.get(e.payload.runId)?.workspace; if (w) Object.assign(w, { status: w.path ? w.status : 'failed', syncing: false, error: e.payload.error }); break; }
      case 'WorkspaceUnchanged': { const r = d.runs.get(e.payload.runId); if (r) r.changes = 'none'; break; }
      case 'PullRequestProposed': { const r = d.runs.get(e.payload.runId); if (r) Object.assign(r, { changes: 'proposed', prId: e.payload.prId }); d.prs.set(e.payload.prId, 'review'); break; }
      case 'PullRequestApproved': d.prs.set(e.payload.prId, 'opening'); break;
      case 'PullRequestDiscarded': d.prs.set(e.payload.prId, 'discarded'); break;
      case 'PullRequestOpened': d.prs.set(e.payload.prId, 'open'); break;
      case 'PullRequestFailed': d.prs.set(e.payload.prId, e.payload.stage === 'merge' ? 'open' : 'failed'); break;
      case 'PullRequestStateChanged': d.prs.set(e.payload.prId, e.payload.state); break;
      case 'MemoryRetained': { const r = d.runs.get(e.payload.runId); if (r) r.memory = { backend: e.payload.backend, ref: e.payload.ref }; break; }
      case 'MemoryRetainFailed': { const r = d.runs.get(e.payload.runId); if (r) r.memory = { backend: e.payload.backend, error: e.payload.error }; break; }
      case 'SiteDeployRequested': { const p = e.payload; d.deployments.set(p.deployId, { id: p.deployId, status: 'deploying', runId: p.runId, dir: p.dir, project: p.project, branch: p.branch, auto: p.auto, createdAt: at, updatedAt: at }); break; }
      case 'SiteDeployed': { const x = d.deployments.get(e.payload.deployId); if (x) Object.assign(x, { status: 'live', url: e.payload.url, error: undefined, updatedAt: at }); break; }
      case 'SiteDeployFailed': { const x = d.deployments.get(e.payload.deployId); if (x) Object.assign(x, { status: 'failed', error: e.payload.error, updatedAt: at }); break; }
    }
    this.summarise(d);
    this.emit(stored);
  }

  private proposal(d: Doc, id: string, at: string, patch: Partial<ProposalView>) {
    const p = d.proposals.get(id);
    if (p) Object.assign(p, patch, { updatedAt: at });
  }

  private summarise(d: Doc) {
    const s = d.summary;
    const run = d.activeRun ? d.runs.get(d.activeRun) : undefined;
    const prop = d.currentProposal ? d.proposals.get(d.currentProposal) : undefined;
    let phase: SessionPhase = 'empty';
    if (prop && (prop.status !== 'confirmed' || !run || prop.runId !== run.id)) phase = prop.status === 'planning' ? 'planning' : prop.status === 'proposed' ? 'proposed' : prop.status === 'failed' ? 'failed' : prop.status === 'rejected' ? 'rejected' : 'empty';
    else if (run) phase = run.status;
    s.phase = phase;
    s.agentCount = run ? run.agents.length : prop?.plan ? prop.plan.agents.length + 1 : 0;
    s.running = run ? run.agents.filter((a) => a.status === 'running').length : 0;
    s.prsInReview = [...d.prs.values()].filter((x) => x === 'review' || x === 'failed').length;
    s.needsYou = (phase === 'proposed' ? 1 : 0) + (run && run.status !== 'done' && run.status !== 'stopped' ? run.agents.filter((a) => a.status === 'failed').length : 0) + s.prsInReview;
  }

  private emit(e: StoredEvent) { for (const l of this.listeners) l(e.streamId, e.version); }
}

function firstLine(text?: string) {
  return (text ?? '').split('\n').map((l) => l.replace(/^#+\s*|[*_`>]/g, '').trim()).find(Boolean)?.slice(0, 100) ?? '';
}
