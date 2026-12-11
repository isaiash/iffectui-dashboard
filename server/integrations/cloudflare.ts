/**
 * Cloudflare Pages through the `wrangler` CLI on this computer.
 *
 * Sign-in is wrangler's own: `wrangler login` (OAuth in the browser), or an
 * API token in an environment variable whose *name* is set in Connections.
 * The dashboard never stores a token.
 *
 * The CLI is `CLOUDFLARE_CLI_PATH`, else `wrangler` on the PATH, else
 * `npx --yes wrangler@4` (downloaded on first use).
 */
import { existsSync, statSync } from 'node:fs';
import type { ConnectionConfig } from '../domain/connections';
import { exec, subscriptionEnv } from '../providers/cli';
import type { Check, ConnectionStatus } from './types';

const PAGES_URL = /https:\/\/[A-Za-z0-9.-]+\.pages\.dev\S*/g;

export class CloudflareService {
  private resolved?: { cmd: string; pre: string[] };

  /** Finds the CLI once: an explicit path, a global wrangler, or npx. */
  private async cli() {
    if (this.resolved) return this.resolved;
    const explicit = process.env.CLOUDFLARE_CLI_PATH;
    if (explicit) return (this.resolved = { cmd: explicit, pre: [] });
    const global = await exec('wrangler', ['--version'], { timeoutMs: 15_000 });
    this.resolved = global.code === 0 ? { cmd: 'wrangler', pre: [] } : { cmd: 'npx', pre: ['--yes', 'wrangler@4'] };
    return this.resolved;
  }

  /** Environment for wrangler: the account and token from the config, never logged. */
  private env(config: ConnectionConfig) {
    const extra: Record<string, string> = { WRANGLER_SEND_METRICS: 'false', CI: '1' };
    if (config.accountId) extra.CLOUDFLARE_ACCOUNT_ID = config.accountId;
    const token = config.apiTokenEnv ? process.env[config.apiTokenEnv] : undefined;
    if (token) extra.CLOUDFLARE_API_TOKEN = token;
    return subscriptionEnv(extra);
  }

  private async run(args: string[], config: ConnectionConfig, opts: { cwd?: string; timeoutMs?: number } = {}) {
    const { cmd, pre } = await this.cli();
    return exec(cmd, [...pre, ...args], { env: this.env(config), cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? 60_000 });
  }

  async status(config: ConnectionConfig): Promise<ConnectionStatus> {
    const checks: Check[] = [];
    const version = await this.run(['--version'], config, { timeoutMs: 120_000 });
    if (version.code !== 0) {
      checks.push({ label: 'wrangler', ok: false, value: 'not found' });
      return { ok: false, detail: 'The wrangler CLI could not be started. Install it with `npm i -g wrangler`, or check that npx works.', checks };
    }
    checks.push({ label: 'wrangler', ok: true, value: version.stdout.trim().split('\n').pop()!.replace(/[^\d.]/g, '') || 'installed' });
    if (config.apiTokenEnv && !process.env[config.apiTokenEnv]) {
      checks.push({ label: 'API token', ok: false, value: `$${config.apiTokenEnv} is not set` });
      return { ok: false, detail: `Set ${config.apiTokenEnv} in the dashboard's environment, or leave the variable empty to use \`wrangler login\`.`, checks };
    }
    const who = await this.run(['whoami'], config);
    const out = `${who.stdout}\n${who.stderr}`;
    if (who.code !== 0 || /not authenticated|not logged in/i.test(out)) {
      checks.push({ label: 'Signed in', ok: false, value: 'no' });
      return { ok: false, detail: 'Sign in with `npx wrangler login` (opens the browser), or set an API token variable.', checks };
    }
    const email = /email\s+(\S+@\S+?)[.!]?\s/i.exec(out)?.[1];
    checks.push({ label: 'Signed in', ok: true, value: email ?? (config.apiTokenEnv ? 'API token' : 'yes') });
    checks.push({ label: 'Project', ok: Boolean(config.project), value: config.project || 'not set' });
    return { ok: Boolean(config.project), detail: config.project ? `Deploys go to the Pages project ${config.project}.` : 'Choose a Pages project name.', checks };
  }

  /**
   * Publishes `dir` to the project (created first if it does not exist) and
   * returns the deployment URL.
   */
  async deploy(opts: { dir: string; project: string; branch: string; config: ConnectionConfig }): Promise<{ url: string }> {
    if (!existsSync(opts.dir) || !statSync(opts.dir).isDirectory()) throw new Error(`${opts.dir} is not a folder on this computer.`);
    const create = await this.run(['pages', 'project', 'create', opts.project, '--production-branch', opts.config.productionBranch || 'main'], opts.config, { timeoutMs: 120_000 });
    const createOut = `${create.stdout}\n${create.stderr}`;
    if (create.code !== 0 && !/already exists|8000002/i.test(createOut)) throw new Error(lastLines(createOut) || 'Could not create the Pages project.');
    const r = await this.run(['pages', 'deploy', opts.dir, '--project-name', opts.project, '--branch', opts.branch, '--commit-dirty=true'], opts.config, { timeoutMs: 600_000 });
    const out = `${r.stdout}\n${r.stderr}`;
    if (r.code !== 0) throw new Error(lastLines(out) || r.error || 'wrangler pages deploy failed.');
    const urls = out.match(PAGES_URL) ?? [];
    const url = urls.at(-1)?.replace(/[).,]+$/, '');
    if (!url) throw new Error('The deploy finished, but wrangler printed no URL.');
    return { url };
  }
}

function lastLines(s: string, n = 4) {
  return s.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(-n).join(' ');
}
