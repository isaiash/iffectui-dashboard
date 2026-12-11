/**
 * The Session aggregate: the consistency boundary of the write side.
 *
 * State is rebuilt by folding the session's own event stream (`evolve`), and
 * each `decide*` function checks the rules for one command and returns the
 * events to append. Neither touches I/O.
 */
import { DomainError, type StoredEvent } from '../cqrs/core';
import type { ConnectionId, SessionOverride } from './connections';
import type { AgentSpec, AgentStatus, CrewPlan, DeploymentStatus, DomainEvent, ProposalStatus, ProviderId, PullRequestStatus, RunStatus, SessionRepo, SessionStatus, WorkspaceStatus } from './types';

type ProposalState = { id: string; status: ProposalStatus; prompt: string; plan?: CrewPlan };
type RunAgentState = { spec: AgentSpec; status: AgentStatus; attempt: number; result?: string };
export type WorkspaceState = { status: WorkspaceStatus; repo: SessionRepo; path?: string; branch?: string; syncing?: boolean };
type RunState = { id: string; status: RunStatus; prompt: string; lead: string; agents: Map<string, RunAgentState>; workspace?: WorkspaceState; autoPr: boolean; result?: string; changes?: 'none' | 'proposed' };
export type PullRequestState = { id: string; runId: string; status: PullRequestStatus; repo: SessionRepo; branch: string; title: string; body: string; number?: number; url?: string; reviewDecision?: string; checks?: string };

export type DeploymentState = { id: string; status: DeploymentStatus; runId?: string; dir: string; project: string; branch: string; url?: string };

export type SessionState = {
  exists: boolean;
  id: string;
  name: string;
  status: SessionStatus;
  plannerProvider: ProviderId;
  plannerModel: string;
  proposals: Map<string, ProposalState>;
  runs: Map<string, RunState>;
  activeRun?: string;
  overrides: Partial<Record<ConnectionId, SessionOverride>>;
  repo?: SessionRepo;
  autoPr: boolean;
  prs: Map<string, PullRequestState>;
  deployments: Map<string, DeploymentState>;
};

export const emptySession = (id: string): SessionState => ({
  exists: false, id, name: '', status: 'active', plannerProvider: 'mock', plannerModel: '', proposals: new Map(), runs: new Map(),
  overrides: {}, autoPr: false, prs: new Map(), deployments: new Map(),
});

export function evolve(s: SessionState, e: DomainEvent): SessionState {
  switch (e.type) {
    case 'SessionCreated':
      return { ...s, exists: true, name: e.payload.name, plannerProvider: e.payload.plannerProvider, plannerModel: e.payload.plannerModel };
    case 'SessionRenamed': return { ...s, name: e.payload.name };
    case 'SessionArchived': return { ...s, status: 'archived' };
    case 'SessionRestored': return { ...s, status: 'active' };
    case 'SessionPlannerChanged': return { ...s, plannerProvider: e.payload.plannerProvider, plannerModel: e.payload.plannerModel };
    case 'CrewRequested':
      s.proposals.set(e.payload.proposalId, { id: e.payload.proposalId, status: 'planning', prompt: e.payload.prompt });
      return s;
    case 'CrewProposed': {
      const p = s.proposals.get(e.payload.proposalId);
      if (p) Object.assign(p, { status: 'proposed', plan: structuredClone(e.payload.plan) });
      return s;
    }
    case 'CrewProposalFailed': { const p = s.proposals.get(e.payload.proposalId); if (p) p.status = 'failed'; return s; }
    case 'CrewProposalRejected': { const p = s.proposals.get(e.payload.proposalId); if (p) p.status = 'rejected'; return s; }
    case 'ProposedAgentUpdated': {
      const plan = s.proposals.get(e.payload.proposalId)?.plan;
      if (plan) {
        const all = [plan.lead, ...plan.agents];
        const a = all.find((x) => x.id === e.payload.agentId);
        if (a) Object.assign(a, e.payload.changes);
      }
      return s;
    }
    case 'ProposedAgentRemoved': {
      const plan = s.proposals.get(e.payload.proposalId)?.plan;
      if (plan) {
        plan.agents = plan.agents.filter((a) => a.id !== e.payload.agentId);
        for (const a of plan.agents) a.dependsOn = a.dependsOn.filter((d) => d !== e.payload.agentId);
      }
      return s;
    }
    case 'CrewConfirmed': { const p = s.proposals.get(e.payload.proposalId); if (p) p.status = 'confirmed'; return s; }
    case 'RunStarted': {
      const plan = structuredClone(e.payload.plan);
      const agents = new Map<string, RunAgentState>();
      for (const spec of [plan.lead, ...plan.agents]) agents.set(spec.id, { spec, status: 'pending', attempt: 0 });
      const workspace = e.payload.repo ? { status: 'preparing' as const, repo: e.payload.repo } : undefined;
      s.runs.set(e.payload.runId, { id: e.payload.runId, status: 'running', prompt: e.payload.prompt, lead: plan.lead.id, agents, workspace, autoPr: Boolean(e.payload.autoPr) });
      return { ...s, activeRun: e.payload.runId };
    }
    case 'AgentStarted': { const a = agentOf(s, e.payload.runId, e.payload.agentId); if (a) { a.status = 'running'; a.attempt = e.payload.attempt; } return s; }
    case 'AgentCompleted': { const a = agentOf(s, e.payload.runId, e.payload.agentId); if (a) { a.status = 'done'; a.result = e.payload.result; } return s; }
    case 'AgentFailed': { const a = agentOf(s, e.payload.runId, e.payload.agentId); if (a) a.status = 'failed'; return s; }
    case 'AgentStopped': { const a = agentOf(s, e.payload.runId, e.payload.agentId); if (a) a.status = 'stopped'; return s; }
    case 'AgentRetryRequested': { const a = agentOf(s, e.payload.runId, e.payload.agentId); if (a) a.status = 'pending'; return s; }
    case 'RunNeedsAttention': { const r = s.runs.get(e.payload.runId); if (r) r.status = 'needs_attention'; return s; }
    case 'RunResumed': { const r = s.runs.get(e.payload.runId); if (r) r.status = 'running'; return s; }
    case 'RunStopped': { const r = s.runs.get(e.payload.runId); if (r) r.status = 'stopped'; return s; }
    case 'RunCompleted': { const r = s.runs.get(e.payload.runId); if (r) { r.status = 'done'; r.result = e.payload.result; } return s; }

    case 'SessionConnectionOverridden': return { ...s, overrides: { ...s.overrides, [e.payload.connectionId]: e.payload.override } };
    case 'SessionConnectionReset': { const o = { ...s.overrides }; delete o[e.payload.connectionId]; return { ...s, overrides: o }; }
    case 'SessionRepositoryChanged': return { ...s, repo: e.payload.repo };
    case 'SessionAutoPrChanged': return { ...s, autoPr: e.payload.autoPr };

    case 'WorkspacePrepared': { const w = s.runs.get(e.payload.runId)?.workspace; if (w) Object.assign(w, { status: 'ready', path: e.payload.path, branch: e.payload.branch, syncing: false }); return s; }
    case 'WorkspaceSyncRequested': {
      const w = s.runs.get(e.payload.runId)?.workspace;
      if (w) { if (w.status === 'failed') w.status = 'preparing'; else w.syncing = true; }
      return s;
    }
    case 'WorkspaceSynced': { const w = s.runs.get(e.payload.runId)?.workspace; if (w) w.syncing = false; return s; }
    case 'WorkspaceFailed': { const w = s.runs.get(e.payload.runId)?.workspace; if (w) Object.assign(w, { status: w.path ? w.status : 'failed', syncing: false }); return s; }
    case 'WorkspaceUnchanged': { const r = s.runs.get(e.payload.runId); if (r) r.changes = 'none'; return s; }

    case 'PullRequestProposed': {
      const r = s.runs.get(e.payload.runId); if (r) r.changes = 'proposed';
      s.prs.set(e.payload.prId, { id: e.payload.prId, runId: e.payload.runId, status: 'review', repo: e.payload.repo, branch: e.payload.branch, title: e.payload.title, body: e.payload.body });
      return s;
    }
    case 'PullRequestApproved': { const p = s.prs.get(e.payload.prId); if (p) p.status = 'opening'; return s; }
    case 'PullRequestDiscarded': { const p = s.prs.get(e.payload.prId); if (p) p.status = 'discarded'; return s; }
    case 'PullRequestOpened': { const p = s.prs.get(e.payload.prId); if (p) Object.assign(p, { status: 'open', number: e.payload.number, url: e.payload.url }); return s; }
    case 'PullRequestFailed': { const p = s.prs.get(e.payload.prId); if (p) p.status = e.payload.stage === 'merge' ? 'open' : 'failed'; return s; }
    case 'PullRequestMergeRequested': { const p = s.prs.get(e.payload.prId); if (p) p.status = 'merging'; return s; }
    case 'PullRequestStateChanged': {
      const p = s.prs.get(e.payload.prId);
      // A merge in flight stays "merging" until GitHub reports it merged or closed.
      if (p && !(p.status === 'merging' && e.payload.state === 'open')) p.status = e.payload.state;
      if (p) Object.assign(p, { reviewDecision: e.payload.reviewDecision, checks: e.payload.checks });
      return s;
    }
    case 'SiteDeployRequested': { const p = e.payload; s.deployments.set(p.deployId, { id: p.deployId, status: 'deploying', runId: p.runId, dir: p.dir, project: p.project, branch: p.branch }); return s; }
    case 'SiteDeployed': { const d = s.deployments.get(e.payload.deployId); if (d) Object.assign(d, { status: 'live', url: e.payload.url }); return s; }
    case 'SiteDeployFailed': { const d = s.deployments.get(e.payload.deployId); if (d) d.status = 'failed'; return s; }
    default: return s;
  }
}

function agentOf(s: SessionState, runId: string, agentId: string) { return s.runs.get(runId)?.agents.get(agentId); }

export function rehydrate(id: string, events: readonly StoredEvent[]): SessionState {
  return events.reduce((s, e) => evolve(s, e as unknown as DomainEvent), emptySession(id));
}

/* ------------------------------------------------------------------ rules used by the deciders */

export function requireSession(s: SessionState) {
  if (!s.exists) throw new DomainError(`Session ${s.id} does not exist`, 'not_found');
  return s;
}
export function requireActive(s: SessionState) {
  requireSession(s);
  if (s.status === 'archived') throw new DomainError('This session is archived. Restore it first.', 'archived');
  return s;
}
export function requireProposal(s: SessionState, proposalId: string, status?: ProposalStatus) {
  const p = s.proposals.get(proposalId);
  if (!p) throw new DomainError(`Proposal ${proposalId} not found`, 'not_found');
  if (status && p.status !== status) throw new DomainError(`Proposal is ${p.status}, expected ${status}`, 'invalid_state');
  return p;
}
export function requireRun(s: SessionState, runId: string) {
  const r = s.runs.get(runId);
  if (!r) throw new DomainError(`Run ${runId} not found`, 'not_found');
  return r;
}
export function requireAgent(s: SessionState, runId: string, agentId: string) {
  const a = requireRun(s, runId).agents.get(agentId);
  if (!a) throw new DomainError(`Agent ${agentId} not found in run ${runId}`, 'not_found');
  return a;
}
export function requirePullRequest(s: SessionState, prId: string) {
  const p = s.prs.get(prId);
  if (!p) throw new DomainError(`Pull request ${prId} not found`, 'not_found');
  return p;
}
export function hasLiveWork(s: SessionState) {
  const busyProposal = [...s.proposals.values()].some((p) => p.status === 'planning');
  const run = s.activeRun ? s.runs.get(s.activeRun) : undefined;
  return busyProposal || run?.status === 'running';
}

/** Checks a plan is runnable: unique ids, known dependencies, no cycles. */
export function validatePlan(plan: CrewPlan) {
  if (!plan.agents.length) throw new DomainError('A crew needs at least one agent besides the lead', 'invalid_plan');
  const ids = new Set<string>();
  for (const a of [plan.lead, ...plan.agents]) {
    if (ids.has(a.id)) throw new DomainError(`Duplicate agent id ${a.id}`, 'invalid_plan');
    ids.add(a.id);
  }
  for (const a of plan.agents) for (const d of a.dependsOn) {
    if (!ids.has(d) || d === plan.lead.id) throw new DomainError(`${a.name} depends on unknown agent ${d}`, 'invalid_plan');
  }
  const seen = new Set<string>(); const stack = new Set<string>();
  const byId = new Map(plan.agents.map((a) => [a.id, a]));
  const visit = (id: string) => {
    if (stack.has(id)) throw new DomainError('The crew has a dependency cycle', 'invalid_plan');
    if (seen.has(id)) return;
    stack.add(id);
    for (const d of byId.get(id)?.dependsOn ?? []) visit(d);
    stack.delete(id); seen.add(id);
  };
  plan.agents.forEach((a) => visit(a.id));
}
