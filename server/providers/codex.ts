import { createRequire } from 'node:module';
import { Codex, type ThreadItem } from '@openai/codex-sdk';
import type { CrewPlan } from '../domain/types';
import { exec, subscriptionEnv } from './cli';
import { agentPrompt, normalisePlan, PLAN_SCHEMA, planPrompt } from './prompts';
import { ProviderNotConfiguredError, type AgentChunk, type AgentProvider, type ModelInfo, type PlanInput, type ProviderStatus, type RunInput } from './types';

/** Model ids are passed straight to Codex; override the list with CODEX_MODELS. */
const MODEL_IDS = (process.env.CODEX_MODELS ?? 'gpt-6.2-sol,gpt-6.2-astra,gpt-6.1-terra').split(',').map((s) => s.trim()).filter(Boolean);
const MODELS: ModelInfo[] = MODEL_IDS.map((id) => ({ id, label: id, contextLimit: Number(process.env.CODEX_CONTEXT_LIMIT ?? 400_000) }));

/** The Codex CLI: CODEX_CLI_PATH, else the one bundled with @openai/codex-sdk. */
function codexCommand(): [string, string[]] {
  if (process.env.CODEX_CLI_PATH) return [process.env.CODEX_CLI_PATH, []];
  try { return [process.execPath, [createRequire(import.meta.url).resolve('@openai/codex/bin/codex.js')]]; }
  catch { return ['codex', []]; }
}

/**
 * OpenAI Codex through `@openai/codex-sdk`, signed in with ChatGPT
 * (`codex login`), so usage counts against your ChatGPT plan. API-key
 * variables are removed from the CLI's environment. Agents run read-only in
 * CODEX_WORKDIR.
 */
export class CodexProvider implements AgentProvider {
  id = 'codex' as const;
  label = 'Codex';
  description = 'OpenAI Codex through your ChatGPT sign-in (`codex login`). Runs on your ChatGPT plan, read-only; no API key.';
  models = MODELS;
  defaultModel = process.env.CODEX_MODEL ?? MODELS[0]?.id ?? 'gpt-6.2-sol';
  private cached: ProviderStatus = { configured: false, checking: true, detail: 'Checking your Codex sign-in…', checks: [] };

  status() { return this.cached; }

  async refresh() {
    const [cmd, pre] = codexCommand();
    const version = await exec(cmd, [...pre, '--version']);
    if (version.code !== 0) {
      this.cached = { configured: false, detail: 'The Codex CLI could not start. Reinstall dependencies or set CODEX_CLI_PATH.', checks: [{ label: 'Codex CLI', ok: false, value: 'not found' }] };
      return this.cached;
    }
    const login = await exec(cmd, [...pre, 'login', 'status']);
    const text = `${login.stdout}\n${login.stderr}`.trim();
    const signedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
    const chatgpt = signedIn && /chatgpt/i.test(text);
    this.cached = {
      configured: chatgpt,
      detail: chatgpt
        ? 'Signed in with ChatGPT. Agents run read-only in ' + this.workdir() + '.'
        : signedIn
          ? 'Codex is signed in with an API key, not ChatGPT. Run `codex logout`, then `codex login` and choose "Sign in with ChatGPT".'
          : 'Not signed in. Run `codex login` and choose "Sign in with ChatGPT".',
      checks: [
        { label: 'Codex CLI', ok: true, value: version.stdout.trim().split(/\s+/).at(-1) ?? 'found' },
        { label: 'Signed in', ok: signedIn, value: signedIn ? (chatgpt ? 'ChatGPT' : 'API key') : 'no' },
        { label: 'Subscription', ok: chatgpt, value: chatgpt ? 'ChatGPT plan' : 'no' },
      ],
    };
    return this.cached;
  }

  private workdir() { return process.env.CODEX_WORKDIR ?? process.cwd(); }

  /** Read-only by default; in a job's own working copy of a repository it may write there. */
  private thread(model: string, opts: { workspace?: string; extraDirs?: string[] } = {}) {
    if (!this.cached.configured) throw new ProviderNotConfiguredError('Codex', 'run `codex login` and sign in with ChatGPT');
    const override = process.env.CODEX_CLI_PATH;
    // No apiKey: the CLI uses the ChatGPT login stored by `codex login`.
    return new Codex({ env: subscriptionEnv(), ...(override ? { codexPathOverride: override } : {}) }).startThread({
      model, sandboxMode: opts.workspace ? 'workspace-write' : 'read-only', approvalPolicy: 'never', workingDirectory: opts.workspace ?? this.workdir(), skipGitRepoCheck: true,
      ...(opts.extraDirs?.length ? { additionalDirectories: opts.extraDirs } : {}),
    });
  }

  async plan(input: PlanInput): Promise<CrewPlan> {
    const turn = await this.thread(input.model).run(planPrompt(input), { outputSchema: PLAN_SCHEMA, signal: input.signal });
    return normalisePlan(JSON.parse(turn.finalResponse), input, 'codex');
  }

  async *run(input: RunInput): AsyncIterable<AgentChunk> {
    const { events } = await this.thread(input.agent.model, { workspace: input.workspace?.path, extraDirs: input.skillsDir ? [input.skillsDir] : [] }).runStreamed(agentPrompt(input), { signal: input.signal });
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
