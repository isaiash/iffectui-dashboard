import { spawn } from 'node:child_process';

/** Variables that would make a CLI bill an API account instead of the signed-in subscription. */
export const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'];

/** The server's environment minus any API key, so child CLIs use their own subscription login. */
export function subscriptionEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !API_KEY_VARS.includes(k)) env[k] = v;
  return { ...env, ...extra };
}

/** Runs a command and returns its output; never throws. */
export function exec(cmd: string, args: string[], opts: { timeoutMs?: number; env?: Record<string, string>; cwd?: string } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; error?: string }>((resolve) => {
    let stdout = '', stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? subscriptionEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err: any) { resolve({ code: null, stdout, stderr, error: err.message }); return; }
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs ?? 15_000);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: null, stdout, stderr, error: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/**
 * Spawns a CLI, writes `input` to its stdin and yields each stdout line parsed
 * as JSON. Kills the process when `signal` aborts; throws on a non-zero exit.
 */
export async function* jsonLines(cmd: string, args: string[], opts: { input: string; cwd?: string; env?: Record<string, string>; signal: AbortSignal }): AsyncGenerator<any> {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? subscriptionEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  const kill = () => child.kill('SIGTERM');
  opts.signal.addEventListener('abort', kill, { once: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  const exited = new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  child.stdin.on('error', () => {});
  child.stdin.end(opts.input);
  let buf = '';
  try {
    for await (const chunk of child.stdout) {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { yield JSON.parse(line); } catch { /* not JSON: ignore */ }
      }
    }
    const code = await exited;
    if (opts.signal.aborted) return;
    if (code !== 0) throw new Error(stderr.trim().split('\n').slice(-3).join(' ') || `${cmd} exited with code ${code}`);
  } finally {
    opts.signal.removeEventListener('abort', kill);
    if (child.exitCode === null) child.kill('SIGTERM');
  }
}
