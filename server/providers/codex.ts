import { Codex, type ThreadItem } from '@openai/codex-sdk';
import type { CrewPlan } from '../domain/types';
import { agentPrompt, normalisePlan, PLAN_SCHEMA, planPrompt } from './prompts';
import { ProviderNotConfiguredError, type AgentChunk, type AgentProvider, type ModelInfo, type PlanInput, type RunInput } from './types';

/** Model ids are passed straight to Codex; override the list with CODEX_MODELS. */
const MODEL_IDS = (process.env.CODEX_MODELS ?? 'gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra').split(',').map((s) => s.trim()).filter(Boolean);
const MODELS: ModelInfo[] = MODEL_IDS.map((id) => ({ id, label: id, contextLimit: Number(process.env.CODEX_CONTEXT_LIMIT ?? 400_000) }));

/**
 * OpenAI Codex through `@openai/codex-sdk`, which drives the Codex CLI.
 * Credentials: OPENAI_API_KEY / CODEX_API_KEY, or an existing `codex login`
 * (set CODEX_PROVIDER_ENABLED=1). Agents run read-only in CODEX_WORKDIR.
 */
export class CodexProvider implements AgentProvider {
  id = 'codex' as const;
  label = 'Codex';
  description = 'OpenAI Codex agents through the Codex SDK. Runs in a read-only sandbox and streams commands and messages.';
  models = MODELS;
  defaultModel = process.env.CODEX_MODEL ?? MODELS[0]?.id ?? 'gpt-6.2-sol';

  status() {
    const env = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_PROVIDER_ENABLED'].map((name) => ({ name, set: Boolean(process.env[name]) }));
    const configured = env.some((e) => e.set);
    return { configured, env, detail: configured ? `Ready. Agents run read-only in ${this.workdir()}.` : 'Set OPENAI_API_KEY (or run `codex login` and set CODEX_PROVIDER_ENABLED=1).' };
  }

  private workdir() { return process.env.CODEX_WORKDIR ?? process.cwd(); }

  private thread(model: string) {
    if (!this.status().configured) throw new ProviderNotConfiguredError('Codex', 'set OPENAI_API_KEY');
    const apiKey = process.env.CODEX_API_KEY ?? process.env.OPENAI_API_KEY;
    return new Codex(apiKey ? { apiKey } : {}).startThread({
      model, sandboxMode: 'read-only', approvalPolicy: 'never', workingDirectory: this.workdir(), skipGitRepoCheck: true,
    });
  }

  async plan(input: PlanInput): Promise<CrewPlan> {
    const turn = await this.thread(input.model).run(planPrompt(input), { outputSchema: PLAN_SCHEMA, signal: input.signal });
    return normalisePlan(JSON.parse(turn.finalResponse), input, 'codex');
  }

  async *run(input: RunInput): AsyncIterable<AgentChunk> {
    const { events } = await this.thread(input.agent.model).runStreamed(agentPrompt(input), { signal: input.signal });
    const seen = new Map<string, number>();
    const textOf = (item: ThreadItem) => (item.type === 'agent_message' ? item.text : '');
    for await (const event of events) {
      if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
        const item = event.item;
        if (item.type === 'agent_message') {
          const prev = seen.get(item.id) ?? 0;
          const text = textOf(item);
          if (text.length > prev) { yield { type: 'text', text: (prev === 0 && seen.size > 0 ? '\n\n' : '') + text.slice(prev) }; seen.set(item.id, text.length); }
        } else if (item.type === 'reasoning' && event.type === 'item.completed') {
          yield { type: 'activity', text: item.text.split('\n')[0].replace(/\*\*/g, '').slice(0, 120) };
        } else if (item.type === 'command_execution' && event.type === 'item.started') {
          yield { type: 'tool', text: `$ ${item.command}` };
        } else if (item.type === 'web_search' && event.type === 'item.started') {
          yield { type: 'tool', text: `Search: ${item.query}` };
        } else if (item.type === 'mcp_tool_call' && event.type === 'item.started') {
          yield { type: 'tool', text: `${item.server}.${item.tool}` };
        } else if (item.type === 'todo_list') {
          const next = item.items.find((t) => !t.completed);
          if (next) yield { type: 'activity', text: next.text };
        }
      } else if (event.type === 'turn.completed') {
        yield { type: 'usage', inputTokens: event.usage.input_tokens, outputTokens: event.usage.output_tokens };
      } else if (event.type === 'turn.failed') {
        throw new Error(event.error.message);
      } else if (event.type === 'error') {
        throw new Error(event.message);
      }
    }
  }
}
