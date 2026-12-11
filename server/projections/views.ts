/** Read-model shapes served by the query side. The web client imports these types. */
import type { ConnectionConfig, ConnectionId, ConnectionKind, FieldSpec, SessionOverride } from '../domain/connections';
import type { AgentSpec, AgentStatus, ChangedFile, CrewPlan, DeploymentStatus, OutputKind, ProposalStatus, ProviderId, PullRequestStatus, RunStatus, SessionRepo, SessionStatus, WorkspaceStatus } from '../domain/types';
import type { Check } from '../integrations/types';

export type SessionPhase = 'empty' | 'planning' | 'proposed' | 'running' | 'needs_attention' | 'done' | 'stopped' | 'failed' | 'rejected';

export type SessionSummary = {
  id: string;
  name: string;
  status: SessionStatus;
  phase: SessionPhase;
  createdAt: string;
  updatedAt: string;
  plannerProvider: ProviderId;
  plannerModel: string;
  lastPrompt?: string;
  agentCount: number;
  running: number;
  needsYou: number;
  runCount: number;
  cost: number;
  version: number;
  /** The GitHub repository this session works on, if any. */
  repo?: SessionRepo;
  autoPr: boolean;
  overrides: Partial<Record<ConnectionId, SessionOverride>>;
  /** Pull requests waiting for your approval. */
  prsInReview: number;
};

export type ProposalView = {
  id: string;
  status: ProposalStatus;
  prompt: string;
  plannerProvider: ProviderId;
  plannerModel: string;
  plan?: CrewPlan;
  error?: string;
  reason?: string;
  runId?: string;
  createdAt: string;
  updatedAt: string;
};

export type OutputEntry = { kind: OutputKind; text: string; at: string; attempt: number };

export type AgentRunView = {
  spec: AgentSpec;
  status: AgentStatus;
  attempt: number;
  activity: string;
  startedAt?: string;
  endedAt?: string;
  output: OutputEntry[];
  result?: string;
  error?: string;
  inputTokens: number;
  outputTokens: number;
  cost: number;
  notes: { text: string; at: string }[];
  last?: { from: string; text: string };
};

export type RunView = {
  id: string;
  proposalId: string;
  status: RunStatus;
  prompt: string;
  startedAt: string;
  endedAt?: string;
  result?: string;
  attention?: string;
  lead: string;
  agents: AgentRunView[];
  totals: { inputTokens: number; outputTokens: number; cost: number };
  workspace?: WorkspaceView;
  /** none: the agents changed no files · proposed: a pull request was proposed */
  changes?: 'none' | 'proposed';
  prId?: string;
  memory?: { backend: ConnectionId; ref?: string; error?: string };
};

export type WorkspaceView = {
  status: WorkspaceStatus;
  repo: SessionRepo;
  path?: string;
  branch?: string;
  baseSha?: string;
  headSha?: string;
  syncing: boolean;
  syncedAt?: string;
  conflict?: boolean;
  error?: string;
};

export type PullRequestView = {
  id: string;
  sessionId: string;
  sessionName: string;
  runId: string;
  repo: SessionRepo;
  branch: string;
  title: string;
  body: string;
  status: PullRequestStatus;
  auto: boolean;
  number?: number;
  url?: string;
  error?: string;
  reviewDecision?: string;
  checks?: string;
  conflict?: boolean;
  commitSha: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  createdAt: string;
  updatedAt: string;
};
export type PullRequestDetail = PullRequestView & { diff: string };

export type ConnectionView = {
  id: ConnectionId;
  kind: ConnectionKind;
  label: string;
  description: string;
  fields: FieldSpec[];
  /** The global default. */
  enabled: boolean;
  config: ConnectionConfig;
  /** Health on this computer (sign-in, server reachable, folder writable…). */
  status: { ok: boolean; checking: boolean; detail: string; checks: Check[] };
  /** With a session: its override and what applies to it. */
  session?: { override?: SessionOverride; enabled: boolean; config: ConnectionConfig; source: 'default' | 'session' };
};

export type DeploymentView = {
  id: string;
  status: DeploymentStatus;
  runId?: string;
  dir: string;
  project: string;
  branch: string;
  auto: boolean;
  url?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
};

export type SessionDetail = SessionSummary & {
  proposals: ProposalView[];
  currentProposal?: ProposalView;
  runs: RunView[];
  activeRun?: RunView;
  /** Newest first. */
  deployments: DeploymentView[];
};

export type EventView = { seq: number; id: string; type: string; streamId: string; version: number; at: string; payload: unknown; actor?: string };

export type ProviderView = {
  id: ProviderId;
  label: string;
  description: string;
  configured: boolean;
  simulated: boolean;
  checking: boolean;
  detail: string;
  checks: { label: string; ok: boolean; value: string }[];
  defaultModel: string;
  models: { id: string; label: string; contextLimit: number }[];
  /** Switched on in Connections (the global default). */
  enabled: boolean;
};
