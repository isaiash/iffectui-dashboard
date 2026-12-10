/**
 * GitHub through the `git` and `gh` CLIs on this computer, signed in with
 * `gh auth login`. No token is stored by the dashboard: git borrows gh's
 * credentials (`gh auth git-credential`) only for github.com remotes.
 *
 * Local layout under WORKSPACES_DIR (default .data/workspaces):
 *   repos/<owner>__<name>        one clone per repository, fetched before every job
 *   worktrees/<session>-<run>    one working copy per job, on branch agents/<run>
 *   skills/<owner>__<name>       the shared skills repository, kept at its branch head
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ChangedFile, SessionRepo } from '../domain/types';
import { exec, subscriptionEnv } from '../providers/cli';
import type { Check, ConnectionStatus } from './types';

const MAX_DIFF = 200_000;
const gh = () => process.env.GH_CLI_PATH ?? 'gh';
const remoteBase = () => process.env.GIT_REMOTE_BASE ?? 'https://github.com/';
const slug = (repo: string) => repo.replace('/', '__');

export type Workspace = { path: string; branch: string; baseSha: string };
export type SyncResult = { baseSha: string; headSha: string; conflict: boolean };
export type Changes = { commitSha: string; files: ChangedFile[]; diff: string };
export type PrState = { state: 'open' | 'closed' | 'merged'; reviewDecision?: string; checks?: string };

export class GitError extends Error {}

export class GitHubService {
  private locks = new Map<string, Promise<unknown>>();
  private identity?: string[];

  constructor(readonly workspacesDir = resolve(process.env.WORKSPACES_DIR ?? '.data/workspaces')) {}

  remoteUrl(repo: string) { return `${remoteBase()}${repo}.git`; }

  /** Runs jobs on one repository one at a time, so two runs never fight over its clone. */
  private lock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(key, next.catch(() => undefined));
    return next;
  }

  private credentialArgs() {
    return remoteBase().startsWith('https://github.com') ? ['-c', 'credential.helper=', '-c', `credential.helper=!${gh()} auth git-credential`] : [];
  }

  private async git(args: string[], cwd?: string, timeoutMs = 120_000) {
    const r = await exec('git', [...this.credentialArgs(), ...args], { cwd, timeoutMs, env: subscriptionEnv({ GIT_TERMINAL_PROMPT: '0' }) });
    return r;
  }

  private async mustGit(args: string[], cwd?: string, timeoutMs?: number) {
    const r = await this.git(args, cwd, timeoutMs);
    if (r.code !== 0) throw new GitError(lastLines(r.stderr || r.error || r.stdout) || `git ${args[0]} failed`);
    return r.stdout.trim();
  }

  /** Commits need a name and email; fall back to a neutral one when git has none configured. */
  private async author(cwd: string) {
    if (this.identity) return this.identity;
    const email = await this.git(['config', '--get', 'user.email'], cwd);
    this.identity = email.code === 0 && email.stdout.trim() ? [] : ['-c', 'user.name=agents-dashboard', '-c', 'user.email=agents-dashboard@localhost'];
    return this.identity;
  }

  /* ---------------------------------------------------------------- status */

  async status(expectedAccount?: string): Promise<ConnectionStatus> {
    const checks: Check[] = [];
    const git = await exec('git', ['--version']);
    checks.push({ label: 'git', ok: git.code === 0, value: git.code === 0 ? git.stdout.trim().replace(/^git version /, '') : 'not found' });
    const version = await exec(gh(), ['--version']);
    if (version.code !== 0) {
      checks.push({ label: 'gh CLI', ok: false, value: 'not found' });
      return { ok: false, detail: 'The GitHub CLI is not installed. Install it (https://cli.github.com), then run `gh auth login`.', checks };
    }
    checks.push({ label: 'gh CLI', ok: true, value: version.stdout.split('\n')[0].replace(/^gh version /, '').split(' ')[0] });
    const auth = await exec(gh(), ['auth', 'status', '--hostname', 'github.com']);
    const signedIn = auth.code === 0;
    checks.push({ label: 'Signed in', ok: signedIn, value: signedIn ? 'github.com' : 'no' });
    if (!signedIn) return { ok: false, detail: 'gh is not signed in. Run `gh auth login` and choose GitHub.com.', checks };
    const user = await exec(gh(), ['api', 'user', '--jq', '.login']);
    const login = user.stdout.trim();
    const matches = !expectedAccount || login.toLowerCase() === expectedAccount.toLowerCase();
    checks.push({ label: 'Account', ok: Boolean(login) && matches, value: login || 'unknown' });
    if (!matches) return { ok: false, detail: `gh is signed in as ${login}, not ${expectedAccount}. Run \`gh auth switch\` or change the account here.`, checks };
    return { ok: git.code === 0, detail: git.code === 0 ? `Ready to open pull requests as ${login}.` : 'Install git to work on repositories.', checks };
  }

  /** Checks that a repository and branch can be reached, without cloning it. */
  async checkRepo(repo: string, branch: string): Promise<ConnectionStatus> {
    const r = await this.git(['ls-remote', '--heads', this.remoteUrl(repo), branch], undefined, 30_000);
    if (r.code !== 0) return { ok: false, detail: `Cannot reach ${repo}: ${lastLines(r.stderr) || 'git ls-remote failed'}`, checks: [{ label: 'Repository', ok: false, value: repo }] };
    const found = r.stdout.trim().length > 0;
    return {
      ok: found,
      detail: found ? `${repo} is reachable; branch ${branch} found.` : `${repo} has no branch ${branch}.`,
      checks: [{ label: 'Repository', ok: true, value: repo }, { label: 'Branch', ok: found, value: branch }],
    };
  }

  /* ---------------------------------------------------------------- local copies */

  /** Clones the repository once, then fetches it; returns the clone's path. */
  private async freshClone(repo: string, dir = 'repos') {
    const path = join(this.workspacesDir, dir, slug(repo));
    if (existsSync(join(path, '.git'))) await this.mustGit(['fetch', 'origin', '--prune', '--no-tags'], path, 300_000);
    else {
      await mkdir(join(this.workspacesDir, dir), { recursive: true });
      await this.mustGit(['clone', '--no-tags', this.remoteUrl(repo), path], undefined, 600_000);
    }
    return path;
  }

  /**
   * Gives a job its own working copy: fetches the repository and adds a
   * worktree on a new branch that starts at the newest commit of the base branch.
   */
  prepareWorkspace(p: { repo: SessionRepo; sessionId: string; runId: string }): Promise<Workspace> {
    return this.lock(p.repo.fullName, async () => {
      const clone = await this.freshClone(p.repo.fullName);
      const base = `origin/${p.repo.baseBranch}`;
      const baseSha = await this.mustGit(['rev-parse', '--verify', `${base}^{commit}`], clone).catch(() => { throw new GitError(`${p.repo.fullName} has no branch ${p.repo.baseBranch}`); });
      const path = join(this.workspacesDir, 'worktrees', `${p.sessionId}-${p.runId}`);
      const branch = `agents/${p.runId}`;
      if (existsSync(join(path, '.git'))) {
        // Already there (the job was resumed): bring it up to date instead.
        await this.syncLocked(path, p.repo.baseBranch);
      } else {
        await mkdir(join(this.workspacesDir, 'worktrees'), { recursive: true });
        await this.mustGit(['worktree', 'prune'], clone);
        await this.mustGit(['worktree', 'add', '-B', branch, path, base], clone);
      }
      return { path, branch, baseSha };
    });
  }

  /** Fetches the base branch and merges it into the job's branch. On a conflict the merge is undone and reported. */
  syncWorkspace(p: { repo: SessionRepo; path: string }): Promise<SyncResult> {
    return this.lock(p.repo.fullName, () => this.syncLocked(p.path, p.repo.baseBranch));
  }

  private async syncLocked(path: string, baseBranch: string): Promise<SyncResult> {
    await this.mustGit(['fetch', 'origin', '--prune', '--no-tags'], path, 300_000);
    const base = `origin/${baseBranch}`;
    const merge = await this.git([...(await this.author(path)), 'merge', '--no-edit', base], path);
    let conflict = false;
    if (merge.code !== 0) { conflict = true; await this.git(['merge', '--abort'], path); }
    return { baseSha: await this.mustGit(['rev-parse', base], path), headSha: await this.mustGit(['rev-parse', 'HEAD'], path), conflict };
  }

  /** Commits whatever the agents left in the working copy; returns undefined when the branch has nothing new. */
  async collectChanges(p: { path: string; baseBranch: string; message: string }): Promise<Changes | undefined> {
    await this.mustGit(['add', '-A'], p.path);
    const staged = await this.git(['diff', '--cached', '--quiet'], p.path);
    if (staged.code === 1) await this.mustGit([...(await this.author(p.path)), 'commit', '-q', '-m', p.message], p.path);
    const base = `origin/${p.baseBranch}`;
    const ahead = Number(await this.mustGit(['rev-list', '--count', `${base}..HEAD`], p.path));
    if (!ahead) return undefined;
    const numstat = await this.mustGit(['diff', '--numstat', `${base}...HEAD`], p.path);
    const files = numstat.split('\n').filter(Boolean).map((l) => {
      const [a, d, ...rest] = l.split('\t');
      return { path: rest.join('\t'), additions: Number(a) || 0, deletions: Number(d) || 0 };
    });
    const diff = await this.mustGit(['diff', `${base}...HEAD`], p.path, 60_000);
    return { commitSha: await this.mustGit(['rev-parse', 'HEAD'], p.path), files, diff: diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… diff truncated` : diff };
  }

  /** Clones or updates the skills repository and returns its local path. */
  ensureSkills(repo: string, branch: string): Promise<string> {
    return this.lock(`skills:${repo}`, async () => {
      const path = await this.freshClone(repo, 'skills');
      await this.mustGit(['checkout', '-q', '-B', branch, `origin/${branch}`], path);
      await this.mustGit(['reset', '-q', '--hard', `origin/${branch}`], path);
      return path;
    });
  }

  /* ---------------------------------------------------------------- pull requests */

  async openPullRequest(p: { repo: SessionRepo; path: string; branch: string; title: string; body: string }) {
    await this.mustGit(['push', '-q', '-u', 'origin', `HEAD:refs/heads/${p.branch}`], p.path, 300_000);
    const r = await exec(gh(), ['pr', 'create', '--repo', p.repo.fullName, '--base', p.repo.baseBranch, '--head', p.branch, '--title', p.title, '--body', p.body], { cwd: p.path, timeoutMs: 120_000 });
    const url = r.stdout.trim().split('\n').reverse().find((l) => /\/pull\/\d+/.test(l));
    if (r.code !== 0 || !url) throw new GitError(lastLines(r.stderr || r.stdout) || 'gh pr create failed');
    return { url: url.trim(), number: Number(url.match(/\/pull\/(\d+)/)![1]) };
  }

  async mergePullRequest(p: { repo: SessionRepo; number: number; method: 'squash' | 'merge' | 'rebase' }) {
    const r = await exec(gh(), ['pr', 'merge', String(p.number), '--repo', p.repo.fullName, `--${p.method}`], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new GitError(lastLines(r.stderr || r.stdout) || 'gh pr merge failed');
  }

  async pullRequestState(p: { repo: SessionRepo; number: number }): Promise<PrState> {
    const r = await exec(gh(), ['pr', 'view', String(p.number), '--repo', p.repo.fullName, '--json', 'state,reviewDecision,statusCheckRollup'], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new GitError(lastLines(r.stderr) || 'gh pr view failed');
    const info = JSON.parse(r.stdout);
    const checks: any[] = info.statusCheckRollup ?? [];
    const failing = checks.filter((c) => /FAIL|ERROR|CANCEL|TIMED_OUT/i.test(c.conclusion ?? c.state ?? '')).length;
    const pending = checks.filter((c) => !(c.conclusion ?? (c.state && c.state !== 'PENDING' ? c.state : ''))).length;
    return {
      state: String(info.state).toLowerCase() as PrState['state'],
      reviewDecision: info.reviewDecision || undefined,
      checks: checks.length ? (failing ? `${failing} failing` : pending ? `${pending} running` : 'passing') : undefined,
    };
  }
}

function lastLines(text = '') {
  return text.trim().split('\n').filter((l) => l.trim()).slice(-3).join(' ').slice(0, 500);
}
