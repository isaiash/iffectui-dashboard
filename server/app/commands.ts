/**
 * Write side: one handler per command. Each handler loads the Session
 * aggregate, checks the rules and appends events. Handlers never read
 * projections and never call providers; slow work is done by process
 * managers (see orchestrator.ts) that react to the events.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CommandBus, DomainError, EventStore, type CommandHandler, type StoredEvent } from '../cqrs/core';
import { evolve, emptySession, hasLiveWork, requireActive, requireAgent, requireProposal, requireRun, requireSession, validatePlan, type SessionState } from '../domain/session';
import type { CrewPlan, DomainEvent, EventPayloads, EventType, OutputKind, ProviderId } from '../domain/types';
import type { ProviderRegistry } from '../providers/registry';

const ev = <K extends EventType>(type: K, payload: EventPayloads[K]) => ({ type, payload });
const id = z.string().min(1).max(80);
const provider = z.enum(['claude', 'codex', 'mock']);
const sessionId = { sessionId: id };

/** Caches aggregate state per session and keeps it current from the store. */
export class SessionRepository {
  private cache = new Map<string, { version: number; state: SessionState }>();
  constructor(private store: EventStore) {
    store.subscribe((e) => {
      const hit = this.cache.get(e.streamId);
      if (hit && hit.version === e.version - 1) { hit.state = evolve(hit.state, e as unknown as DomainEvent); hit.version = e.version; }
      else this.cache.delete(e.streamId);
    });
  }
  load(sessionId: string) {
    const version = this.store.streamVersion(sessionId);
    const hit = this.cache.get(sessionId);
    if (hit && hit.version === version) return hit;
    const state = this.store.readStream(sessionId).reduce((s, e) => evolve(s, e as unknown as DomainEvent), emptySession(sessionId));
    const entry = { version, state };
    this.cache.set(sessionId, entry);
    return entry;
  }
}

/** Commands people can send over HTTP. Internal ones are dispatched only by process managers. */
export const PUBLIC_COMMANDS = new Set([
  'CreateSession', 'RenameSession', 'ArchiveSession', 'RestoreSession', 'ChangePlanner',
  'RequestCrew', 'UpdateProposedAgent', 'RemoveProposedAgent', 'RejectProposal', 'ConfirmCrew',
  'StopAgent', 'RetryAgent', 'MessageAgent', 'StopRun', 'ResumeRun',
]);

export function registerCommands(bus: CommandBus, store: EventStore, providers: ProviderRegistry) {
  const repo = new SessionRepository(store);

  /** Wraps a decider: load → decide → append with optimistic concurrency. */
  const onSession = <S extends z.ZodRawShape>(type: string, shape: S, decide: (s: SessionState, p: z.infer<z.ZodObject<S & typeof sessionId>>) => { type: string; payload: unknown }[]) => {
    const schema = z.object({ ...sessionId, ...shape });
    const handler: CommandHandler<z.infer<typeof schema>> = (p, ctx): StoredEvent[] => {
      const sid = (p as unknown as { sessionId: string }).sessionId;
      const { version, state } = repo.load(sid);
      return store.append(sid, version, decide(state, p as any), ctx.meta);
    };
    bus.register(type, handler, (input) => {
      const r = schema.safeParse(input);
      if (!r.success) throw new DomainError(r.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '), 'invalid_payload');
      return r.data;
    });
  };

  const checkModel = (p: ProviderId, model: string) => {
    if (!providers.has(p)) throw new DomainError(`Unknown provider ${p}`, 'invalid_payload');
    if (!providers.get(p).models.some((m) => m.id === model)) throw new DomainError(`${providers.get(p).label} has no model ${model}`, 'invalid_payload');
  };

  /* ---------------------------------------------------------------- sessions */

  const create = z.object({ sessionId: id.optional(), name: z.string().trim().min(1).max(80).optional(), plannerProvider: provider.optional(), plannerModel: z.string().optional() });
  bus.register<z.infer<typeof create>>('CreateSession', (p, ctx) => {
    const sid = p.sessionId ?? `s_${randomUUID().slice(0, 8)}`;
    if (store.streamVersion(sid)) throw new DomainError(`Session ${sid} already exists`, 'conflict');
    const usable = providers.usable();
    const pp = p.plannerProvider ?? (usable.find((x) => x.id === 'claude') ?? usable[0]).id;
    const model = p.plannerModel ?? providers.get(pp).defaultModel;
    checkModel(pp, model);
    const count = new Set(store.readAll().filter((e) => e.type === 'SessionCreated').map((e) => e.streamId)).size;
    return store.append(sid, 0, [ev('SessionCreated', { sessionId: sid, name: p.name ?? `Session ${count + 1}`, plannerProvider: pp, plannerModel: model })], ctx.meta);
  }, (i) => create.parse(i ?? {}));

  onSession('RenameSession', { name: z.string().trim().min(1).max(80) }, (s, p) => {
    requireSession(s);
    return p.name === s.name ? [] : [ev('SessionRenamed', { sessionId: s.id, name: p.name })];
  });
  onSession('ArchiveSession', {}, (s) => {
    requireSession(s);
    if (s.status === 'archived') return [];
    if (hasLiveWork(s)) throw new DomainError('Stop the running crew before archiving this session.', 'busy');
    return [ev('SessionArchived', { sessionId: s.id })];
  });
  onSession('RestoreSession', {}, (s) => (requireSession(s).status === 'archived' ? [ev('SessionRestored', { sessionId: s.id })] : []));
  onSession('ChangePlanner', { plannerProvider: provider, plannerModel: z.string() }, (s, p) => {
    requireActive(s);
    checkModel(p.plannerProvider, p.plannerModel);
    return [ev('SessionPlannerChanged', { sessionId: s.id, plannerProvider: p.plannerProvider, plannerModel: p.plannerModel })];
  });

  /* ---------------------------------------------------------------- crew definition */

  onSession('RequestCrew', { prompt: z.string().trim().min(3).max(8000) }, (s, p) => {
    requireActive(s);
    if (hasLiveWork(s)) throw new DomainError('A crew is already being planned or running in this session.', 'busy');
    const out: { type: string; payload: unknown }[] = [];
    for (const pr of s.proposals.values()) if (pr.status === 'proposed') out.push(ev('CrewProposalRejected', { sessionId: s.id, proposalId: pr.id, reason: 'Replaced by a new request' }));
    out.push(ev('CrewRequested', { sessionId: s.id, proposalId: `p_${randomUUID().slice(0, 8)}`, prompt: p.prompt, plannerProvider: s.plannerProvider, plannerModel: s.plannerModel }));
    return out;
  });

  onSession('UpdateProposedAgent', {
    proposalId: id, agentId: id,
    changes: z.object({ name: z.string().trim().min(1).max(40), role: z.string().trim().min(1).max(40), task: z.string().trim().min(1).max(2000), provider, model: z.string() }).partial(),
  }, (s, p) => {
    requireActive(s);
    const pr = requireProposal(s, p.proposalId, 'proposed');
    const agent = [pr.plan!.lead, ...pr.plan!.agents].find((a) => a.id === p.agentId);
    if (!agent) throw new DomainError(`Agent ${p.agentId} is not in this proposal`, 'not_found');
    const next = { ...agent, ...p.changes };
    if (p.changes.provider && !p.changes.model) next.model = providers.get(p.changes.provider).defaultModel;
    checkModel(next.provider, next.model);
    const changes = { ...p.changes, ...(next.model !== agent.model ? { model: next.model } : {}) };
    return [ev('ProposedAgentUpdated', { sessionId: s.id, proposalId: pr.id, agentId: agent.id, changes })];
  });

  onSession('RemoveProposedAgent', { proposalId: id, agentId: id }, (s, p) => {
    requireActive(s);
    const pr = requireProposal(s, p.proposalId, 'proposed');
    if (p.agentId === pr.plan!.lead.id) throw new DomainError('The lead cannot be removed.', 'invalid_state');
    if (!pr.plan!.agents.some((a) => a.id === p.agentId)) throw new DomainError(`Agent ${p.agentId} is not in this proposal`, 'not_found');
    if (pr.plan!.agents.length <= 1) throw new DomainError('A crew needs at least one agent besides the lead.', 'invalid_state');
    return [ev('ProposedAgentRemoved', { sessionId: s.id, proposalId: pr.id, agentId: p.agentId })];
  });

  onSession('RejectProposal', { proposalId: id, reason: z.string().max(400).optional() }, (s, p) => {
    requireProposal(s, p.proposalId, 'proposed');
    return [ev('CrewProposalRejected', { sessionId: s.id, proposalId: p.proposalId, reason: p.reason })];
  });

  onSession('ConfirmCrew', { proposalId: id }, (s, p) => {
    requireActive(s);
    const pr = requireProposal(s, p.proposalId, 'proposed');
    if (hasLiveWork(s)) throw new DomainError('Another crew is still running in this session.', 'busy');
    const plan: CrewPlan = structuredClone(pr.plan!);
    validatePlan(plan);
    const runId = `r_${randomUUID().slice(0, 8)}`;
    return [
      ev('CrewConfirmed', { sessionId: s.id, proposalId: pr.id, runId, plan }),
      ev('RunStarted', { sessionId: s.id, runId, proposalId: pr.id, prompt: pr.prompt, plan }),
    ];
  });

  /* ---------------------------------------------------------------- steering a run */

  const run = { runId: id };
  const agentRef = { runId: id, agentId: id };

  onSession('StopAgent', agentRef, (s, p) => {
    const a = requireAgent(s, p.runId, p.agentId);
    if (a.status !== 'running' && a.status !== 'pending') throw new DomainError(`${a.spec.name} is ${a.status}; only running or waiting agents can be stopped.`, 'invalid_state');
    return [ev('AgentStopped', { sessionId: s.id, runId: p.runId, agentId: p.agentId, reason: 'Stopped by you' })];
  });

  onSession('RetryAgent', agentRef, (s, p) => {
    requireActive(s);
    const r = requireRun(s, p.runId);
    const a = requireAgent(s, p.runId, p.agentId);
    if (a.status !== 'failed' && a.status !== 'stopped') throw new DomainError(`${a.spec.name} is ${a.status}; only failed or stopped agents can be retried.`, 'invalid_state');
    if (r.status === 'done') throw new DomainError('This run has finished.', 'invalid_state');
    if (s.activeRun !== r.id) throw new DomainError('Only the latest run can be resumed.', 'invalid_state');
    const out: { type: string; payload: unknown }[] = [ev('AgentRetryRequested', { sessionId: s.id, runId: r.id, agentId: a.spec.id, attempt: a.attempt + 1 })];
    if (r.status !== 'running') out.unshift(ev('RunResumed', { sessionId: s.id, runId: r.id }));
    return out;
  });

  onSession('ResumeRun', run, (s, p) => {
    requireActive(s);
    const r = requireRun(s, p.runId);
    if (r.status === 'done' || r.status === 'running') throw new DomainError(`This run is ${r.status}.`, 'invalid_state');
    if (s.activeRun !== r.id) throw new DomainError('Only the latest run can be resumed.', 'invalid_state');
    const out: { type: string; payload: unknown }[] = [ev('RunResumed', { sessionId: s.id, runId: r.id })];
    for (const a of r.agents.values()) if (a.status === 'failed' || a.status === 'stopped') out.push(ev('AgentRetryRequested', { sessionId: s.id, runId: r.id, agentId: a.spec.id, attempt: a.attempt + 1 }));
    return out;
  });

  onSession('MessageAgent', { ...agentRef, text: z.string().trim().min(1).max(2000) }, (s, p) => {
    requireAgent(s, p.runId, p.agentId);
    return [ev('AgentMessaged', { sessionId: s.id, runId: p.runId, agentId: p.agentId, text: p.text })];
  });

  onSession('StopRun', run, (s, p) => {
    const r = requireRun(s, p.runId);
    if (r.status === 'done' || r.status === 'stopped') throw new DomainError(`This run is already ${r.status}.`, 'invalid_state');
    const out: { type: string; payload: unknown }[] = [];
    for (const a of r.agents.values()) if (a.status === 'running' || a.status === 'pending') out.push(ev('AgentStopped', { sessionId: s.id, runId: r.id, agentId: a.spec.id, reason: 'Run stopped by you' }));
    out.push(ev('RunStopped', { sessionId: s.id, runId: r.id, reason: 'Stopped by you' }));
    return out;
  });

  /* ---------------------------------------------------------------- internal: process managers report back */

  onSession('RecordProposal', { proposalId: id, plan: z.any() }, (s, p) => {
    const pr = requireProposal(s, p.proposalId);
    if (pr.status !== 'planning') return [];
    validatePlan(p.plan as CrewPlan);
    return [ev('CrewProposed', { sessionId: s.id, proposalId: pr.id, plan: p.plan as CrewPlan })];
  });
  onSession('RecordProposalFailure', { proposalId: id, error: z.string() }, (s, p) => {
    const pr = requireProposal(s, p.proposalId);
    return pr.status === 'planning' ? [ev('CrewProposalFailed', { sessionId: s.id, proposalId: pr.id, error: p.error })] : [];
  });

  const attemptRef = { ...agentRef, attempt: z.number().int() };
  /** Output from a stale attempt (stopped, retried) is dropped, never an error. */
  const live = (s: SessionState, p: { runId: string; agentId: string; attempt: number }) => {
    const r = s.runs.get(p.runId); const a = r?.agents.get(p.agentId);
    return Boolean(r && a && r.status === 'running' && a.status === 'running' && a.attempt === p.attempt);
  };

  onSession('StartAgent', attemptRef, (s, p) => {
    const r = requireRun(s, p.runId); const a = requireAgent(s, p.runId, p.agentId);
    if (r.status !== 'running' || a.status !== 'pending') return [];
    return [ev('AgentStarted', { sessionId: s.id, runId: r.id, agentId: a.spec.id, attempt: p.attempt })];
  });
  onSession('AppendAgentOutput', { ...attemptRef, chunks: z.array(z.object({ kind: z.enum(['text', 'activity', 'tool', 'note', 'error']), text: z.string() })) }, (s, p) =>
    live(s, p) ? p.chunks.map((c) => ev('AgentOutputAppended', { sessionId: s.id, runId: p.runId, agentId: p.agentId, kind: c.kind as OutputKind, text: c.text })) : []);
  onSession('ReportAgentUsage', { ...attemptRef, inputTokens: z.number(), outputTokens: z.number(), cost: z.number().optional() }, (s, p) =>
    live(s, p) ? [ev('AgentUsageReported', { sessionId: s.id, runId: p.runId, agentId: p.agentId, inputTokens: p.inputTokens, outputTokens: p.outputTokens, cost: p.cost })] : []);
  onSession('CompleteAgent', { ...attemptRef, result: z.string() }, (s, p) =>
    live(s, p) ? [ev('AgentCompleted', { sessionId: s.id, runId: p.runId, agentId: p.agentId, result: p.result })] : []);
  onSession('FailAgent', { ...attemptRef, error: z.string(), force: z.boolean().optional() }, (s, p) => {
    const a = s.runs.get(p.runId)?.agents.get(p.agentId);
    const ok = p.force ? a?.status === 'running' : live(s, p);
    return ok ? [ev('AgentFailed', { sessionId: s.id, runId: p.runId, agentId: p.agentId, error: p.error })] : [];
  });
  onSession('FlagRun', { ...run, reason: z.string() }, (s, p) =>
    requireRun(s, p.runId).status === 'running' ? [ev('RunNeedsAttention', { sessionId: s.id, runId: p.runId, reason: p.reason })] : []);
  onSession('CompleteRun', { ...run, result: z.string() }, (s, p) =>
    requireRun(s, p.runId).status === 'running' ? [ev('RunCompleted', { sessionId: s.id, runId: p.runId, result: p.result })] : []);

  return repo;
}
