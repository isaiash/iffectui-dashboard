/**
 * What an agent gets besides its task: the job's working copy, the shared
 * skills repository and what long-term memory recalls. Also the process
 * manager that saves a finished run's result to long-term memory.
 *
 * Everything follows the session's effective connections (the defaults plus
 * its overrides), so a session can switch memory or skills off for itself.
 */
import type { CommandBus, EventStore, StoredEvent } from '../cqrs/core';
import { activeMemory } from '../domain/connections';
import type { Integrations } from '../integrations';
import type { RunInput } from '../providers/types';
import type { SessionRepository, SettingsRepository } from './commands';

const system = { actor: 'system' as const };

export type RunResourcesResult = Pick<RunInput, 'workspace' | 'skillsDir' | 'memories'> & { notes: string[] };

export class RunResources {
  /** Per run, so every agent of a run sees the same memories and skills checkout. */
  private shared = new Map<string, Promise<{ skillsDir?: string; memories: string[]; notes: string[] }>>();

  constructor(private store: EventStore, private bus: CommandBus, private repo: SessionRepository, private settings: SettingsRepository, private integrations: Integrations) {}

  start() {
    return this.store.subscribe((e: StoredEvent) => {
      if (e.type === 'RunCompleted') void this.retain((e.payload as any).sessionId, (e.payload as any).runId);
      if (e.type === 'RunStopped' || e.type === 'RunCompleted') this.shared.delete(`${(e.payload as any).sessionId}/${(e.payload as any).runId}`);
    });
  }

  async forAgent(sessionId: string, runId: string): Promise<RunResourcesResult> {
    const s = this.repo.load(sessionId).state;
    const run = s.runs.get(runId);
    const w = run?.workspace;
    const cf = this.settings.effective(s).cloudflare;
    const site = cf.enabled && cf.config.project ? { outputDir: cf.config.outputDir || '.', project: cf.config.project, auto: cf.config.autoDeploy === 'on' } : undefined;
    const workspace = w?.status === 'ready' && w.path && w.branch ? { path: w.path, repo: w.repo.fullName, branch: w.branch, baseBranch: w.repo.baseBranch, ...(site ? { site } : {}) } : undefined;
    const key = `${sessionId}/${runId}`;
    if (!this.shared.has(key)) this.shared.set(key, this.load(sessionId, run?.prompt ?? ''));
    const shared = await this.shared.get(key)!;
    return { workspace, skillsDir: shared.skillsDir, memories: shared.memories.length ? shared.memories : undefined, notes: shared.notes };
  }

  private async load(sessionId: string, prompt: string) {
    const eff = this.settings.effective(this.repo.load(sessionId).state);
    const notes: string[] = [];
    let skillsDir: string | undefined;
    let memories: string[] = [];
    if (eff.skills.enabled && eff.skills.config.repo) {
      try {
        const root = await this.integrations.github.ensureSkills(eff.skills.config.repo, eff.skills.config.branch || 'main');
        skillsDir = eff.skills.config.path ? `${root}/${eff.skills.config.path.replace(/^\/+|\.\.+/g, '')}` : root;
        notes.push(`Skills from ${eff.skills.config.repo} (${eff.skills.config.branch}), updated just now.`);
      } catch (err: any) { notes.push(`Skills repository unavailable: ${err?.message ?? err}`); }
    }
    const memory = activeMemory(eff);
    if (memory && this.integrations.memory[memory]) {
      try {
        memories = (await this.integrations.memory[memory].recall(eff[memory].config, prompt, 5)).map((h) => h.text);
        notes.push(memories.length ? `Recalled ${memories.length} memor${memories.length === 1 ? 'y' : 'ies'} from ${label(memory)}.` : `Nothing relevant in ${label(memory)} yet.`);
      } catch (err: any) { notes.push(`${label(memory)} recall failed: ${err?.message ?? err}`); }
    }
    return { skillsDir, memories, notes };
  }

  private async retain(sessionId: string, runId: string) {
    const s = this.repo.load(sessionId).state;
    const run = s.runs.get(runId);
    const eff = this.settings.effective(s);
    const memory = activeMemory(eff);
    if (!run || !memory || !this.integrations.memory[memory] || !run.result) return;
    const title = run.prompt.split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 120) ?? runId;
    const text = [`Request: ${run.prompt}`, run.workspace ? `Repository: ${run.workspace.repo.fullName}` : '', '', run.result].filter((x) => x !== undefined).join('\n');
    try {
      const ref = await this.integrations.memory[memory].retain(eff[memory].config, { title, text, sessionId, runId, tags: [s.name] });
      await this.send('RecordMemory', { sessionId, runId, backend: memory, ref });
    } catch (err: any) {
      await this.send('RecordMemory', { sessionId, runId, backend: memory, error: err?.message ?? String(err) });
    }
  }

  private send(type: string, payload: { sessionId: string } & Record<string, unknown>) {
    return this.bus.dispatch({ type, payload, meta: system }, payload.sessionId).catch((err) => { console.error(`[memory] ${type} failed:`, err?.message ?? err); });
  }
}

const label = (id: string) => ({ hindsight: 'Hindsight', postgres: 'PostgreSQL', obsidian: 'Obsidian' } as Record<string, string>)[id] ?? id;
