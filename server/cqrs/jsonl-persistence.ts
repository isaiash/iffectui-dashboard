import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { EventPersistence, StoredEvent } from './core';

/** Append-only JSON Lines file: one event per line, never rewritten. */
export class JsonlPersistence implements EventPersistence {
  constructor(private file: string) {}

  async load(): Promise<StoredEvent[]> {
    try {
      const text = await readFile(this.file, 'utf8');
      return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as StoredEvent);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
  }

  async write(events: StoredEvent[]) {
    await mkdir(dirname(this.file), { recursive: true });
    await appendFile(this.file, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  }
}
