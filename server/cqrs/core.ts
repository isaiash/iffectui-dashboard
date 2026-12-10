/**
 * Minimal, dependency-free CQRS + event sourcing core.
 *
 * - Commands go through the CommandBus to exactly one handler, which decides
 *   which events to append to the EventStore (the write side).
 * - The EventStore is the single source of truth: an append-only log with
 *   optimistic concurrency per stream.
 * - Projections subscribe to the store and keep denormalised read models.
 * - Queries go through the QueryBus and only ever read those read models
 *   (the read side). Nothing on the read side can change state.
 */
import { randomUUID } from 'node:crypto';

export type EventMeta = { commandId?: string; commandType?: string; actor?: 'user' | 'system' };

export type StoredEvent<T extends string = string, P = unknown> = {
  /** Global position in the log, starting at 1. */
  seq: number;
  id: string;
  type: T;
  streamId: string;
  /** Position inside the stream, starting at 1. */
  version: number;
  at: string;
  payload: P;
  meta?: EventMeta;
};

export type NewEvent = { type: string; payload: unknown };

export class ConcurrencyError extends Error {
  constructor(streamId: string, expected: number, actual: number) {
    super(`Stream ${streamId} is at version ${actual}, expected ${expected}`);
    this.name = 'ConcurrencyError';
  }
}

/** A domain rule was broken: the command is rejected and nothing is appended. */
export class DomainError extends Error {
  constructor(message: string, readonly code = 'rejected') {
    super(message);
    this.name = 'DomainError';
  }
}

export interface EventPersistence {
  load(): Promise<StoredEvent[]>;
  write(events: StoredEvent[]): Promise<void>;
}

/** Keeps everything in memory; good for tests. */
export class MemoryPersistence implements EventPersistence {
  constructor(private events: StoredEvent[] = []) {}
  async load() { return [...this.events]; }
  async write(events: StoredEvent[]) { this.events.push(...events); }
}

type Listener = (event: StoredEvent) => void;

export class EventStore {
  private log: StoredEvent[] = [];
  private streams = new Map<string, StoredEvent[]>();
  private listeners = new Set<Listener>();
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private persistence: EventPersistence = new MemoryPersistence()) {}

  async init() {
    for (const e of await this.persistence.load()) this.index(e);
  }

  get position() { return this.log.length; }

  private index(e: StoredEvent) {
    this.log.push(e);
    const s = this.streams.get(e.streamId) ?? [];
    s.push(e);
    this.streams.set(e.streamId, s);
  }

  streamVersion(streamId: string) { return this.streams.get(streamId)?.length ?? 0; }
  readStream(streamId: string): readonly StoredEvent[] { return this.streams.get(streamId) ?? []; }
  readAll(fromSeq = 0): readonly StoredEvent[] { return fromSeq <= 0 ? this.log : this.log.slice(fromSeq); }

  /**
   * Appends events to one stream. `expectedVersion` guards against two
   * commands deciding on the same state at the same time.
   */
  append(streamId: string, expectedVersion: number, events: NewEvent[], meta?: EventMeta): StoredEvent[] {
    const actual = this.streamVersion(streamId);
    if (actual !== expectedVersion) throw new ConcurrencyError(streamId, expectedVersion, actual);
    if (!events.length) return [];
    const at = new Date().toISOString();
    const stored = events.map((e, i): StoredEvent => ({
      seq: this.log.length + i + 1,
      id: randomUUID(),
      type: e.type,
      streamId,
      version: actual + i + 1,
      at,
      payload: e.payload,
      meta,
    }));
    stored.forEach((e) => this.index(e));
    // Persist in order, without blocking the caller.
    this.writing = this.writing.then(() => this.persistence.write(stored)).catch((err) => console.error('[event-store] write failed', err));
    for (const e of stored) for (const l of this.listeners) {
      try { l(e); } catch (err) { console.error('[event-store] listener failed', err); }
    }
    return stored;
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  flush() { return this.writing; }
}

/* ------------------------------------------------------------------ buses */

export type Command<T extends string = string, P = unknown> = { type: T; payload: P; meta?: EventMeta };
export type CommandResult = { commandId: string; events: StoredEvent[] };
export type CommandHandler<P = any> = (payload: P, ctx: { commandId: string; meta: EventMeta }) => StoredEvent[] | Promise<StoredEvent[]>;

export class CommandBus {
  private handlers = new Map<string, { handler: CommandHandler; parse?: (input: unknown) => unknown }>();
  private queues = new Map<string, Promise<unknown>>();

  register<P>(type: string, handler: CommandHandler<P>, parse?: (input: unknown) => P) {
    if (this.handlers.has(type)) throw new Error(`Command ${type} already has a handler`);
    this.handlers.set(type, { handler, parse });
  }

  has(type: string) { return this.handlers.has(type); }
  types() { return [...this.handlers.keys()]; }

  /**
   * Dispatches a command. Commands that share a `lane` (usually the
   * aggregate id) run one after the other, so a handler always decides on the
   * latest state; a ConcurrencyError is retried once.
   */
  dispatch(command: Command, lane = 'global'): Promise<CommandResult> {
    const entry = this.handlers.get(command.type);
    if (!entry) return Promise.reject(new DomainError(`Unknown command ${command.type}`, 'unknown_command'));
    const commandId = randomUUID();
    const meta: EventMeta = { actor: 'user', ...command.meta, commandId, commandType: command.type };
    const run = async () => {
      const payload = entry.parse ? entry.parse(command.payload) : command.payload;
      try {
        return { commandId, events: await entry.handler(payload, { commandId, meta }) };
      } catch (err) {
        if (err instanceof ConcurrencyError) return { commandId, events: await entry.handler(payload, { commandId, meta }) };
        throw err;
      }
    };
    const prev = this.queues.get(lane) ?? Promise.resolve();
    const next = prev.then(run, run);
    const tail = next.catch(() => undefined);
    this.queues.set(lane, tail);
    tail.then(() => { if (this.queues.get(lane) === tail) this.queues.delete(lane); });
    return next;
  }
}

export type QueryHandler<P = any, R = unknown> = (params: P) => R;

export class QueryBus {
  private handlers = new Map<string, QueryHandler>();
  register<P, R>(type: string, handler: QueryHandler<P, R>) { this.handlers.set(type, handler); }
  ask<R = unknown>(type: string, params: unknown = {}): R {
    const h = this.handlers.get(type);
    if (!h) throw new DomainError(`Unknown query ${type}`, 'unknown_query');
    return h(params) as R;
  }
}

/** A projection folds events into a read model. */
export interface Projection {
  name: string;
  apply(event: StoredEvent): void;
}

export function project(store: EventStore, projections: Projection[]) {
  for (const e of store.readAll()) for (const p of projections) p.apply(e);
  return store.subscribe((e) => { for (const p of projections) p.apply(e); });
}
