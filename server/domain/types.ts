/** Shared domain vocabulary. The web client imports these types too. */

export type ProviderId = 'claude' | 'codex' | 'mock';

export type AgentSpec = {
  id: string;
  name: string;
  /** Short role label, e.g. "Researcher". */
  role: string;
  /** What this agent is asked to do. */
  task: string;
  provider: ProviderId;
  model: string;
  /** Ids of agents whose results this one needs first. */
  dependsOn: string[];
  tools?: string[];
};

export type CrewPlan = {
  summary: string;
  lead: AgentSpec;
  agents: AgentSpec[];
};

export type AgentStatus = 'pending' | 'running' | 'done' | 'failed' | 'stopped';
export type RunStatus = 'running' | 'needs_attention' | 'done' | 'stopped';
export type ProposalStatus = 'planning' | 'proposed' | 'confirmed' | 'rejected' | 'failed';
export type SessionStatus = 'active' | 'archived';
export type OutputKind = 'text' | 'activity' | 'tool' | 'note' | 'error';

/** Every event the write side can append, keyed by type. */
export type EventPayloads = {
  SessionCreated: { sessionId: string; name: string; plannerProvider: ProviderId; plannerModel: string };
  SessionRenamed: { sessionId: string; name: string };
  SessionArchived: { sessionId: string };
  SessionRestored: { sessionId: string };
  SessionPlannerChanged: { sessionId: string; plannerProvider: ProviderId; plannerModel: string };
  CrewRequested: { sessionId: string; proposalId: string; prompt: string; plannerProvider: ProviderId; plannerModel: string };
  CrewProposed: { sessionId: string; proposalId: string; plan: CrewPlan };
  CrewProposalFailed: { sessionId: string; proposalId: string; error: string };
  ProposedAgentUpdated: { sessionId: string; proposalId: string; agentId: string; changes: Partial<Pick<AgentSpec, 'name' | 'role' | 'task' | 'provider' | 'model'>> };
  ProposedAgentRemoved: { sessionId: string; proposalId: string; agentId: string };
  CrewProposalRejected: { sessionId: string; proposalId: string; reason?: string };
  CrewConfirmed: { sessionId: string; proposalId: string; runId: string; plan: CrewPlan };
  RunStarted: { sessionId: string; runId: string; proposalId: string; prompt: string; plan: CrewPlan };
  AgentStarted: { sessionId: string; runId: string; agentId: string; attempt: number };
  AgentOutputAppended: { sessionId: string; runId: string; agentId: string; kind: OutputKind; text: string };
  AgentUsageReported: { sessionId: string; runId: string; agentId: string; inputTokens: number; outputTokens: number; cost?: number };
  AgentCompleted: { sessionId: string; runId: string; agentId: string; result: string };
  AgentFailed: { sessionId: string; runId: string; agentId: string; error: string };
  AgentStopped: { sessionId: string; runId: string; agentId: string; reason: string };
  AgentRetryRequested: { sessionId: string; runId: string; agentId: string; attempt: number };
  AgentMessaged: { sessionId: string; runId: string; agentId: string; text: string };
  RunNeedsAttention: { sessionId: string; runId: string; reason: string };
  RunResumed: { sessionId: string; runId: string };
  RunStopped: { sessionId: string; runId: string; reason: string };
  RunCompleted: { sessionId: string; runId: string; result: string };
};

export type EventType = keyof EventPayloads;
export type DomainEvent = { [K in EventType]: { type: K; payload: EventPayloads[K] } }[EventType];

export const isEvent = <K extends EventType>(e: { type: string; payload: unknown }, type: K): e is { type: K; payload: EventPayloads[K] } => e.type === type;
