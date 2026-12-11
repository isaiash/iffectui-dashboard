/**
 * Write side: one handler per command. Each handler loads the Session
 * aggregate, checks the rules and appends events. Handlers never read
 * projections and never call providers; slow work is done by process
 * managers (see orchestrator.ts) that react to the events.
 */
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { expandHome } from '../integrations/memory';
import { z } from 'zod';
import { CommandBus, DomainError, EventStore, type CommandHandler, type StoredEvent } from '../cqrs/core';
import { evolve, emptySession, hasLiveWork, requireActive, requireAgent, requireProposal, requirePullRequest, requireRun, requireSession, validatePlan, type SessionState } from '../domain/session';
import { CONNECTION_IDS, effectiveConnections, evolveSettings, defaultSettings, MEMORY_IDS, missingFields, REPO, SETTINGS_STREAM, specOf, validateConfig, type ConnectionId, type EffectiveConnections, type GlobalSettings, type SessionOverride } from '../domain/connections';
import type { CrewPlan, DomainEvent, EventPayloads, EventType, OutputKind, ProviderId } from '../domain/types';
import type { ProviderRegistry } from '../providers/registry';

const ev = <K extends EventType>(type: K, payload: EventPayloads[K]) => ({ type, payload });
const id = z.string().min(1).max(80);
const provider = z.enum(['claude', 'codex', 'mock']);
const sessionId = { sessionId: id };
const connectionId = z.enum(CONNECTION_IDS as [ConnectionId, ...ConnectionId[]]);
const configShape = z.record(z.string(), z.string().max(500));

/** Caches the global connection settings and keeps them current from the store. */
export class SettingsRepository {
  private cache?: { version: number; state: GlobalSettings };
  constructor(private store: EventStore) {}
  load() {
    const version = this.store.streamVersion(SETTINGS_STREAM);
    if (this.cache?.version !== version) {
      const state = this.store.readStream(SETTINGS_STREAM).reduce((s, e) => evolveSettings(s, e as unknown as DomainEvent), defaultSettings());
      this.cache = { version, state };
    }
    return this.cache;
  }
  /** The settings that apply to one session: the defaults merged with its overrides. */
  effective(s: Pick<SessionState, 'overrides'>): EffectiveConnections { return effectiveConnections(this.load().state, s.overrides); }
}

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
  'SetConnectionEnabled', 'ConfigureConnection',
  'OverrideSessionConnection', 'ResetSessionConnection', 'SetSessionRepository', 'SetAutoPr',
  'SyncWorkspace', 'ApprovePullRequest', 'DiscardPullRequest', 'MergePullRequest',
  'DeploySite',
]);

export function registerCommands(bus: CommandBus, store: EventStore, providers: ProviderRegistry, settings = new SettingsRepository(store)) {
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

  const checkModel = (p: ProviderId, model: string, eff?: EffectiveConnections) => {
    if (!providers.has(p)) throw new DomainError(`Unknown provider ${p}`, 'invalid_payload');
    if (!providers.get(p).models.some((m) => m.id === model)) throw new DomainError(`${providers.get(p).label} has no model ${model}`, 'invalid_payload');
    if (eff && p !== 'mock' && !eff[p as ConnectionId]?.enabled) throw new DomainError(`${providers.get(p).label} is turned off${eff[p as ConnectionId]?.source === 'session' ? ' for this session' : ''}. Turn it on in Connections.`, 'invalid_state');
  };
  /** The provider's default model: the one chosen in Connections, else the provider's own. */
  const defaultModel = (p: ProviderId, eff: EffectiveConnections) => {
    const chosen = p !== 'mock' ? eff[p as ConnectionId]?.config.defaultModel : '';
    return chosen && providers.get(p).models.some((m) => m.id === chosen) ? chosen : providers.get(p).defaultModel;
  };

  /* ---------------------------------------------------------------- sessions */

  const create = z.object({ sessionId: id.optional(), name: z.string().trim().min(1).max(80).optional(), plannerProvider: provider.optional(), plannerModel: z.string().optional() });
  bus.register<z.infer<typeof create>>('CreateSession', (p, ctx) => {
    const sid = p.sessionId ?? `s_${randomUUID().slice(0, 8)}`;
    if (store.streamVersion(sid)) throw new DomainError(`Session ${sid} already exists`, 'conflict');
    const eff = settings.effective({ overrides: {} });
    const usable = providers.usable((x) => eff[x as ConnectionId]?.enabled ?? true);
    const pp = p.plannerProvider ?? (usable.find((x) => x.id === 'claude') ?? usable[0]).id;
    const model = p.plannerModel ?? defaultModel(pp, eff);
    checkModel(pp, model, eff);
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
    checkModel(p.plannerProvider, p.plannerModel, settings.effective(s));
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
    const eff = settings.effective(s);
    if (p.changes.provider && !p.changes.model) next.model = defaultModel(p.changes.provider, eff);
    checkModel(next.provider, next.model, eff);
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
    const eff = settings.effective(s);
    for (const a of [plan.lead, ...plan.agents]) {
      if (a.provider !== 'mock' && !eff[a.provider as ConnectionId]?.enabled) throw new DomainError(`${a.name} uses ${providers.get(a.provider).label}, which is turned off for this session. Pick another provider or turn it on in Connections.`, 'invalid_state');
    }
    if (s.repo && !eff.github.enabled) throw new DomainError(`This session works on ${s.repo.fullName}, but GitHub is turned off. Turn it on in Connections or remove the repository.`, 'invalid_state');
    const runId = `r_${randomUUID().slice(0, 8)}`;
    return [
      ev('CrewConfirmed', { sessionId: s.id, proposalId: pr.id, runId, plan }),
      ev('RunStarted', { sessionId: s.id, runId, proposalId: pr.id, prompt: pr.prompt, plan, ...(s.repo ? { repo: { ...s.repo }, autoPr: s.autoPr } : {}) }),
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
    // Before work starts again, bring the working copy up to date with the base branch (or prepare it again).
    if (r.workspace && !r.workspace.syncing && r.workspace.status !== 'preparing') out.push(ev('WorkspaceSyncRequested', { sessionId: s.id, runId: r.id }));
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

  registerConnectionCommands();
  registerWorkspaceCommands();
  return repo;

  /* ---------------------------------------------------------------- connections: global defaults */

  function registerConnectionCommands() {
    const onSettings = <S extends z.ZodRawShape>(type: string, shape: S, decide: (g: GlobalSettings, p: z.infer<z.ZodObject<S>>) => { type: string; payload: unknown }[]) => {
      const schema = z.object(shape);
      bus.register<z.infer<typeof schema>>(type, (p, ctx) => {
        const { version, state } = settings.load();
        return store.append(SETTINGS_STREAM, version, decide(state, p), ctx.meta);
      }, (input) => parse(schema, input));
    };

    onSettings('SetConnectionEnabled', { connectionId, enabled: z.boolean() }, (g, p) => {
      const current = g[p.connectionId];
      if (current.enabled === p.enabled) return [];
      if (!p.enabled) return [ev('ConnectionDisabled', { connectionId: p.connectionId })];
      const missing = missingFields(p.connectionId, current.config);
      if (missing.length) throw new DomainError(`Fill in ${missing.join(', ')} before turning ${specOf(p.connectionId).label} on.`, 'invalid_state');
      const out: { type: string; payload: unknown }[] = [];
      // Long-term memory is one choice: switching one backend on switches the others off.
      if (MEMORY_IDS.includes(p.connectionId)) for (const m of MEMORY_IDS) if (m !== p.connectionId && g[m].enabled) out.push(ev('ConnectionDisabled', { connectionId: m }));
      out.push(ev('ConnectionEnabled', { connectionId: p.connectionId }));
      return out;
    });

    onSettings('ConfigureConnection', { connectionId, config: configShape }, (g, p) => {
      const current = g[p.connectionId];
      const clean = validateConfig(p.connectionId, p.config, { merged: current.config, partial: !current.enabled });
      if (clean.defaultModel) checkModel(p.connectionId as ProviderId, clean.defaultModel);
      const config = { ...current.config, ...clean };
      if (JSON.stringify(config) === JSON.stringify(current.config)) return [];
      return [ev('ConnectionConfigured', { connectionId: p.connectionId, config })];
    });

    /* ---------------------------------------------------------------- connections: per-session overrides */

    onSession('OverrideSessionConnection', { connectionId, enabled: z.boolean().nullable().optional(), config: configShape.optional() }, (s, p) => {
      requireActive(s);
      const prev = s.overrides[p.connectionId] ?? {};
      const config = { ...(prev.config ?? {}), ...validateConfig(p.connectionId, p.config ?? {}, { partial: true }) };
      for (const k of Object.keys(config)) if (config[k] === '') delete config[k];
      if (config.defaultModel) checkModel(p.connectionId as ProviderId, config.defaultModel);
      const override: SessionOverride = {};
      const enabled = p.enabled === null ? undefined : p.enabled ?? prev.enabled;
      if (enabled !== undefined) override.enabled = enabled;
      if (Object.keys(config).length) override.config = config;
      const eff = settings.effective({ overrides: { ...s.overrides, [p.connectionId]: override } })[p.connectionId];
      if (eff.enabled) {
        const missing = missingFields(p.connectionId, eff.config);
        if (missing.length) throw new DomainError(`Fill in ${missing.join(', ')} before turning ${specOf(p.connectionId).label} on.`, 'invalid_state');
      }
      if (JSON.stringify(override) === JSON.stringify(s.overrides[p.connectionId] ?? {})) return [];
      const out: { type: string; payload: unknown }[] = [];
      if (MEMORY_IDS.includes(p.connectionId) && override.enabled) {
        for (const m of MEMORY_IDS) if (m !== p.connectionId && s.overrides[m]?.enabled) out.push(ev('SessionConnectionOverridden', { sessionId: s.id, connectionId: m, override: { ...s.overrides[m], enabled: false } }));
      }
      out.push(Object.keys(override).length
        ? ev('SessionConnectionOverridden', { sessionId: s.id, connectionId: p.connectionId, override })
        : ev('SessionConnectionReset', { sessionId: s.id, connectionId: p.connectionId }));
      return out;
    });

    onSession('ResetSessionConnection', { connectionId }, (s, p) => {
      requireSession(s);
      return s.overrides[p.connectionId] ? [ev('SessionConnectionReset', { sessionId: s.id, connectionId: p.connectionId })] : [];
    });

    onSession('SetSessionRepository', { repo: z.string().trim().max(140).nullable(), baseBranch: z.string().trim().max(200).optional() }, (s, p) => {
      requireActive(s);
      if (!p.repo) return s.repo ? [ev('SessionRepositoryChanged', { sessionId: s.id })] : [];
      const fullName = p.repo.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
      if (!REPO.test(fullName)) throw new DomainError('The repository must look like owner/name.', 'invalid_payload');
      const eff = settings.effective(s);
      const baseBranch = validateConfig('github', { defaultBase: p.baseBranch || eff.github.config.defaultBase || 'main' }, { partial: true }).defaultBase;
      if (s.repo?.fullName === fullName && s.repo.baseBranch === baseBranch) return [];
      return [ev('SessionRepositoryChanged', { sessionId: s.id, repo: { fullName, baseBranch } })];
    });

    onSession('SetAutoPr', { autoPr: z.boolean() }, (s, p) => {
      requireActive(s);
      return s.autoPr === p.autoPr ? [] : [ev('SessionAutoPrChanged', { sessionId: s.id, autoPr: p.autoPr })];
    });
  }

  /* ---------------------------------------------------------------- working copies and pull requests */

  function registerWorkspaceCommands() {
    const ref = { runId: id };
    const workspaceOf = (s: SessionState, runId: string) => {
      const w = requireRun(s, runId).workspace;
      if (!w) throw new DomainError('This run does not work on a repository.', 'invalid_state');
      return w;
    };

    onSession('SyncWorkspace', ref, (s, p) => {
      const w = workspaceOf(s, p.runId);
      if (w.status === 'preparing' || w.syncing) throw new DomainError('The working copy is already being updated.', 'busy');
      return [ev('WorkspaceSyncRequested', { sessionId: s.id, runId: p.runId })];
    });

    onSession('ApprovePullRequest', { prId: id }, (s, p) => {
      const pr = requirePullRequest(s, p.prId);
      if (pr.status !== 'review' && pr.status !== 'failed') throw new DomainError(`This pull request is ${pr.status}.`, 'invalid_state');
      return [ev('PullRequestApproved', { sessionId: s.id, prId: pr.id, auto: false })];
    });

    onSession('DiscardPullRequest', { prId: id }, (s, p) => {
      const pr = requirePullRequest(s, p.prId);
      if (pr.status !== 'review' && pr.status !== 'failed') throw new DomainError(`This pull request is ${pr.status}; only proposed ones can be discarded.`, 'invalid_state');
      return [ev('PullRequestDiscarded', { sessionId: s.id, prId: pr.id })];
    });

    onSession('MergePullRequest', { prId: id, method: z.enum(['squash', 'merge', 'rebase']).default('squash') }, (s, p) => {
      const pr = requirePullRequest(s, p.prId);
      if (pr.status !== 'open') throw new DomainError(`This pull request is ${pr.status}; only open ones can be merged.`, 'invalid_state');
      return [ev('PullRequestMergeRequested', { sessionId: s.id, prId: pr.id, method: p.method })];
    });

    /* internal: the git workflow and memory process managers report back */

    onSession('RecordWorkspaceReady', { ...ref, path: z.string(), branch: z.string(), baseSha: z.string() }, (s, p) => {
      const w = workspaceOf(s, p.runId);
      return w.status === 'preparing' ? [ev('WorkspacePrepared', { sessionId: s.id, runId: p.runId, repo: w.repo, path: p.path, branch: p.branch, baseSha: p.baseSha })] : [];
    });
    onSession('RecordWorkspaceSynced', { ...ref, baseSha: z.string(), headSha: z.string(), conflict: z.boolean().optional() }, (s, p) => {
      workspaceOf(s, p.runId);
      return [ev('WorkspaceSynced', { sessionId: s.id, runId: p.runId, baseSha: p.baseSha, headSha: p.headSha, ...(p.conflict ? { conflict: true } : {}) })];
    });
    onSession('RecordWorkspaceFailed', { ...ref, error: z.string() }, (s, p) => {
      const w = workspaceOf(s, p.runId);
      const r = requireRun(s, p.runId);
      const out: { type: string; payload: unknown }[] = [ev('WorkspaceFailed', { sessionId: s.id, runId: p.runId, error: p.error })];
      if (w.status === 'preparing' && r.status === 'running') out.push(ev('RunNeedsAttention', { sessionId: s.id, runId: p.runId, reason: `Could not prepare the working copy of ${w.repo.fullName}: ${p.error}. Fix it, then resume the run.` }));
      return out;
    });
    onSession('RecordNoChanges', ref, (s, p) => (requireRun(s, p.runId).changes ? [] : [ev('WorkspaceUnchanged', { sessionId: s.id, runId: p.runId })]));
    onSession('ProposePullRequest', {
      ...ref, title: z.string().min(1).max(256), body: z.string().max(60_000), commitSha: z.string(), diff: z.string(), conflict: z.boolean().optional(),
      files: z.array(z.object({ path: z.string(), additions: z.number(), deletions: z.number() })),
    }, (s, p) => {
      const r = requireRun(s, p.runId);
      const w = workspaceOf(s, p.runId);
      if (r.changes || !w.branch) return [];
      const prId = `pr_${randomUUID().slice(0, 8)}`;
      const out: { type: string; payload: unknown }[] = [ev('PullRequestProposed', {
        sessionId: s.id, runId: r.id, prId, repo: w.repo, branch: w.branch, title: p.title, body: p.body, commitSha: p.commitSha, files: p.files, diff: p.diff, ...(p.conflict ? { conflict: true } : {}),
      })];
      // Automatic PRs: no review step, the pull request is opened right away.
      if (r.autoPr) out.push(ev('PullRequestApproved', { sessionId: s.id, prId, auto: true }));
      return out;
    });
    onSession('RecordPullRequestOpened', { prId: id, number: z.number().int(), url: z.string() }, (s, p) =>
      requirePullRequest(s, p.prId).status === 'opening' ? [ev('PullRequestOpened', { sessionId: s.id, prId: p.prId, number: p.number, url: p.url })] : []);
    onSession('RecordPullRequestFailed', { prId: id, error: z.string(), stage: z.enum(['open', 'merge']) }, (s, p) => {
      const pr = requirePullRequest(s, p.prId);
      const expected = p.stage === 'open' ? 'opening' : 'merging';
      return pr.status === expected ? [ev('PullRequestFailed', { sessionId: s.id, prId: p.prId, error: p.error, stage: p.stage })] : [];
    });
    onSession('RecordPullRequestState', { prId: id, state: z.enum(['open', 'closed', 'merged']), reviewDecision: z.string().optional(), checks: z.string().optional() }, (s, p) => {
      const pr = requirePullRequest(s, p.prId);
      if (pr.number === undefined) return [];
      const same = (pr.status === p.state || (pr.status === 'merging' && p.state === 'open')) && pr.reviewDecision === p.reviewDecision && pr.checks === p.checks;
      return same ? [] : [ev('PullRequestStateChanged', { sessionId: s.id, prId: p.prId, state: p.state, reviewDecision: p.reviewDecision, checks: p.checks })];
    });
    /* Cloudflare Pages: publish a run's working copy, or a folder on this computer. */

    const decideDeploy = (s: SessionState, p: { runId?: string; dir?: string; branch?: string }, auto: boolean) => {
      requireActive(s);
      const cf = settings.effective(s).cloudflare;
      if (!cf.enabled) throw new DomainError(`Cloudflare Pages is off${cf.source === 'session' ? ' for this session' : ''}. Turn it on in Connections.`, 'invalid_state');
      const missing = missingFields('cloudflare', cf.config);
      if (missing.length) throw new DomainError(`Fill in ${missing.join(', ')} for Cloudflare Pages in Connections.`, 'invalid_state');
      let dir: string;
      let branch = p.branch?.trim() || cf.config.productionBranch || 'main';
      if (p.runId) {
        const w = requireRun(s, p.runId).workspace;
        if (!w?.path) throw new DomainError('This run has no working copy to publish. Deploy a folder instead.', 'invalid_state');
        dir = cf.config.outputDir && cf.config.outputDir !== '.' ? join(w.path, cf.config.outputDir) : w.path;
        if (auto && !p.branch) branch = `run-${p.runId.replace(/^r_/, '')}`;
      } else {
        const raw = p.dir?.trim();
        if (!raw) throw new DomainError('Choose a run or a folder to publish.', 'invalid_payload');
        if (!raw.startsWith('~') && !isAbsolute(raw)) throw new DomainError('The folder must be an absolute path, like ~/sites/my-site.', 'invalid_payload');
        dir = expandHome(raw);
      }
      validateConfig('cloudflare', { productionBranch: branch }, { partial: true });
      if ([...s.deployments.values()].some((d) => d.status === 'deploying' && d.dir === dir)) throw new DomainError('This folder is already being deployed.', 'busy');
      return [ev('SiteDeployRequested', { sessionId: s.id, deployId: `d_${randomUUID().slice(0, 8)}`, ...(p.runId ? { runId: p.runId } : {}), dir, project: cf.config.project, branch, auto })];
    };
    const deployShape = { runId: id.optional(), dir: z.string().max(1000).optional(), branch: z.string().max(200).optional() };
    onSession('DeploySite', deployShape, (s, p) => decideDeploy(s, p, false));
    onSession('RequestAutoDeploy', { runId: id }, (s, p) => decideDeploy(s, p, true));
    onSession('RecordSiteDeployed', { deployId: id, url: z.string().url() }, (s, p) =>
      s.deployments.get(p.deployId)?.status === 'deploying' ? [ev('SiteDeployed', { sessionId: s.id, deployId: p.deployId, url: p.url })] : []);
    onSession('RecordSiteDeployFailed', { deployId: id, error: z.string() }, (s, p) =>
      s.deployments.get(p.deployId)?.status === 'deploying' ? [ev('SiteDeployFailed', { sessionId: s.id, deployId: p.deployId, error: p.error })] : []);

    onSession('RecordMemory', { ...ref, backend: connectionId, ref: z.string().optional(), error: z.string().optional() }, (s, p) => {
      requireRun(s, p.runId);
      return p.error
        ? [ev('MemoryRetainFailed', { sessionId: s.id, runId: p.runId, backend: p.backend, error: p.error })]
        : [ev('MemoryRetained', { sessionId: s.id, runId: p.runId, backend: p.backend, ref: p.ref ?? '' })];
    });
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw new DomainError(r.error.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '), 'invalid_payload');
  return r.data;
}
