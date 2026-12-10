import { resolve } from 'node:path';
import { createApp } from './app/app';
import { JsonlPersistence } from './cqrs/jsonl-persistence';
import { createServer } from './http';

const port = Number(process.env.PORT ?? 4174);
const host = process.env.HOST ?? '127.0.0.1';
const dataFile = resolve(process.env.EVENTS_FILE ?? '.data/events.jsonl');

const app = await createApp({ persistence: new JsonlPersistence(dataFile), watchProviders: true });
await app.providers.refresh();
const server = await createServer(app, { staticDir: process.env.STATIC_DIR });
await server.listen({ port, host });
console.log(`iffectui-dashboard API on http://${host}:${port} · ${app.store.position} events replayed from ${dataFile}`);
for (const p of app.providers.list()) console.log(`  ${p.label.padEnd(6)} ${p.status().detail}`);

const shutdown = async () => { await server.close(); await app.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
