/**
 * Client side of CQRS: `send` posts commands, `useQuery` reads read models,
 * and one EventSource tells us when to read again. The UI never derives
 * state from commands it sent; it waits for the read model to change.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { EventView } from '../../server/projections/views';

export class ApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) { super(message); }
}

export type CommandAck = { commandId: string; position: number; events: { seq: number; type: string; streamId: string; version: number }[] };

export async function send(type: string, payload: Record<string, unknown> = {}): Promise<CommandAck> {
  const res = await fetch(`/api/commands/${type}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? res.statusText, body.code ?? 'error', res.status);
  return body;
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? res.statusText, body.code ?? 'error', res.status);
  return body as T;
}

/* ------------------------------------------------------------------ live event feed */

type Listener = (e: EventView) => void;
const listeners = new Set<Listener>();
let source: EventSource | undefined;
let connected = false;
const statusListeners = new Set<() => void>();

function connect() {
  if (source) return;
  source = new EventSource('/api/stream');
  source.addEventListener('hello', () => { connected = true; statusListeners.forEach((l) => l()); listeners.forEach((l) => l({ seq: 0, id: 'hello', type: '__reconnected', streamId: '', version: 0, at: '', payload: null })); });
  source.addEventListener('domain', (m) => { const e = JSON.parse((m as MessageEvent).data) as EventView; listeners.forEach((l) => l(e)); });
  source.onerror = () => { connected = false; statusListeners.forEach((l) => l()); };
}

export function onEvent(fn: Listener) {
  connect();
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useConnected() {
  connect();
  return useSyncExternalStore((cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); }, () => connected);
}

/**
 * Reads a read model and reads it again (throttled) whenever an event that
 * `affects` it arrives.
 */
export function useQuery<T>(url: string | null, affects: (e: EventView) => boolean = () => true, throttleMs = 120) {
  const [state, setState] = useState<{ data?: T; error?: ApiError; loading: boolean; url: string | null }>({ loading: Boolean(url), url });
  const affectsRef = useRef(affects);
  affectsRef.current = affects;
  useEffect(() => {
    if (!url) { setState({ loading: false, url }); return; }
    let alive = true;
    let timer: number | undefined;
    let inflight = false;
    let again = false;
    setState((s) => (s.url === url ? s : { ...s, error: undefined, loading: true, url }));
    const load = async () => {
      if (inflight) { again = true; return; }
      inflight = true;
      try {
        const data = await get<T>(url);
        if (alive) setState({ data, loading: false, url });
      } catch (error) {
        if (alive) setState((s) => ({ ...s, error: error as ApiError, loading: false }));
      } finally {
        inflight = false;
        if (again && alive) { again = false; void load(); }
      }
    };
    void load();
    const off = onEvent((e) => {
      if (e.type !== '__reconnected' && !affectsRef.current(e)) return;
      if (timer) return;
      timer = window.setTimeout(() => { timer = undefined; void load(); }, throttleMs);
    });
    return () => { alive = false; off(); if (timer) clearTimeout(timer); };
  }, [url, throttleMs]);
  return state;
}
