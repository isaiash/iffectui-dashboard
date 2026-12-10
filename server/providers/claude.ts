import Anthropic from '@anthropic-ai/sdk';
import type { CrewPlan } from '../domain/types';
import { agentPrompt, normalisePlan, PLAN_SCHEMA, planPrompt } from './prompts';
import { ProviderNotConfiguredError, type AgentChunk, type AgentProvider, type ModelInfo, type PlanInput, type RunInput } from './types';

const MODELS: ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', contextLimit: 1_000_000, price: { input: 4, output: 20 } },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', contextLimit: 1_000_000, price: { input: 2, output: 10 } },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', contextLimit: 1_000_000, price: { input: 0.1, output: 0.5 } },
];

/** Re-runs a declined request on a fallback model chosen by the API (see README). */
const FALLBACK = { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const };

/**
 * Claude through the Anthropic Messages API (`@anthropic-ai/sdk`).
 * Credentials: ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login`
 * profile (set CLAUDE_PROVIDER_ENABLED=1 to use a profile).
 */
export class ClaudeProvider implements AgentProvider {
  id = 'claude' as const;
  label = 'Claude';
  description = 'Anthropic Claude models through the Messages API, with streaming and adaptive thinking.';
  models = MODELS;
  defaultModel = process.env.CLAUDE_MODEL && MODELS.some((m) => m.id === process.env.CLAUDE_MODEL) ? process.env.CLAUDE_MODEL : 'claude-opus-5-5';
  private client?: Anthropic;

  status() {
    const env = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_PROVIDER_ENABLED'].map((name) => ({ name, set: Boolean(process.env[name]) }));
    const configured = env.some((e) => e.set);
    return { configured, env, detail: configured ? 'Ready. Requests go to the Anthropic API.' : 'Set ANTHROPIC_API_KEY (or run `ant auth login` and set CLAUDE_PROVIDER_ENABLED=1).' };
  }

  private api() {
    if (!this.status().configured) throw new ProviderNotConfiguredError('Claude', 'set ANTHROPIC_API_KEY');
    return (this.client ??= new Anthropic());
  }

  async plan(input: PlanInput): Promise<CrewPlan> {
    const response = await this.api().beta.messages.create({
      ...FALLBACK,
      model: input.model,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: PLAN_SCHEMA as unknown as Record<string, unknown> } },
      messages: [{ role: 'user', content: planPrompt(input) }],
    }, { signal: input.signal });
    if (response.stop_reason === 'refusal') throw new Error('Claude declined to plan this request.');
    const text = response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    return normalisePlan(JSON.parse(text), input, 'claude');
  }

  async *run(input: RunInput): AsyncIterable<AgentChunk> {
    const stream = this.api().beta.messages.stream({
      ...FALLBACK,
      model: input.agent.model,
      max_tokens: 64000,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: input.isLead ? 'high' : 'medium' },
      messages: [{ role: 'user', content: agentPrompt(input) }],
    }, { signal: input.signal });
    let thinking = '';
    yield { type: 'activity', text: 'Thinking' };
    for await (const event of stream) {
      if (event.type === 'content_block_start' && event.content_block.type === 'text') yield { type: 'activity', text: 'Writing' };
      if (event.type !== 'content_block_delta') continue;
      if (event.delta.type === 'text_delta') yield { type: 'text', text: event.delta.text };
      else if (event.delta.type === 'thinking_delta') {
        thinking += event.delta.thinking;
        const line = thinking.trim().split('\n').filter(Boolean).at(-1);
        if (line && event.delta.thinking.includes('\n')) yield { type: 'activity', text: line.slice(0, 120) };
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') throw new Error('Claude declined this task.');
    yield { type: 'usage', inputTokens: final.usage.input_tokens, outputTokens: final.usage.output_tokens };
  }
}
