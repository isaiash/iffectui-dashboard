/** Shared domain vocabulary. The web client imports these types too. */
import type { ConnectionConfig, ConnectionId, SessionOverride } from './connections';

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

/** The GitHub repository a session works on. */
export type SessionRepo = { fullName: string; baseBranch: string };
export type WorkspaceStatus = 'preparing' | 'ready' | 'failed';
/**
 * review: waiting for you to approve it · opening: approved, being pushed and opened ·
 * open / merged / closed: as on GitHub · discarded: you turned it down · failed: could not be opened.
 */
export type PullRequestStatus = 'review' | 'opening' | 'open' | 'merging' | 'merged' | 'closed' | 'discarded' | 'failed';
export type ChangedFile = { path: string; additions: number; deletions: number };
export type DeploymentStatus = 'deploying' | 'live' | 'failed';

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
  /** `repo` is set when the session works on a GitHub repository: the run gets its own working copy. */
  RunStarted: { sessionId: string; runId: string; proposalId: string; prompt: string; plan: CrewPlan; repo?: SessionRepo; autoPr?: boolean };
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

  /* Settings (stream "settings"): global defaults for every connection. */
  ConnectionEnabled: { connectionId: ConnectionId };
  ConnectionDisabled: { connectionId: ConnectionId };
  ConnectionConfigured: { connectionId: ConnectionId; config: ConnectionConfig };

  /* Per-session choices. */
  SessionConnectionOverridden: { sessionId: string; connectionId: ConnectionId; override: SessionOverride };
  SessionConnectionReset: { sessionId: string; connectionId: ConnectionId };
  SessionRepositoryChanged: { sessionId: string; repo?: SessionRepo };
  SessionAutoPrChanged: { sessionId: string; autoPr: boolean };

  /* The local working copy of a run on a repository. */
  WorkspacePrepared: { sessionId: string; runId: string; repo: SessionRepo; path: string; branch: string; baseSha: string };
  WorkspaceSyncRequested: { sessionId: string; runId: string };
  WorkspaceSynced: { sessionId: string; runId: string; baseSha: string; headSha: string; conflict?: boolean };
  WorkspaceFailed: { sessionId: string; runId: string; error: string };
  WorkspaceUnchanged: { sessionId: string; runId: string };

  /* Pull requests made from a run's working copy. */
  PullRequestProposed: { sessionId: string; runId: string; prId: string; repo: SessionRepo; branch: string; title: string; body: string; commitSha: string; files: ChangedFile[]; diff: string; conflict?: boolean };
  PullRequestApproved: { sessionId: string; prId: string; auto: boolean };
  PullRequestDiscarded: { sessionId: string; prId: string };
  PullRequestOpened: { sessionId: string; prId: string; number: number; url: string };
  PullRequestFailed: { sessionId: string; prId: string; error: string; stage: 'open' | 'merge' };
  PullRequestMergeRequested: { sessionId: string; prId: string; method: 'squash' | 'merge' | 'rebase' };
  PullRequestStateChanged: { sessionId: string; prId: string; state: 'open' | 'closed' | 'merged'; reviewDecision?: string; checks?: string };

  /* Long-term memory. */
  MemoryRetained: { sessionId: string; runId: string; backend: ConnectionId; ref: string };
  MemoryRetainFailed: { sessionId: string; runId: string; backend: ConnectionId; error: string };

  /* Websites published to Cloudflare Pages, from a run's working copy (`runId`) or a folder. */
  SiteDeployRequested: { sessionId: string; deployId: string; runId?: string; dir: string; project: string; branch: string; auto: boolean };
  SiteDeployed: { sessionId: string; deployId: string; url: string };
  SiteDeployFailed: { sessionId: string; deployId: string; error: string };
};

export type EventType = keyof EventPayloads;
export type DomainEvent = { [K in EventType]: { type: K; payload: EventPayloads[K] } }[EventType];

export const isEvent = <K extends EventType>(e: { type: string; payload: unknown }, type: K): e is { type: K; payload: EventPayloads[K] } => e.type === type;
