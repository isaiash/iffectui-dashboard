/**
 * Long-term memory backends. Before an agent starts, the dashboard recalls
 * what is relevant to the request and hands it to the agent; when a run
 * finishes, its result is retained. One backend is active per session.
 *
 * - Hindsight: its REST API, local (Docker on :8888) or Hindsight Cloud.
 * - PostgreSQL: one table with a full-text index, on a local server.
 * - Obsidian: Markdown notes in a folder of a local vault.
 */
import { existsSync } from 'node:fs';
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ConnectionConfig, ConnectionId } from '../domain/connections';
import type { Check, ConnectionStatus } from './types';

export type MemoryNote = { title: string; text: string; sessionId: string; runId: string; tags: string[] };
export type MemoryHit = { text: string; source?: string };

export interface MemoryBackend {
  id: ConnectionId;
  check(config: ConnectionConfig): Promise<ConnectionStatus>;
  recall(config: ConnectionConfig, query: string, limit?: number): Promise<MemoryHit[]>;
  /** Stores a note and returns a reference to it. */
  retain(config: ConnectionConfig, note: MemoryNote): Promise<string>;
}

const TIMEOUT = 10_000;
const words = (text: string) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])].slice(0, 16);
export const expandHome = (p: string) => resolve(p.replace(/^~(?=$|\/|\\)/, homedir()));

/* ------------------------------------------------------------------ Hindsight */

export class HindsightMemory implements MemoryBackend {
  id = 'hindsight' as const;

  private base(c: ConnectionConfig) { return c.url.replace(/\/+$/, ''); }
  private headers(c: ConnectionConfig): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    const key = c.mode === 'cloud' && c.apiKeyEnv ? process.env[c.apiKeyEnv] : undefined;
    if (key) h.Authorization = `Bearer ${key}`;
    return h;
  }
  private async call(c: ConnectionConfig, path: string, body?: unknown) {
    const res = await fetch(this.base(c) + path, { method: body ? 'POST' : 'GET', headers: this.headers(c), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(TIMEOUT) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Hindsight answered ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }

  async check(c: ConnectionConfig): Promise<ConnectionStatus> {
    const checks: Check[] = [{ label: 'Where', ok: true, value: c.mode === 'cloud' ? 'Hindsight Cloud' : 'Local server' }];
    if (c.mode === 'cloud') {
      const has = Boolean(c.apiKeyEnv && process.env[c.apiKeyEnv]);
      checks.push({ label: 'API key', ok: has, value: has ? `$${c.apiKeyEnv} set` : `$${c.apiKeyEnv || '…'} not set` });
      if (!has) return { ok: false, detail: `Set ${c.apiKeyEnv || 'the API key variable'} in the server's environment, then check again.`, checks };
    }
    try {
      await this.call(c, '/health');
      checks.push({ label: 'Server', ok: true, value: this.base(c) });
      checks.push({ label: 'Memory bank', ok: true, value: c.bank });
      return { ok: true, detail: `Connected to ${this.base(c)}. Memories go to bank "${c.bank}".`, checks };
    } catch (err: any) {
      checks.push({ label: 'Server', ok: false, value: 'unreachable' });
      return { ok: false, detail: c.mode === 'cloud' ? `Cannot reach Hindsight Cloud: ${err.message}` : `Cannot reach ${this.base(c)}. Start Hindsight (for example with Docker on port 8888). ${err.message}`, checks };
    }
  }

  async recall(c: ConnectionConfig, query: string, limit = 5) {
    const data = await this.call(c, `/v1/default/banks/${encodeURIComponent(c.bank)}/memories/recall`, { query, budget: 'low', max_tokens: 2000 });
    return ((data.results ?? []) as any[]).slice(0, limit).map((r) => ({ text: String(r.text ?? ''), source: r.type })).filter((r) => r.text);
  }

  async retain(c: ConnectionConfig, n: MemoryNote) {
    const document_id = `${n.sessionId}-${n.runId}`;
    await this.call(c, `/v1/default/banks/${encodeURIComponent(c.bank)}/memories`, {
      items: [{ content: `${n.title}\n\n${n.text}`, context: 'Result of an agents-dashboard crew run', document_id, tags: n.tags }],
      async: true,
    });
    return `${c.bank}/${document_id}`;
  }
}

/* ------------------------------------------------------------------ PostgreSQL */

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

export class PostgresMemory implements MemoryBackend {
  id = 'postgres' as const;

  private async client(c: ConnectionConfig) {
    if (!IDENT.test(c.table)) throw new Error(`"${c.table}" is not a valid table name`);
    const { default: pg } = await import('pg');
    const client = new pg.Client({
      host: c.host, port: Number(c.port), database: c.database, user: c.user,
      password: c.passwordEnv ? process.env[c.passwordEnv] : undefined, connectionTimeoutMillis: TIMEOUT, statement_timeout: TIMEOUT,
    });
    await client.connect();
    return client;
  }

  private async withTable<T>(c: ConnectionConfig, fn: (q: (sql: string, params?: unknown[]) => Promise<any>) => Promise<T>) {
    const client = await this.client(c);
    try {
      await client.query(`create table if not exists ${c.table} (
        id bigserial primary key, session_id text not null, run_id text not null, title text not null, content text not null,
        tags text[] not null default '{}', created_at timestamptz not null default now(),
        search tsvector generated always as (to_tsvector('simple', title || ' ' || content)) stored)`);
      await client.query(`create index if not exists ${c.table}_search on ${c.table} using gin (search)`);
      return await fn((sql, params) => client.query(sql, params));
    } finally { await client.end().catch(() => {}); }
  }

  async check(c: ConnectionConfig): Promise<ConnectionStatus> {
    const target = `${c.user}@${c.host}:${c.port}/${c.database}`;
    try {
      const count = await this.withTable(c, async (q) => Number((await q(`select count(*)::int as n from ${c.table}`)).rows[0].n));
      return { ok: true, detail: `Connected to ${target}. ${count} memories in ${c.table}.`, checks: [{ label: 'Server', ok: true, value: target }, { label: 'Table', ok: true, value: `${c.table} (${count})` }] };
    } catch (err: any) {
      return { ok: false, detail: `Cannot use ${target}: ${err.message}. Start PostgreSQL and create the database (createdb ${c.database}).`, checks: [{ label: 'Server', ok: false, value: target }] };
    }
  }

  async recall(c: ConnectionConfig, query: string, limit = 5) {
    const terms = words(query);
    if (!terms.length) return [];
    return this.withTable(c, async (q) => {
      const r = await q(`select title, content from ${c.table}, websearch_to_tsquery('simple', $1) query
        where search @@ query order by ts_rank(search, query) desc, created_at desc limit $2`, [terms.join(' or '), limit]);
      return r.rows.map((row: any) => ({ text: `${row.title}\n${String(row.content).slice(0, 1500)}`, source: 'postgres' }));
    });
  }

  async retain(c: ConnectionConfig, n: MemoryNote) {
    return this.withTable(c, async (q) => {
      const r = await q(`insert into ${c.table} (session_id, run_id, title, content, tags) values ($1, $2, $3, $4, $5) returning id`, [n.sessionId, n.runId, n.title, n.text, n.tags]);
      return `${c.table}#${r.rows[0].id}`;
    });
  }
}

/* ------------------------------------------------------------------ Obsidian */

export class ObsidianMemory implements MemoryBackend {
  id = 'obsidian' as const;

  private dir(c: ConnectionConfig) {
    const folder = c.folder.replace(/^[/\\]+|\.\.+/g, '');
    return join(expandHome(c.vaultPath), folder);
  }

  async check(c: ConnectionConfig): Promise<ConnectionStatus> {
    if (!c.vaultPath) return { ok: false, detail: 'Choose the vault folder.', checks: [] };
    const vault = expandHome(c.vaultPath);
    const checks: Check[] = [];
    const exists = existsSync(vault) && (await stat(vault)).isDirectory();
    checks.push({ label: 'Vault folder', ok: exists, value: vault });
    if (!exists) return { ok: false, detail: `${vault} does not exist.`, checks };
    const isVault = existsSync(join(vault, '.obsidian'));
    checks.push({ label: 'Obsidian vault', ok: isVault, value: isVault ? 'yes' : 'no .obsidian folder' });
    try {
      await access(vault, constants.W_OK);
      checks.push({ label: 'Writable', ok: true, value: 'yes' });
    } catch {
      checks.push({ label: 'Writable', ok: false, value: 'no' });
      return { ok: false, detail: `The dashboard cannot write to ${vault}.`, checks };
    }
    return { ok: true, detail: `Notes go to ${this.dir(c)}.${isVault ? '' : ' The folder is not an Obsidian vault yet; open it in Obsidian to make it one.'}`, checks };
  }

  async recall(c: ConnectionConfig, query: string, limit = 5) {
    const dir = this.dir(c);
    if (!existsSync(dir)) return [];
    const terms = words(query);
    const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort().reverse().slice(0, 300);
    const scored = await Promise.all(files.map(async (f) => {
      const text = await readFile(join(dir, f), 'utf8');
      const lower = text.toLowerCase();
      return { f, text, score: terms.reduce((n, t) => n + (lower.includes(t) ? 1 : 0), 0) };
    }));
    return scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
      .map((s) => ({ text: s.text.replace(/^---[\s\S]*?---\n/, '').slice(0, 1500), source: s.f }));
  }

  async retain(c: ConnectionConfig, n: MemoryNote) {
    const dir = this.dir(c);
    await mkdir(dir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    const name = `${date} ${n.title.replace(/[\\/:*?"<>|#^[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || n.runId} (${n.runId}).md`;
    const front = ['---', `session: ${n.sessionId}`, `run: ${n.runId}`, `created: ${new Date().toISOString()}`, `tags: [${['agents-dashboard', ...n.tags].map((t) => JSON.stringify(t)).join(', ')}]`, '---', ''].join('\n');
    await writeFile(join(dir, name), `${front}# ${n.title}\n\n${n.text}\n`, 'utf8');
    return join(c.folder, name);
  }
}

export function defaultMemoryBackends(): Record<string, MemoryBackend> {
  return { hindsight: new HindsightMemory(), postgres: new PostgresMemory(), obsidian: new ObsidianMemory() };
}
