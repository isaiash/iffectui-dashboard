/**
 * Connections: the technologies the dashboard can use (model providers,
 * long-term memory, GitHub, a shared skills repository, Cloudflare Pages).
 *
 * Every connection has a global default (enabled + config) kept in the
 * Settings aggregate, and each session may override or disable it. This file
 * holds the catalog and the pure rules that merge the two; no I/O.
 *
 * Secrets are never stored: config only names the environment variable that
 * holds one (for example HINDSIGHT_API_KEY), so they never reach the event log.
 */
import { DomainError, type StoredEvent } from '../cqrs/core';
import type { DomainEvent } from './types';

export type ConnectionId = 'claude' | 'codex' | 'hindsight' | 'postgres' | 'obsidian' | 'github' | 'skills' | 'cloudflare';
export type ConnectionKind = 'provider' | 'memory' | 'github' | 'skills' | 'deploy';
export type ConnectionConfig = Record<string, string>;

export type FieldSpec = {
  key: string;
  label: string;
  /** `model` lists the provider's models; `env` is the name of an environment variable (for secrets). */
  type: 'text' | 'select' | 'path' | 'number' | 'env' | 'model' | 'repo';
  options?: { value: string; label: string }[];
  placeholder?: string;
  help?: string;
  /** Only shown (and only validated) when another field has this value. */
  showIf?: { key: string; equals: string };
  required?: boolean;
};

export type ConnectionSpec = {
  id: ConnectionId;
  kind: ConnectionKind;
  label: string;
  description: string;
  defaultEnabled: boolean;
  defaults: ConnectionConfig;
  fields: FieldSpec[];
};

const ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;
/** Cloudflare Pages project names: lowercase letters, digits and dashes. */
export const PAGES_PROJECT = /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/;

export const CONNECTIONS: ConnectionSpec[] = [
  {
    id: 'claude', kind: 'provider', label: 'Claude', defaultEnabled: true,
    description: 'Claude through your signed-in Claude Code CLI, on your Claude Pro or Max subscription.',
    defaults: { defaultModel: 'opus' },
    fields: [{ key: 'defaultModel', label: 'Default model', type: 'model', required: true }],
  },
  {
    id: 'codex', kind: 'provider', label: 'Codex', defaultEnabled: true,
    description: 'OpenAI Codex through your ChatGPT sign-in (`codex login`).',
    defaults: { defaultModel: '' },
    fields: [{ key: 'defaultModel', label: 'Default model', type: 'model' }],
  },
  {
    id: 'hindsight', kind: 'memory', label: 'Hindsight', defaultEnabled: false,
    description: 'Agent memory server. Run it locally (Docker, port 8888) or use Hindsight Cloud.',
    defaults: { mode: 'local', url: 'http://localhost:8888', bank: 'agents-dashboard', apiKeyEnv: 'HINDSIGHT_API_KEY' },
    fields: [
      { key: 'mode', label: 'Where', type: 'select', options: [{ value: 'local', label: 'Local' }, { value: 'cloud', label: 'Cloud' }], required: true },
      { key: 'url', label: 'URL', type: 'text', placeholder: 'http://localhost:8888', help: 'Cloud: https://api.hindsight.ai', required: true },
      { key: 'bank', label: 'Memory bank', type: 'text', placeholder: 'agents-dashboard', required: true },
      { key: 'apiKeyEnv', label: 'API key variable', type: 'env', showIf: { key: 'mode', equals: 'cloud' }, help: 'Name of the environment variable that holds the key. The key itself is never stored.' },
    ],
  },
  {
    id: 'postgres', kind: 'memory', label: 'PostgreSQL', defaultEnabled: false,
    description: 'A local PostgreSQL database. Memories go in one table with full-text search.',
    defaults: { host: 'localhost', port: '5432', database: 'agents_memory', user: 'postgres', passwordEnv: 'PGPASSWORD', table: 'agent_memories' },
    fields: [
      { key: 'host', label: 'Host', type: 'text', required: true },
      { key: 'port', label: 'Port', type: 'number', required: true },
      { key: 'database', label: 'Database', type: 'text', required: true },
      { key: 'user', label: 'User', type: 'text', required: true },
      { key: 'passwordEnv', label: 'Password variable', type: 'env', help: 'Environment variable with the password. Leave empty for trust or peer auth.' },
      { key: 'table', label: 'Table', type: 'text', required: true },
    ],
  },
  {
    id: 'obsidian', kind: 'memory', label: 'Obsidian', defaultEnabled: false,
    description: 'A local Obsidian vault. Each finished run is saved as a Markdown note.',
    defaults: { vaultPath: '', folder: 'Agents' },
    fields: [
      { key: 'vaultPath', label: 'Vault folder', type: 'path', placeholder: '~/Documents/Vault', required: true },
      { key: 'folder', label: 'Notes folder', type: 'text', placeholder: 'Agents', required: true },
    ],
  },
  {
    id: 'github', kind: 'github', label: 'GitHub', defaultEnabled: true,
    description: 'Clones repositories, pushes branches and opens pull requests with the `gh` CLI on this computer.',
    defaults: { account: '', defaultBase: 'main' },
    fields: [
      { key: 'account', label: 'Account', type: 'text', placeholder: 'your-login', help: 'The GitHub login `gh` should be signed in as. Leave empty to accept any.' },
      { key: 'defaultBase', label: 'Default base branch', type: 'text', placeholder: 'main', required: true },
    ],
  },
  {
    id: 'skills', kind: 'skills', label: 'Skills repository', defaultEnabled: false,
    description: 'Optional repository of shared skills. It is cloned locally, kept up to date, and given to every agent.',
    defaults: { repo: '', branch: 'main', path: '' },
    fields: [
      { key: 'repo', label: 'Repository', type: 'repo', placeholder: 'owner/skills', required: true },
      { key: 'branch', label: 'Branch', type: 'text', placeholder: 'main', required: true },
      { key: 'path', label: 'Folder in the repository', type: 'text', placeholder: 'skills (optional)' },
    ],
  },
  {
    id: 'cloudflare', kind: 'deploy', label: 'Cloudflare Pages', defaultEnabled: false,
    description: 'Publishes a website to Cloudflare Pages with the `wrangler` CLI: a finished run\'s working copy, or any folder on this computer.',
    defaults: { project: '', outputDir: '.', productionBranch: 'main', autoDeploy: 'on', accountId: '', apiTokenEnv: '' },
    fields: [
      { key: 'project', label: 'Pages project', type: 'text', placeholder: 'my-site', help: 'Created on the first deploy if it does not exist. Lowercase letters, digits and dashes.', required: true },
      { key: 'outputDir', label: 'Folder to publish', type: 'text', placeholder: '.', help: 'Inside the run\'s working copy, for example dist or public. Use . for the whole copy.', required: true },
      { key: 'productionBranch', label: 'Production branch', type: 'text', placeholder: 'main', help: 'Deploys to this branch go to the main URL; others get a preview URL.', required: true },
      { key: 'autoDeploy', label: 'Deploy finished runs', type: 'select', options: [{ value: 'on', label: 'Automatically (preview URL per run)' }, { value: 'off', label: 'Only when I click Deploy' }], required: true },
      { key: 'accountId', label: 'Account ID', type: 'text', placeholder: 'only if you have several accounts' },
      { key: 'apiTokenEnv', label: 'API token variable', type: 'env', placeholder: 'CLOUDFLARE_API_TOKEN', help: 'Leave empty to use your `wrangler login` sign-in. Otherwise the name of the variable that holds a token; the token is never stored.' },
    ],
  },
];

export const CONNECTION_IDS = CONNECTIONS.map((c) => c.id);
export const MEMORY_IDS = CONNECTIONS.filter((c) => c.kind === 'memory').map((c) => c.id);
export const specOf = (id: string) => {
  const s = CONNECTIONS.find((c) => c.id === id);
  if (!s) throw new DomainError(`Unknown connection ${id}`, 'invalid_payload');
  return s;
};

export type ConnectionSetting = { enabled: boolean; config: ConnectionConfig };
export type GlobalSettings = Record<ConnectionId, ConnectionSetting>;
/** A session's override of one connection. `enabled` undefined means "same as the default". */
export type SessionOverride = { enabled?: boolean; config?: ConnectionConfig };
export type EffectiveConnection = ConnectionSetting & { source: 'default' | 'session' };
export type EffectiveConnections = Record<ConnectionId, EffectiveConnection>;

export function defaultSettings(): GlobalSettings {
  return Object.fromEntries(CONNECTIONS.map((c) => [c.id, { enabled: c.defaultEnabled, config: { ...c.defaults } }])) as GlobalSettings;
}

/**
 * Checks a config (partial or whole) against the connection's fields and
 * returns only known keys. Fields hidden by `showIf` are not required.
 */
export function validateConfig(id: ConnectionId, config: ConnectionConfig, opts: { partial?: boolean; merged?: ConnectionConfig } = {}) {
  const spec = specOf(id);
  const out: ConnectionConfig = {};
  for (const [k, raw] of Object.entries(config)) {
    const field = spec.fields.find((f) => f.key === k);
    if (!field) throw new DomainError(`${spec.label} has no setting "${k}"`, 'invalid_payload');
    const v = String(raw ?? '').trim();
    if (v.length > 500) throw new DomainError(`${field.label} is too long`, 'invalid_payload');
    if (v && field.type === 'env' && !ENV.test(v)) throw new DomainError(`${field.label} must be an environment variable name, like HINDSIGHT_API_KEY. Do not paste the secret itself.`, 'invalid_payload');
    if (v && field.type === 'number' && !/^\d{1,6}$/.test(v)) throw new DomainError(`${field.label} must be a number`, 'invalid_payload');
    if (v && field.type === 'repo' && !REPO.test(v)) throw new DomainError(`${field.label} must look like owner/name`, 'invalid_payload');
    if (v && field.type === 'select' && !field.options!.some((o) => o.value === v)) throw new DomainError(`${field.label} must be one of ${field.options!.map((o) => o.value).join(', ')}`, 'invalid_payload');
    if (v && k === 'project' && id === 'cloudflare' && !PAGES_PROJECT.test(v)) throw new DomainError(`${field.label} may only use lowercase letters, digits and dashes`, 'invalid_payload');
    if (v && k === 'outputDir' && (v.startsWith('/') || v.split(/[\\/]/).includes('..'))) throw new DomainError(`${field.label} must be a folder inside the working copy`, 'invalid_payload');
    if (v && (k === 'branch' || k === 'defaultBase' || k === 'productionBranch') && !BRANCH.test(v)) throw new DomainError(`${field.label} is not a valid branch name`, 'invalid_payload');
    if (v && k === 'table' && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(v)) throw new DomainError(`${field.label} must be a plain table name`, 'invalid_payload');
    if (v && k === 'url' && !/^https?:\/\/[^\s]+$/.test(v)) throw new DomainError(`${field.label} must start with http:// or https://`, 'invalid_payload');
    out[k] = v;
  }
  if (!opts.partial) {
    const full = { ...(opts.merged ?? {}), ...out };
    for (const f of spec.fields) {
      if (!f.required) continue;
      if (f.showIf && full[f.showIf.key] !== f.showIf.equals) continue;
      if (!full[f.key]) throw new DomainError(`${spec.label}: ${f.label} is required`, 'invalid_payload');
    }
  }
  return out;
}

/** Fields that must be filled before a connection can be switched on. */
export function missingFields(id: ConnectionId, config: ConnectionConfig) {
  return specOf(id).fields.filter((f) => f.required && !(f.showIf && config[f.showIf.key] !== f.showIf.equals) && !config[f.key]).map((f) => f.label);
}

/**
 * Merges the global defaults with a session's overrides. Long-term memory is
 * one choice: when a session switches a memory backend on, the other ones are
 * off for that session unless it switched them on too.
 */
export function effectiveConnections(global: GlobalSettings, overrides: Partial<Record<ConnectionId, SessionOverride>> = {}): EffectiveConnections {
  const out = {} as EffectiveConnections;
  const sessionPicksMemory = MEMORY_IDS.some((id) => overrides[id]?.enabled === true);
  for (const spec of CONNECTIONS) {
    const g = global[spec.id] ?? { enabled: spec.defaultEnabled, config: { ...spec.defaults } };
    const o = overrides[spec.id];
    let enabled = o?.enabled ?? g.enabled;
    if (spec.kind === 'memory' && sessionPicksMemory && o?.enabled === undefined) enabled = false;
    const config = { ...g.config, ...Object.fromEntries(Object.entries(o?.config ?? {}).filter(([, v]) => v !== '')) };
    out[spec.id] = { enabled, config, source: o && (o.enabled !== undefined || Object.keys(o.config ?? {}).length) ? 'session' : 'default' };
  }
  return out;
}

export const activeMemory = (c: EffectiveConnections) => MEMORY_IDS.find((id) => c[id].enabled);

/* ------------------------------------------------------------------ the Settings aggregate (stream "settings") */

export const SETTINGS_STREAM = 'settings';

export function evolveSettings(s: GlobalSettings, e: DomainEvent): GlobalSettings {
  switch (e.type) {
    case 'ConnectionEnabled': return { ...s, [e.payload.connectionId]: { ...s[e.payload.connectionId], enabled: true } };
    case 'ConnectionDisabled': return { ...s, [e.payload.connectionId]: { ...s[e.payload.connectionId], enabled: false } };
    case 'ConnectionConfigured': return { ...s, [e.payload.connectionId]: { ...s[e.payload.connectionId], config: { ...e.payload.config } } };
    default: return s;
  }
}

export function rehydrateSettings(events: readonly StoredEvent[]) {
  return events.reduce((s, e) => evolveSettings(s, e as unknown as DomainEvent), defaultSettings());
}
