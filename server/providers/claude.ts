import type { CrewPlan } from '../domain/types';
import { exec, jsonLines, subscriptionEnv } from './cli';
import { agentPrompt, normalisePlan, PLAN_SCHEMA, planPrompt } from './prompts';
import { ProviderNotConfiguredError, type AgentChunk, type AgentProvider, type ModelInfo, type PlanInput, type ProviderStatus, type RunInput } from './types';

/** Claude Code model aliases: they follow the newest model your plan includes. */
const MODELS: ModelInfo[] = [
  { id: 'opus', label: 'Claude Opus', contextLimit: 1_000_000 },
  { id: 'sonnet', label: 'Claude Sonnet', contextLimit: 1_000_000 },
  { id: 'haiku', label: 'Claude Haiku', contextLimit: 200_000 },
];

const cli = () => process.env.CLAUDE_CLI_PATH ?? 'claude';
/** Read-only tools for agents: they research and write, they do not change files. */
const AGENT_TOOLS = 'Read,Grep,Glob,WebSearch,WebFetch';
/** In a job's own working copy of a repository, agents may also edit files and run commands. */
const WORKSPACE_TOOLS = 'Read,Grep,Glob,Edit,Write,Bash,WebSearch,WebFetch';

/**
 * Claude through the Claude Code CLI you are signed in to (`claude auth login`
 * with your Claude Pro or Max plan). Usage counts against that subscription;
 * API-key variables are removed from the CLI's environment.
 */
export class ClaudeProvider implements AgentProvider {
  id = 'claude' as const;
  label = 'Claude';
  description = 'Claude through your signed-in Claude Code CLI. Runs on your Claude Pro or Max subscription; no API key.';
  models = MODELS;
  defaultModel = MODELS.some((m) => m.id === process.env.CLAUDE_MODEL) ? process.env.CLAUDE_MODEL! : 'opus';
  private cached: ProviderStatus = { configured: false, checking: true, detail: 'Checking your Claude Code sign-in…', checks: [] };

  status() { return this.cached; }

  async refresh() {
    const version = await exec(cli(), ['--version']);
    if (version.code !== 0) {
      this.cached = { configured: false, detail: 'Claude Code is not installed. Install it, then run `claude auth login` with your Claude subscription.', checks: [{ label: 'Claude Code CLI', ok: false, value: 'not found' }] };
      return this.cached;
    }
    const auth = await exec(cli(), ['auth', 'status', '--json']);
    let info: any = {};
    try { info = JSON.parse(auth.stdout); } catch { /* older CLI */ }
    const method = String(info.authMethod ?? 'none');
    const subscription = Boolean(info.loggedIn) && !/api|key|console/i.test(method);
    const plan = info.subscriptionType ?? info.subscription ?? info.plan;
    const account = info.email ?? info.emailAddress ?? info.account?.email;
    this.cached = {
      configured: subscription,
      detail: subscription
        ? `Signed in with your Claude subscription${plan ? ` (${plan})` : ''}.`
        : info.loggedIn
          ? `Claude Code is signed in with ${method}, not a subscription. Run \`claude auth logout\`, then \`claude auth login\` with your Claude account.`
          : 'Not signed in. Run `claude auth login` and sign in with your Claude Pro or Max account.',
      checks: [
        { label: 'Claude Code CLI', ok: true, value: version.stdout.trim().split(' ')[0] },
        { label: 'Signed in', ok: Boolean(info.loggedIn), value: info.loggedIn ? method : 'no' },
        { label: 'Subscription', ok: subscription, value: plan ?? (subscription ? 'yes' : 'no') },
        ...(account ? [{ label: 'Account', ok: true, value: String(account) }] : []),
      ],
    };
    return this.cached;
  }

  private args(model: string, extra: string[]) {
    if (!this.cached.configured) throw new ProviderNotConfiguredError('Claude', 'sign in with `claude auth login`');
    return ['-p', '--output-format', 'stream-json', '--verbose', '--model', model, '--no-session-persistence', '--permission-mode', 'dontAsk', ...extra];
  }

  private spawn(args: string[], input: string, signal: AbortSignal, cwd?: string) {
    return jsonLines(cli(), args, { input, signal, cwd: cwd ?? process.env.CLAUDE_WORKDIR ?? process.cwd(), env: subscriptionEnv() });
  }

  async plan(input: PlanInput): Promise<CrewPlan> {
    const args = this.args(input.model, ['--tools', '', '--json-schema', JSON.stringify(PLAN_SCHEMA)]);
    let result: any;
    for await (const msg of this.spawn(args, planPrompt(input), input.signal)) if (msg.type === 'result') result = msg;
    if (!result || result.is_error) throw new Error(result?.result || 'Claude Code returned no plan.');
    const data = result.structured_output ?? JSON.parse(String(result.result).replace(/^```(?:json)?\s*|\s*```$/g, ''));
    return normalisePlan(data, input, 'claude');
  }

  async *run(input: RunInput): AsyncIterable<AgentChunk> {
    const tools = input.workspace ? WORKSPACE_TOOLS : AGENT_TOOLS;
    const dirs = input.skillsDir ? ['--add-dir', input.skillsDir] : [];
    const args = this.args(input.agent.model, ['--include-partial-messages', '--tools', tools, '--allowedTools', tools, ...dirs]);
    yield { type: 'activity', text: 'Thinking' };
    let streamed = false;
    for await (const msg of this.spawn(args, agentPrompt(input), input.signal, input.workspace?.path)) {
      if (msg.type === 'stream_event') {
        const ev = msg.event;
        if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { streamed = true; yield { type: 'text', text: ev.delta.text }; }
        else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text') yield { type: 'activity', text: 'Writing' };
        else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'thinking') yield { type: 'activity', text: 'Thinking' };
      } else if (msg.type === 'assistant') {
        for (const block of msg.message?.content ?? []) {
          if (block.type === 'tool_use') yield { type: 'tool', text: describeTool(block.name, block.input) };
          // Without partial messages, text arrives whole.
          else if (block.type === 'text' && !streamed) yield { type: 'text', text: block.text };
        }
        streamed = false;
      } else if (msg.type === 'result') {
        if (msg.is_error) throw new Error(msg.result || `Claude Code stopped: ${msg.subtype}`);
        const u = msg.usage ?? {};
        yield { type: 'usage', inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 };
      }
    }
  }
}

function describeTool(name: string, input: any) {
  const arg = input?.file_path ?? input?.pattern ?? input?.query ?? input?.url ?? '';
  return arg ? `${name}: ${String(arg).slice(0, 80)}` : name;
}
