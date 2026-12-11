import type { CrewPlan, ProviderId } from '../domain/types';
import type { PlanInput, RunInput } from './types';

export const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'lead', 'agents'],
  properties: {
    summary: { type: 'string', description: 'One or two sentences on how the crew will tackle the request.' },
    lead: {
      type: 'object', additionalProperties: false, required: ['name', 'task', 'provider', 'model'],
      properties: { name: { type: 'string' }, task: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } },
    },
    agents: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['id', 'name', 'role', 'task', 'provider', 'model', 'dependsOn', 'tools'],
        properties: {
          id: { type: 'string', description: 'kebab-case, unique' },
          name: { type: 'string' },
          role: { type: 'string' },
          task: { type: 'string' },
          provider: { type: 'string' },
          model: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
          tools: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
} as const;

export function planPrompt(input: PlanInput) {
  const providers = input.available.map((p) => `- ${p.id}: models ${p.models.join(', ')} (default ${p.defaultModel})`).join('\n');
  return `You design a small crew of AI agents for a request. A lead agent coordinates and writes the final answer from the other agents' results.

Request:
"""
${input.prompt}
"""

Rules:
- Propose 2 to 6 specialist agents besides the lead. Each has one clear task that can be done in a single pass of writing and reasoning.
- Use dependsOn (agent ids) only when an agent truly needs another's result. Independent agents run in parallel.
- Assign each agent a provider and model from this list only:
${providers}
- Prefer codex for agents whose task is mainly writing or reviewing code, and claude for research, analysis, planning and writing, when both are available.
- tools: short labels for the kind of work (e.g. "Code", "Search", "Docs", "Tests"); they are shown in the UI.
- Write the summary, names, roles and tasks in English.`;
}

export function agentPrompt(input: RunInput) {
  const { agent } = input;
  const parts = [
    input.isLead
      ? `You are ${agent.name}, the lead of a crew of AI agents. Your crew has finished their tasks. Write the final answer to the user's request from their results: resolve conflicts, keep what matters, and be concrete.`
      : `You are ${agent.name}, the ${agent.role} in a crew of AI agents. Do only your task; other agents handle the rest. Be concrete and concise, and use Markdown.`,
    `User's request:\n"""\n${input.prompt}\n"""`,
    `Your task: ${agent.task}`,
  ];
  if (input.inputs.length) parts.push('Results from other agents:\n' + input.inputs.map((r) => `## ${r.name} (${r.role})\n${r.result}`).join('\n\n'));
  if (input.notes.length) parts.push('Notes from the user:\n' + input.notes.map((n) => `- ${n}`).join('\n'));
  if (input.workspace) {
    const w = input.workspace;
    parts.push(`You are working in a local copy of the GitHub repository ${w.repo} at ${w.path}, on branch ${w.branch} (up to date with ${w.baseBranch}). Make your changes as files in that folder. Do not push, and do not open pull requests: the dashboard commits the crew's changes and opens the pull request.`);
    if (w.site) parts.push(`The folder ${w.site.outputDir === '.' ? 'at the root of the copy' : `"${w.site.outputDir}" in the copy`} is published as a static website to Cloudflare Pages (project ${w.site.project})${w.site.auto ? ' when the run finishes' : ' when the user deploys it'}. If the request is for a website, put ready-to-serve files there (index.html and its assets, or the build output). Do not deploy it yourself.`);
  }
  if (input.skillsDir) parts.push(`Shared skills (instructions, templates and scripts) are in ${input.skillsDir}. Read the ones that fit your task and follow them.`);
  if (input.memories?.length) parts.push('From long-term memory (earlier runs), in case it helps:\n' + input.memories.map((m) => `- ${m.replace(/\s+/g, ' ').slice(0, 600)}`).join('\n'));
  return parts.join('\n\n');
}

/** Coerces a model-written plan into a valid one: ids, providers, models and dependencies. */
export function normalisePlan(raw: any, input: PlanInput, fallbackProvider: ProviderId): CrewPlan {
  const providers = new Map(input.available.map((p) => [p.id, p]));
  const pick = (provider: unknown, model: unknown) => {
    const p = providers.get(provider as ProviderId) ?? providers.get(fallbackProvider) ?? input.available[0];
    return { provider: p.id, model: typeof model === 'string' && p.models.includes(model) ? model : p.defaultModel };
  };
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
  const used = new Set<string>(['lead']);
  const idMap = new Map<string, string>();
  const agents = (Array.isArray(raw?.agents) ? raw.agents : []).slice(0, 8).map((a: any, i: number) => {
    let id = slug(String(a?.id || a?.name || `agent-${i + 1}`));
    while (used.has(id)) id = `${id}-${i + 1}`;
    used.add(id);
    idMap.set(String(a?.id ?? id), id);
    return {
      id,
      name: String(a?.name || `Agent ${i + 1}`).slice(0, 40),
      role: String(a?.role || a?.name || 'Specialist').slice(0, 40),
      task: String(a?.task || '').slice(0, 600),
      ...pick(a?.provider, a?.model),
      dependsOn: Array.isArray(a?.dependsOn) ? a.dependsOn.map(String) : [],
      tools: Array.isArray(a?.tools) ? a.tools.map(String).slice(0, 5) : [],
    };
  });
  for (const a of agents) a.dependsOn = [...new Set(a.dependsOn.map((d: string) => idMap.get(d) ?? d).filter((d: string) => d !== a.id && agents.some((b: any) => b.id === d)))];
  // Break any cycles by dropping back-edges (keeps the earlier agent's order).
  const order = new Map(agents.map((a: any, i: number) => [a.id, i]));
  for (const a of agents) a.dependsOn = a.dependsOn.filter((d: string) => (order.get(d) as number) < (order.get(a.id) as number));
  return {
    summary: String(raw?.summary || 'A crew for this request.').slice(0, 400),
    lead: { id: 'lead', name: String(raw?.lead?.name || 'Lead').slice(0, 40), role: 'Lead', task: String(raw?.lead?.task || 'Coordinate the crew and write the final answer.'), ...pick(raw?.lead?.provider, raw?.lead?.model), dependsOn: [], tools: [] },
    agents,
  };
}
