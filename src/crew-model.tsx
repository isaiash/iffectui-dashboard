/** Maps read models onto the iffectUI AgentCrew component's data shape. */
import type { CrewAgent, CrewHandoff, CrewStatus } from '@iffectui/agents-ui/components/agent-crew/agent-crew';
import type { AgentSpec, AgentStatus, CrewPlan } from '../server/domain/types';
import type { AgentRunView, ProviderView, RunView } from '../server/projections/views';
import { ProviderMark } from './common';

const CREW_STATUS: Record<AgentStatus, CrewStatus> = { pending: 'idle', running: 'active', done: 'done', failed: 'failed', stopped: 'paused' };

const toolMark = (name: string) => ({ name });

export function modelLabel(providers: ProviderView[] | undefined, spec: Pick<AgentSpec, 'provider' | 'model'>) {
  const p = providers?.find((x) => x.id === spec.provider);
  return p?.models.find((m) => m.id === spec.model)?.label ?? spec.model;
}

function contextLimit(providers: ProviderView[] | undefined, spec: AgentSpec) {
  return providers?.find((x) => x.id === spec.provider)?.models.find((m) => m.id === spec.model)?.contextLimit ?? 200_000;
}

/**
 * The crew is a graph (dependsOn); AgentCrew draws a tree. Each agent hangs
 * under its last dependency when that one is top level, otherwise it sits at
 * the top level, so nothing is drawn more than once.
 */
export function crewTree(plan: CrewPlan, providers: ProviderView[] | undefined, run?: RunView): CrewAgent {
  const views = new Map<string, AgentRunView>(run?.agents.map((a) => [a.spec.id, a]) ?? []);
  const specs = run ? run.agents.map((a) => a.spec) : [plan.lead, ...plan.agents];
  const lead = specs[0];
  const rest = specs.slice(1);
  const top = rest.filter((a) => !a.dependsOn.length || !rest.some((b) => b.id === a.dependsOn.at(-1) && !b.dependsOn.length));
  const childrenOf = (id: string) => rest.filter((a) => !top.includes(a) && a.dependsOn.at(-1) === id);

  const node = (spec: AgentSpec, children?: CrewAgent[]): CrewAgent => {
    const v = views.get(spec.id);
    const limit = contextLimit(providers, spec);
    return {
      id: spec.id,
      name: spec.name,
      status: v ? CREW_STATUS[v.status] : 'idle',
      activity: v ? v.activity : spec.task,
      task: spec.task,
      model: modelLabel(providers, spec),
      modelLogo: <ProviderMark provider={spec.provider} className="size-3" />,
      context: v ? Math.min(1, (v.inputTokens + v.outputTokens) / limit) : 0,
      contextLimit: limit,
      tools: (spec.tools ?? []).map(toolMark),
      last: v?.last,
      started: v?.startedAt ? Date.parse(v.startedAt) : undefined,
      ended: v?.endedAt ? Date.parse(v.endedAt) : undefined,
      cost: v && v.cost > 0 ? v.cost : undefined,
      children,
    };
  };
  return node(lead, top.map((a) => node(a, childrenOf(a.id).map((c) => node(c)))));
}

/** One handoff per started attempt, so the connector lights up when work is handed over. */
export function crewHandoffs(run?: RunView): CrewHandoff[] {
  if (!run) return [];
  const out: CrewHandoff[] = [];
  for (const a of run.agents) {
    if (!a.startedAt) continue;
    if (a.spec.id === run.lead) {
      const last = run.agents.filter((x) => x.spec.id !== run.lead).at(-1);
      if (last) out.push({ id: `${a.spec.id}-${a.attempt}`, from: last.spec.id, to: a.spec.id });
    } else {
      out.push({ id: `${a.spec.id}-${a.attempt}`, from: a.spec.dependsOn.at(-1) ?? run.lead, to: a.spec.id });
    }
  }
  return out;
}
