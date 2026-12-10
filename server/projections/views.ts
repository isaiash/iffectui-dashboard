/** Read-model shapes served by the query side. The web client imports these types. */
import type { AgentSpec, AgentStatus, CrewPlan, OutputKind, ProposalStatus, ProviderId, RunStatus, SessionStatus } from '../domain/types';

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
};

export type SessionDetail = SessionSummary & {
  proposals: ProposalView[];
  currentProposal?: ProposalView;
  runs: RunView[];
  activeRun?: RunView;
};

export type EventView = { seq: number; id: string; type: string; streamId: string; version: number; at: string; payload: unknown; actor?: string };

export type ProviderView = {
  id: ProviderId;
  label: string;
  description: string;
  configured: boolean;
  simulated: boolean;
  detail: string;
  env: { name: string; set: boolean }[];
  defaultModel: string;
  models: { id: string; label: string; contextLimit: number; price?: { input: number; output: number } }[];
};
