/** Composition root: wires the write side, the read side and the process managers. */
import { CommandBus, EventStore, MemoryPersistence, project, QueryBus, type EventPersistence } from '../cqrs/core';
import { EventLogProjection } from '../projections/event-log';
import { SessionsProjection } from '../projections/sessions';
import type { ProviderView } from '../projections/views';
import { defaultRegistry, type ProviderRegistry } from '../providers/registry';
import { registerCommands } from './commands';
import { Orchestrator } from './orchestrator';

export type DashboardApp = Awaited<ReturnType<typeof createApp>>;

export async function createApp(opts: { persistence?: EventPersistence; providers?: ProviderRegistry; orchestrate?: boolean; watchProviders?: boolean } = {}) {
  const store = new EventStore(opts.persistence ?? new MemoryPersistence());
  await store.init();
  const providers = opts.providers ?? defaultRegistry();

  // Write side
  const commands = new CommandBus();
  const repo = registerCommands(commands, store, providers);

  // Read side
  const sessions = new SessionsProjection();
  const eventLog = new EventLogProjection();
  project(store, [sessions, eventLog]);

  const queries = new QueryBus();
  queries.register('ListSessions', (p: { includeArchived?: boolean }) => sessions.list(p?.includeArchived ?? true));
  queries.register('GetSession', (p: { sessionId: string }) => sessions.get(p.sessionId));
  queries.register('ListEvents', (p: { sessionId?: string; types?: string[]; limit?: number; before?: number }) => eventLog.query(p ?? {}));
  queries.register('ListProviders', (): ProviderView[] => providers.list().map((p) => {
    const st = p.status();
    return { id: p.id, label: p.label, description: p.description, configured: st.configured, checking: Boolean(st.checking), simulated: providers.isSimulated(p.id), detail: st.detail, checks: st.checks, defaultModel: p.defaultModel, models: p.models };
  }));

  // Process managers
  const orchestrator = new Orchestrator(store, commands, repo, providers);
  const stopRunner = opts.orchestrate === false ? () => {} : orchestrator.start();
  const stopWatch = opts.watchProviders ? providers.watch() : () => {};
  const stop = () => { stopRunner(); stopWatch(); };

  return { store, commands, queries, sessions, providers, close: async () => { stop(); await store.flush(); } };
}
