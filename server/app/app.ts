/** Composition root: wires the write side, the read side and the process managers. */
import { CommandBus, EventStore, MemoryPersistence, project, QueryBus, type EventPersistence } from '../cqrs/core';
import { EventLogProjection } from '../projections/event-log';
import { SessionsProjection } from '../projections/sessions';
import type { ProviderView } from '../projections/views';
import { defaultRegistry, type ProviderRegistry } from '../providers/registry';
import { CONNECTIONS, effectiveConnections, type ConnectionId } from '../domain/connections';
import { Integrations } from '../integrations';
import { PullRequestsProjection } from '../projections/pull-requests';
import { SettingsProjection } from '../projections/settings';
import type { ConnectionView } from '../projections/views';
import { registerCommands, SettingsRepository } from './commands';
import { GitWorkflow } from './git-workflow';
import { Orchestrator } from './orchestrator';
import { RunResources } from './run-resources';
import { SiteDeployer } from './site-deployer';

export type DashboardApp = Awaited<ReturnType<typeof createApp>>;

export async function createApp(opts: { persistence?: EventPersistence; providers?: ProviderRegistry; integrations?: Integrations; orchestrate?: boolean; watchProviders?: boolean } = {}) {
  const store = new EventStore(opts.persistence ?? new MemoryPersistence());
  await store.init();
  const providers = opts.providers ?? defaultRegistry();
  const integrations = opts.integrations ?? new Integrations();

  // Write side
  const commands = new CommandBus();
  const settingsRepo = new SettingsRepository(store);
  const repo = registerCommands(commands, store, providers, settingsRepo);

  // Read side
  const sessions = new SessionsProjection();
  const eventLog = new EventLogProjection();
  const pullRequests = new PullRequestsProjection();
  const settings = new SettingsProjection();
  project(store, [sessions, eventLog, pullRequests, settings]);

  const queries = new QueryBus();
  queries.register('ListSessions', (p: { includeArchived?: boolean }) => sessions.list(p?.includeArchived ?? true));
  queries.register('GetSession', (p: { sessionId: string }) => sessions.get(p.sessionId));
  queries.register('ListEvents', (p: { sessionId?: string; types?: string[]; limit?: number; before?: number }) => eventLog.query(p ?? {}));
  queries.register('ListProviders', (): ProviderView[] => providers.list().map((p) => {
    const st = p.status();
    const conn = p.id === 'mock' ? undefined : settings.get()[p.id as ConnectionId];
    const chosen = conn?.config.defaultModel;
    return {
      id: p.id, label: p.label, description: p.description, configured: st.configured, checking: Boolean(st.checking), simulated: providers.isSimulated(p.id), detail: st.detail, checks: st.checks,
      defaultModel: chosen && p.models.some((m) => m.id === chosen) ? chosen : p.defaultModel, models: p.models, enabled: conn?.enabled ?? true,
    };
  }));

  queries.register('ListPullRequests', (p: { sessionId?: string }) => pullRequests.list(p ?? {}));
  queries.register('GetPullRequest', (p: { prId: string }) => pullRequests.get(p.prId));
  queries.register('ListConnections', (p: { sessionId?: string }): ConnectionView[] => {
    const global = settings.get();
    const session = p?.sessionId ? sessions.get(p.sessionId) : undefined;
    const eff = session ? effectiveConnections(global, session.overrides) : undefined;
    return CONNECTIONS.map((c) => {
      const g = global[c.id];
      let status: ConnectionView['status'];
      if (c.kind === 'provider') {
        const st = providers.has(c.id) ? providers.get(c.id).status() : undefined;
        status = { ok: Boolean(st?.configured), checking: Boolean(st?.checking), detail: st?.detail ?? '', checks: st?.checks ?? [] };
      } else {
        // A session that changes the config is checked with its own values.
        const config = eff && eff[c.id].source === 'session' ? eff[c.id].config : g.config;
        const st = integrations.status(c.id, config);
        status = { ok: st.ok, checking: Boolean(st.checking), detail: st.detail, checks: st.checks };
      }
      return {
        id: c.id, kind: c.kind, label: c.label, description: c.description, fields: c.fields, enabled: g.enabled, config: g.config, status,
        ...(eff ? { session: { override: session!.overrides[c.id], enabled: eff[c.id].enabled, config: eff[c.id].config, source: eff[c.id].source } } : {}),
      };
    });
  });

  /** Re-checks connections: all of them, or one with a session's effective config. */
  const checkConnections = async (p: { id?: ConnectionId; sessionId?: string } = {}) => {
    const global = settings.get();
    if (!p.id) { await Promise.all([providers.refresh(), integrations.refresh(global)]); return; }
    const spec = CONNECTIONS.find((c) => c.id === p.id);
    if (!spec) return;
    if (spec.kind === 'provider') { await providers.get(spec.id as 'claude' | 'codex').refresh?.(); return; }
    const session = p.sessionId ? sessions.get(p.sessionId) : undefined;
    const config = session ? effectiveConnections(global, session.overrides)[spec.id].config : global[spec.id].config;
    await integrations.check(spec.id, config);
  };

  // Process managers
  const resources = new RunResources(store, commands, repo, settingsRepo, integrations);
  const orchestrator = new Orchestrator(store, commands, repo, providers, settingsRepo, resources);
  const git = new GitWorkflow(store, commands, repo, settingsRepo, integrations);
  const deployer = new SiteDeployer(store, commands, repo, settingsRepo, integrations);
  const managers = opts.orchestrate === false ? [] : [orchestrator.start(), git.start(), resources.start(), deployer.start()];
  const stopWatch = opts.watchProviders ? providers.watch() : () => {};
  let watchConnections: NodeJS.Timeout | undefined;
  if (opts.watchProviders) {
    void integrations.refresh(settings.get());
    watchConnections = setInterval(() => void integrations.refresh(settings.get()), 120_000);
    watchConnections.unref?.();
  }
  const stop = () => { managers.forEach((m) => m()); stopWatch(); if (watchConnections) clearInterval(watchConnections); };

  return {
    store, commands, queries, sessions, providers, integrations, checkConnections,
    refreshPullRequests: () => git.refreshPullRequests(),
    close: async () => { stop(); await store.flush(); },
  };
}
