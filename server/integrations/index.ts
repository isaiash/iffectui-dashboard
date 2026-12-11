/**
 * The non-provider connections (memory, GitHub, skills, Cloudflare Pages) and their health
 * checks. Checks are slow (they start CLIs and open sockets), so the last
 * result is cached and refreshed in the background, like provider sign-ins.
 */
import { CONNECTIONS, missingFields, type ConnectionConfig, type ConnectionId, type GlobalSettings } from '../domain/connections';
import { CloudflareService } from './cloudflare';
import { GitHubService } from './github';
import { defaultMemoryBackends, type MemoryBackend } from './memory';
import { notChecked, type ConnectionStatus } from './types';

export type IntegrationsOptions = { github?: GitHubService; memory?: Record<string, MemoryBackend>; cloudflare?: CloudflareService };

export class Integrations {
  readonly github: GitHubService;
  readonly memory: Record<string, MemoryBackend>;
  readonly cloudflare: CloudflareService;
  private cache = new Map<string, { key: string; status: ConnectionStatus }>();
  private running = new Map<string, Promise<ConnectionStatus>>();

  constructor(opts: IntegrationsOptions = {}) {
    this.github = opts.github ?? new GitHubService();
    this.memory = opts.memory ?? defaultMemoryBackends();
    this.cloudflare = opts.cloudflare ?? new CloudflareService();
  }

  /** Last known status for this config, without blocking. */
  status(id: ConnectionId, config: ConnectionConfig): ConnectionStatus {
    const hit = this.cache.get(id);
    if (hit && hit.key === JSON.stringify(config)) return hit.status;
    if (this.running.has(id)) return { ...notChecked('Checking…'), checking: true };
    return notChecked();
  }

  /** Runs the check for one connection now. */
  check(id: ConnectionId, config: ConnectionConfig): Promise<ConnectionStatus> {
    const key = JSON.stringify(config);
    const running = this.running.get(`${id}:${key}`);
    if (running) return running;
    const job = this.run(id, config)
      .catch((err): ConnectionStatus => ({ ok: false, detail: err?.message ?? String(err), checks: [] }))
      .then((status) => { this.cache.set(id, { key, status }); return status; })
      .finally(() => { this.running.delete(`${id}:${key}`); this.running.delete(id); });
    this.running.set(`${id}:${key}`, job);
    this.running.set(id, job);
    return job;
  }

  private async run(id: ConnectionId, config: ConnectionConfig): Promise<ConnectionStatus> {
    const missing = missingFields(id, config);
    if (missing.length) return { ok: false, detail: `Fill in ${missing.join(', ')}.`, checks: [] };
    if (this.memory[id]) return this.memory[id].check(config);
    if (id === 'github') return this.github.status(config.account || undefined);
    if (id === 'skills') return this.github.checkRepo(config.repo, config.branch);
    if (id === 'cloudflare') return this.cloudflare.status(config);
    return notChecked('Checked with the provider sign-in.');
  }

  /** Re-checks every non-provider connection that is filled in. */
  async refresh(settings: GlobalSettings) {
    await Promise.all(CONNECTIONS.filter((c) => c.kind !== 'provider').map((c) => this.check(c.id, settings[c.id].config)));
  }
}
