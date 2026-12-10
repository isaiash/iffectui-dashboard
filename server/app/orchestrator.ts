/**
 * Process managers: the parts that react to events and do slow work.
 *
 * - Planner: CrewRequested → ask the planner provider → RecordProposal.
 * - Runner: RunStarted / AgentCompleted / AgentRetryRequested / … → start the
 *   agents whose inputs are ready, stream their output, and report back with
 *   commands. Stops abort the provider call.
 *
 * They only change state by dispatching commands, so every rule stays in the
 * command handlers and every change lands in the event log.
 */
import type { CommandBus, EventStore, StoredEvent } from '../cqrs/core';
import type { SessionState } from '../domain/session';
import type { AgentSpec, EventPayloads } from '../domain/types';
import type { ProviderRegistry } from '../providers/registry';
import type { AgentChunk } from '../providers/types';
import type { SessionRepository, SettingsRepository } from './commands';
import type { RunResources } from './run-resources';

const FLUSH_MS = 150;
const system = { actor: 'system' as const };

export class Orchestrator {
  private controllers = new Map<string, AbortController>();
  private pending = new Set<string>();

  constructor(private store: EventStore, private bus: CommandBus, private repo: SessionRepository, private providers: ProviderRegistry,
    private settings?: SettingsRepository, private resources?: RunResources) {}

  start() {
    this.recover();
    return this.store.subscribe((e) => this.on(e));
  }

  private send(type: string, payload: { sessionId: string } & Record<string, unknown>) {
    return this.bus.dispatch({ type, payload, meta: system }, payload.sessionId).catch((err) => {
      console.error(`[orchestrator] ${type} failed:`, err?.message ?? err);
      return undefined;
    });
  }

  private key(runId: string, agentId: string) { return `${runId}/${agentId}`; }

  private on(e: StoredEvent) {
    const p = e.payload as any;
    switch (e.type) {
      case 'CrewRequested': void this.plan(p as EventPayloads['CrewRequested']); break;
      case 'AgentStopped': this.controllers.get(this.key(p.runId, p.agentId))?.abort(); this.schedule(p.sessionId, p.runId); break;
      case 'RunStarted': case 'RunResumed': case 'AgentCompleted': case 'AgentFailed': case 'AgentRetryRequested':
      case 'WorkspacePrepared': case 'WorkspaceSynced': case 'WorkspaceFailed':
        this.schedule(p.sessionId, p.runId); break;
    }
  }

  /** Coalesces bursts of events into one pass, after the current append finishes. */
  private schedule(sessionId: string, runId: string) {
    const k = `${sessionId}:${runId}`;
    if (this.pending.has(k)) return;
    this.pending.add(k);
    setImmediate(() => { this.pending.delete(k); void this.advance(sessionId, runId); });
  }

  /* ---------------------------------------------------------------- planner */

  private async plan(p: EventPayloads['CrewRequested']) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5 * 60_000);
    try {
      const planner = this.providers.get(p.plannerProvider);
      const eff = this.settings?.effective(this.repo.load(p.sessionId).state);
      const available = this.providers.usable((id) => eff?.[id as 'claude' | 'codex']?.enabled ?? true).map((x) => {
        const chosen = eff?.[x.id as 'claude' | 'codex']?.config.defaultModel;
        return { id: x.id, models: x.models.map((m) => m.id), defaultModel: chosen && x.models.some((m) => m.id === chosen) ? chosen : x.defaultModel };
      })
        // Real providers first; the mock only joins when nothing else is usable or it plans itself.
        .filter((x, _, all) => x.id !== 'mock' || p.plannerProvider === 'mock' || all.length === 1);
      const plan = await planner.plan({ prompt: p.prompt, model: p.plannerModel, available, signal: controller.signal });
      await this.send('RecordProposal', { sessionId: p.sessionId, proposalId: p.proposalId, plan });
    } catch (err: any) {
      await this.send('RecordProposalFailure', { sessionId: p.sessionId, proposalId: p.proposalId, error: err?.message ?? String(err) });
    } finally { clearTimeout(timer); }
  }

  /* ---------------------------------------------------------------- runner */

  private async advance(sessionId: string, runId: string) {
    const { state } = this.repo.load(sessionId);
    const run = state.runs.get(runId);
    if (!run || run.status !== 'running') return;
    // Agents on a repository wait for their working copy to be ready and up to date.
    if (run.workspace && (run.workspace.status !== 'ready' || run.workspace.syncing)) return;
    const agents = [...run.agents.values()];
    const lead = run.agents.get(run.lead)!;
    const specialists = agents.filter((a) => a.spec.id !== run.lead);

    if (lead.status === 'done') { await this.send('CompleteRun', { sessionId, runId, result: lead.result ?? '' }); return; }

    const ready = specialists.filter((a) => a.status === 'pending' && a.spec.dependsOn.every((d) => run.agents.get(d)?.status === 'done'));
    if (lead.status === 'pending' && specialists.every((a) => a.status === 'done')) ready.push(lead);

    for (const a of ready) {
      const attempt = a.attempt + 1;
      const res = await this.send('StartAgent', { sessionId, runId, agentId: a.spec.id, attempt });
      if (res?.events.length) void this.execute(sessionId, runId, a.spec, attempt, a.spec.id === run.lead);
    }

    if (!ready.length && !agents.some((a) => a.status === 'running')) {
      const blocked = agents.filter((a) => a.status === 'failed' || a.status === 'stopped').map((a) => `${a.spec.name} ${a.status}`);
      await this.send('FlagRun', { sessionId, runId, reason: blocked.length ? `Waiting on you: ${blocked.join(', ')}. Retry or stop the run.` : 'Nothing can start.' });
    }
  }

  private inputsFor(state: SessionState, runId: string, spec: AgentSpec, isLead: boolean) {
    const run = state.runs.get(runId)!;
    const ids = isLead ? [...run.agents.keys()].filter((k) => k !== spec.id) : spec.dependsOn;
    return ids.map((k) => run.agents.get(k)!).filter((a) => a.status === 'done').map((a) => ({ name: a.spec.name, role: a.spec.role, result: a.result ?? '' }));
  }

  private notesFor(sessionId: string, runId: string, agentId: string) {
    return this.store.readStream(sessionId)
      .filter((e) => e.type === 'AgentMessaged' && (e.payload as any).runId === runId && (e.payload as any).agentId === agentId)
      .map((e) => (e.payload as EventPayloads['AgentMessaged']).text);
  }

  private async execute(sessionId: string, runId: string, spec: AgentSpec, attempt: number, isLead: boolean) {
    const key = this.key(runId, spec.id);
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const ref = { sessionId, runId, agentId: spec.id, attempt };
    let buffer: { kind: string; text: string }[] = [];
    let result = '';
    const flush = async () => {
      if (!buffer.length) return;
      const chunks = buffer; buffer = [];
      // Merge consecutive text deltas so the log stays readable.
      const merged = chunks.reduce<{ kind: string; text: string }[]>((acc, c) => {
        const last = acc.at(-1);
        if (last && last.kind === 'text' && c.kind === 'text') last.text += c.text; else acc.push({ ...c });
        return acc;
      }, []);
      await this.send('AppendAgentOutput', { ...ref, chunks: merged });
    };
    const timer = setInterval(() => void flush(), FLUSH_MS);
    try {
      const { state } = this.repo.load(sessionId);
      const provider = this.providers.get(spec.provider);
      if (this.providers.isSimulated(spec.provider)) buffer.push({ kind: 'note', text: `${provider.label} is not signed in to a subscription, so this agent is simulated.` });
      const extra = this.resources ? await this.resources.forAgent(sessionId, runId) : { notes: [] };
      if (extra.workspace) buffer.push({ kind: 'note', text: `Working copy: ${extra.workspace.path} (${extra.workspace.branch})` });
      for (const n of extra.notes) buffer.push({ kind: 'note', text: n });
      const stream = provider.run({
        agent: spec, prompt: state.runs.get(runId)!.prompt, inputs: this.inputsFor(state, runId, spec, isLead),
        notes: this.notesFor(sessionId, runId, spec.id), isLead, attempt, signal: controller.signal,
        workspace: extra.workspace, skillsDir: extra.skillsDir, memories: extra.memories,
      });
      for await (const chunk of stream as AsyncIterable<AgentChunk>) {
        if (controller.signal.aborted) break;
        if (chunk.type === 'usage') {
          await flush();
          // Runs use your subscription, so there is no per-token cost to report.
          await this.send('ReportAgentUsage', { ...ref, inputTokens: chunk.inputTokens, outputTokens: chunk.outputTokens });
        } else {
          if (chunk.type === 'text') result += chunk.text;
          buffer.push({ kind: chunk.type, text: chunk.text });
        }
      }
      clearInterval(timer);
      await flush();
      if (!controller.signal.aborted) await this.send('CompleteAgent', { ...ref, result: result.trim() });
    } catch (err: any) {
      clearInterval(timer);
      await flush();
      if (!controller.signal.aborted) await this.send('FailAgent', { ...ref, error: err?.message ?? String(err) });
    } finally {
      clearInterval(timer);
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
    }
  }

  /* ---------------------------------------------------------------- recovery */

  /** Work that was in flight when the server stopped cannot continue: mark it so people can retry. */
  private recover() {
    const sessions = new Set(this.store.readAll().filter((e) => e.type === 'SessionCreated').map((e) => e.streamId));
    for (const sessionId of sessions) {
      const { state } = this.repo.load(sessionId);
      for (const pr of state.proposals.values()) if (pr.status === 'planning') void this.send('RecordProposalFailure', { sessionId, proposalId: pr.id, error: 'Interrupted: the server restarted. Send the request again.' });
      for (const run of state.runs.values()) {
        if (run.status !== 'running') continue;
        for (const a of run.agents.values()) if (a.status === 'running') void this.send('FailAgent', { sessionId, runId: run.id, agentId: a.spec.id, attempt: a.attempt, error: 'Interrupted: the server restarted.', force: true });
        this.schedule(sessionId, run.id);
      }
    }
  }
}
