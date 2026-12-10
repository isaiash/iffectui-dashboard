import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSpec, CrewPlan, ProviderId } from '../domain/types';
import type { AgentChunk, AgentProvider, PlanInput, RunInput } from './types';

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
});

type Role = { id: string; name: string; role: string; task: (p: string) => string; kind: 'code' | 'text'; tools: string[]; deps?: string[] };

const ROLES: Record<string, Role> = {
  researcher: { id: 'researcher', name: 'Researcher', role: 'Researcher', kind: 'text', tools: ['Search', 'Docs'], task: (p) => `Gather the facts, constraints and prior art needed for: ${p}` },
  architect: { id: 'architect', name: 'Architect', role: 'Architect', kind: 'text', tools: ['Docs'], deps: ['researcher'], task: () => 'Design the approach: components, data flow and trade-offs.' },
  engineer: { id: 'engineer', name: 'Engineer', role: 'Engineer', kind: 'code', tools: ['Code', 'Shell'], deps: ['architect'], task: () => 'Write the implementation that follows the design.' },
  tester: { id: 'tester', name: 'Test writer', role: 'QA', kind: 'code', tools: ['Tests'], deps: ['engineer'], task: () => 'Write tests for the implementation and list edge cases.' },
  reviewer: { id: 'reviewer', name: 'Reviewer', role: 'Reviewer', kind: 'code', tools: ['Code'], deps: ['engineer'], task: () => 'Review the implementation for bugs, security and clarity.' },
  analyst: { id: 'analyst', name: 'Analyst', role: 'Analyst', kind: 'text', tools: ['Data'], deps: ['researcher'], task: () => 'Compare the options with numbers and pick the strongest.' },
  writer: { id: 'writer', name: 'Writer', role: 'Writer', kind: 'text', tools: ['Docs'], deps: ['researcher'], task: () => 'Draft clear, well-structured copy from the findings.' },
  critic: { id: 'critic', name: 'Editor', role: 'Editor', kind: 'text', tools: ['Docs'], deps: ['writer'], task: () => 'Edit the draft for accuracy, tone and length.' },
};

function chooseRoles(prompt: string): Role[] {
  const p = prompt.toLowerCase();
  const code = /(code|build|implement|api|bug|fix|refactor|app|script|test|deploy|endpoint|function|component|database|sql)/.test(p);
  const data = /(compare|market|data|analy|cost|price|metric|benchmark|research)/.test(p);
  const write = /(write|blog|post|email|doc|readme|summary|report|essay|copy|announce)/.test(p);
  const picked: Role[] = [ROLES.researcher];
  if (code) picked.push(ROLES.architect, ROLES.engineer, ROLES.tester, ROLES.reviewer);
  if (data) picked.push(ROLES.analyst);
  if (write || (!code && !data)) picked.push(ROLES.writer, ROLES.critic);
  return picked.slice(0, 6);
}

/** Builds a plausible crew without calling a model. Used by the mock provider and by simulation. */
export function heuristicPlan(input: PlanInput, prefer?: ProviderId): CrewPlan {
  const has = (id: ProviderId) => input.available.find((p) => p.id === id);
  const fallback = (prefer && has(prefer)) || input.available[0];
  const forKind = (kind: Role['kind']) => (kind === 'code' ? has('codex') : has('claude')) ?? fallback;
  const roles = chooseRoles(input.prompt);
  const ids = new Set(roles.map((r) => r.id));
  const short = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 120);
  const agents: AgentSpec[] = roles.map((r) => {
    const p = forKind(r.kind);
    return { id: r.id, name: r.name, role: r.role, task: r.task(short), provider: p.id, model: p.defaultModel, dependsOn: (r.deps ?? []).filter((d) => ids.has(d)), tools: r.tools };
  });
  const lead = forKind('text');
  return {
    summary: `${agents.length} specialists split the work: ${agents.map((a) => a.name.toLowerCase()).join(', ')}. The lead merges their results into one answer.`,
    lead: { id: 'lead', name: 'Lead', role: 'Lead', task: 'Coordinate the crew and write the final answer.', provider: lead.id, model: lead.defaultModel, dependsOn: [], tools: [] },
    agents,
  };
}

const LINES: Record<string, string[]> = {
  Lead: ['## Final answer', 'The crew agrees on a direction. Here is the combined result, with the open questions called out.'],
  Researcher: ['## Findings', '- The request has three moving parts; two of them are well understood.', '- Prior art exists, but none of it covers the exact constraints.', '- The main risk is scope: keep the first version small.'],
  Architect: ['## Design', '1. A thin command layer validates input and records events.', '2. Read models are rebuilt from those events and serve every screen.', '3. Long work runs in background workers that report progress as events.'],
  Engineer: ['## Implementation', '```ts\nexport function handle(command: Command) {\n  const state = load(command.id);\n  const events = decide(state, command);\n  return store.append(command.id, events);\n}\n```', 'The handler stays pure; I/O lives at the edges.'],
  QA: ['## Tests', '- Rejects a command on an archived session.', '- Replays the log and gets the same read model.', '- Stops a running agent within one second.'],
  Reviewer: ['## Review', 'No blocking issues. Two suggestions: name the events in past tense, and cap stored output per agent.'],
  Analyst: ['## Comparison', '| Option | Cost | Effort |\n| --- | --- | --- |\n| A | Low | Medium |\n| B | Medium | Low |', 'Option B wins on time to value.'],
  Writer: ['## Draft', 'A short, direct draft built from the findings, in plain language, with one example per point.'],
  Editor: ['## Edits', 'Tightened the intro, removed repetition, and checked every claim against the findings.'],
};

/** Streams believable output at a readable pace. */
export async function* simulateRun(input: RunInput, label = 'mock'): AsyncIterable<AgentChunk> {
  const { agent, signal } = input;
  const role = input.isLead ? 'Lead' : agent.role;
  const lines = LINES[role] ?? [`## ${agent.name}`, `Worked on: ${agent.task}`];
  yield { type: 'activity', text: input.inputs.length ? `Reading ${input.inputs.length} result${input.inputs.length > 1 ? 's' : ''}` : 'Reading the request' };
  await sleep(500 + Math.random() * 500, signal);
  if (agent.tools?.length) { yield { type: 'tool', text: `${agent.tools[0]}: ${agent.task.slice(0, 60)}` }; await sleep(600, signal); }
  yield { type: 'activity', text: 'Writing' };
  const notes = input.notes.length ? [`\n_Applied ${input.notes.length} note${input.notes.length > 1 ? 's' : ''} from you: ${input.notes.join('; ')}_`] : [];
  const text = [...lines, ...notes, `\n_(${label} output, model ${agent.model}, attempt ${input.attempt})_`].join('\n\n');
  const words = text.split(/(\s+)/);
  const failAt = /#fail/i.test(input.prompt) && input.attempt === 1 && agent.id !== 'lead' && !agent.dependsOn.length ? Math.floor(words.length / 2) : -1;
  for (let i = 0; i < words.length; i += 3) {
    if (i >= failAt && failAt >= 0) throw new Error('Simulated failure (#fail in the request). Retry the agent to continue.');
    yield { type: 'text', text: words.slice(i, i + 3).join('') };
    await sleep(35 + Math.random() * 40, signal);
  }
  yield { type: 'usage', inputTokens: 1200 + input.inputs.length * 900, outputTokens: Math.round(text.length / 4) };
}

/** Runs everything locally with canned output, so the app works without any key. */
export class MockProvider implements AgentProvider {
  id = 'mock' as const;
  label = 'Mock';
  description = 'Local simulator with canned output. Needs no account; useful for demos and tests. Add #fail to a request to see a failure and retry.';
  models = [{ id: 'mock-fast', label: 'Mock (fast)', contextLimit: 200_000 }];
  defaultModel = 'mock-fast';
  status() { return { configured: true, detail: 'Always available. Needs no account.', checks: [] }; }
  async plan(input: PlanInput) { await sleep(700, input.signal); return heuristicPlan(input, 'mock'); }
  run(input: RunInput) { return simulateWithFiles(input); }
}

/**
 * Simulated output; with a working copy, each agent also leaves a file behind
 * so the pull request flow can be tried end to end without a subscription.
 */
export async function* simulateWithFiles(input: RunInput, label?: string): AsyncIterable<AgentChunk> {
  let text = '';
  for await (const c of simulateRun(input, label)) { if (c.type === 'text') text += c.text; yield c; }
  if (input.workspace) {
    const dir = join(input.workspace.path, '.agents');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${input.agent.id}.md`), `# ${input.agent.name}\n\n${text.trim()}\n`, 'utf8');
    yield { type: 'tool', text: `Write: .agents/${input.agent.id}.md` };
  }
}
