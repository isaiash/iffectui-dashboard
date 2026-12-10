import type { Projection, StoredEvent } from '../cqrs/core';
import type { EventView } from './views';

/** Projection: a bounded, queryable copy of the raw event log. */
export class EventLogProjection implements Projection {
  name = 'event-log';
  private events: EventView[] = [];
  private counts = new Map<string, number>();
  constructor(private max = 5000) {}

  apply(e: StoredEvent) {
    this.events.push({ seq: e.seq, id: e.id, type: e.type, streamId: e.streamId, version: e.version, at: e.at, payload: e.payload, actor: e.meta?.actor });
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max);
    this.counts.set(e.type, (this.counts.get(e.type) ?? 0) + 1);
  }

  query(q: { sessionId?: string; types?: string[]; limit?: number; before?: number }) {
    const limit = Math.min(Math.max(q.limit ?? 200, 1), 1000);
    const out: EventView[] = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.events[i];
      if (q.before && e.seq >= q.before) continue;
      if (q.sessionId && e.streamId !== q.sessionId) continue;
      if (q.types?.length && !q.types.includes(e.type)) continue;
      out.push(e);
    }
    return { events: out, total: this.events.at(-1)?.seq ?? 0, counts: Object.fromEntries(this.counts) };
  }
}
