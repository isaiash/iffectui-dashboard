/**
 * Process manager for Cloudflare Pages.
 *
 * - PullRequestProposed → when the session has Cloudflare Pages on with
 *   automatic deploys, publish the run's working copy to a preview URL
 *   (only runs that changed files, after their changes are committed).
 * - SiteDeployRequested → run `wrangler pages deploy` and record the URL.
 *
 * Like the other process managers, it only changes state through commands.
 */
import type { CommandBus, EventStore, StoredEvent } from '../cqrs/core';
import type { Integrations } from '../integrations';
import type { SessionRepository, SettingsRepository } from './commands';

const system = { actor: 'system' as const };

export class SiteDeployer {
  constructor(private store: EventStore, private bus: CommandBus, private repo: SessionRepository, private settings: SettingsRepository, private integrations: Integrations) {}

  start() {
    this.recover();
    return this.store.subscribe((e) => this.on(e));
  }

  private send(type: string, payload: { sessionId: string } & Record<string, unknown>) {
    return this.bus.dispatch({ type, payload, meta: system }, payload.sessionId).catch((err) => {
      console.error(`[deploy] ${type} failed:`, err?.message ?? err);
      return undefined;
    });
  }

  private on(e: StoredEvent) {
    const p = e.payload as any;
    if (e.type === 'PullRequestProposed') this.maybeAutoDeploy(p.sessionId, p.runId);
    if (e.type === 'SiteDeployRequested') void this.deploy(p.sessionId, p.deployId);
  }

  private maybeAutoDeploy(sessionId: string, runId: string) {
    const s = this.repo.load(sessionId).state;
    const cf = this.settings.effective(s).cloudflare;
    if (!cf.enabled || cf.config.autoDeploy !== 'on' || !cf.config.project) return;
    void this.send('RequestAutoDeploy', { sessionId, runId });
  }

  private async deploy(sessionId: string, deployId: string) {
    const s = this.repo.load(sessionId).state;
    const d = s.deployments.get(deployId);
    if (!d || d.status !== 'deploying') return;
    const config = this.settings.effective(s).cloudflare.config;
    try {
      const { url } = await this.integrations.cloudflare.deploy({ dir: d.dir, project: d.project, branch: d.branch, config });
      await this.send('RecordSiteDeployed', { sessionId, deployId, url });
    } catch (err: any) {
      await this.send('RecordSiteDeployFailed', { sessionId, deployId, error: err?.message ?? String(err) });
    }
  }

  /** A deploy that was running when the server stopped is reported as failed, so it can be started again. */
  private recover() {
    const ids = new Set(this.store.readAll().filter((e) => e.type === 'SessionCreated').map((e) => e.streamId));
    for (const sessionId of ids) {
      for (const d of this.repo.load(sessionId).state.deployments.values()) {
        if (d.status === 'deploying') void this.send('RecordSiteDeployFailed', { sessionId, deployId: d.id, error: 'Interrupted: the server restarted. Deploy again.' });
      }
    }
  }
}
