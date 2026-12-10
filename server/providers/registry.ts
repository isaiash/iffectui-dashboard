import type { ProviderId } from '../domain/types';
import { ClaudeProvider } from './claude';
import { CodexProvider } from './codex';
import { heuristicPlan, MockProvider, simulateRun } from './mock';
import type { AgentProvider, PlanInput, RunInput } from './types';

/**
 * When a real provider has no credentials it can run in simulation mode
 * (canned output, same events), so the whole flow can be tried without keys.
 * Turn this off with SIMULATE_UNCONFIGURED=0.
 */
export const simulationEnabled = () => process.env.SIMULATE_UNCONFIGURED !== '0';

function withSimulation(p: AgentProvider): AgentProvider {
  const simulate = () => !p.status().configured && simulationEnabled();
  return {
    get id() { return p.id; },
    get label() { return p.label; },
    get description() { return p.description; },
    get models() { return p.models; },
    get defaultModel() { return p.defaultModel; },
    status() {
      const s = p.status();
      return simulate() ? { ...s, detail: `Simulated: no credentials found, so output is canned. ${s.detail}` } : s;
    },
    async plan(input: PlanInput) {
      if (!simulate()) return p.plan(input);
      await new Promise((r) => setTimeout(r, 700));
      return heuristicPlan(input, p.id);
    },
    run(input: RunInput) { return simulate() ? simulateRun(input, `Simulated ${p.label}`) : p.run(input); },
  };
}

export class ProviderRegistry {
  private providers = new Map<ProviderId, AgentProvider>();
  constructor(list: AgentProvider[]) { for (const p of list) this.providers.set(p.id, p); }
  get(id: ProviderId) {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown provider ${id}`);
    return p;
  }
  has(id: string): id is ProviderId { return this.providers.has(id as ProviderId); }
  list() { return [...this.providers.values()]; }
  /** Providers that can take work right now (configured or simulated). */
  usable() { return this.list().filter((p) => p.status().configured || simulationEnabled()); }
  isSimulated(id: ProviderId) { return !this.get(id).status().configured && simulationEnabled() && id !== 'mock'; }
  modelInfo(provider: ProviderId, model: string) { return this.get(provider).models.find((m) => m.id === model); }
}

export function defaultRegistry() {
  return new ProviderRegistry([withSimulation(new ClaudeProvider()), withSimulation(new CodexProvider()), new MockProvider()]);
}
