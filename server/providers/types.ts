import type { AgentSpec, CrewPlan, ProviderId } from '../domain/types';

export type ModelInfo = { id: string; label: string; contextLimit: number };

/** What the dashboard knows about a provider's subscription sign-in. */
export type ProviderStatus = { configured: boolean; checking?: boolean; detail: string; checks: { label: string; ok: boolean; value: string }[] };

export type PlanInput = {
  prompt: string;
  model: string;
  /** Providers the plan may assign agents to, with their models. */
  available: { id: ProviderId; models: string[]; defaultModel: string }[];
  signal: AbortSignal;
};

export type RunInput = {
  agent: AgentSpec;
  /** The user's original request. */
  prompt: string;
  /** Results of the agents this one depends on (for the lead: every agent). */
  inputs: { name: string; role: string; result: string }[];
  /** Notes the user sent to this agent. */
  notes: string[];
  isLead: boolean;
  attempt: number;
  signal: AbortSignal;
  /** Set when the session works on a GitHub repository: the job's own local working copy. Agents may change files there. */
  workspace?: { path: string; repo: string; branch: string; baseBranch: string; site?: { outputDir: string; project: string; auto: boolean } };
  /** Local copy of the shared skills repository, when one is configured. */
  skillsDir?: string;
  /** What long-term memory recalled for this request. */
  memories?: string[];
};

export type AgentChunk =
  | { type: 'text'; text: string }
  | { type: 'activity'; text: string }
  | { type: 'tool'; text: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number };

/**
 * The seam every model vendor plugs into. Add a provider by implementing this
 * interface and registering it in `registry.ts`; nothing else changes.
 */
export interface AgentProvider {
  id: ProviderId;
  label: string;
  description: string;
  models: ModelInfo[];
  defaultModel: string;
  /** Last known status, without blocking. */
  status(): ProviderStatus;
  /** Re-checks the CLI and its sign-in. */
  refresh?(): Promise<ProviderStatus>;
  /** Turns a request into a proposed crew. */
  plan(input: PlanInput): Promise<CrewPlan>;
  /** Runs one agent and streams what it does. Must stop when `signal` aborts. */
  run(input: RunInput): AsyncIterable<AgentChunk>;
}

export class ProviderNotConfiguredError extends Error {
  constructor(provider: string, hint: string) {
    super(`${provider} is not configured: ${hint}`);
    this.name = 'ProviderNotConfiguredError';
  }
}
