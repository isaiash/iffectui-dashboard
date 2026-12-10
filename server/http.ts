import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ZodError } from 'zod';
import { ConcurrencyError, DomainError } from './cqrs/core';
import { PUBLIC_COMMANDS } from './app/commands';
import type { DashboardApp } from './app/app';

const STATUS: Record<string, number> = { not_found: 404, unknown_command: 404, unknown_query: 404, conflict: 409, busy: 409, invalid_state: 409, archived: 409 };

export async function createServer(app: DashboardApp, opts: { staticDir?: string; logger?: boolean } = {}) {
  const server = Fastify({ logger: opts.logger ?? false });

  server.setErrorHandler((err, _req, reply) => {
    if (err instanceof DomainError) return reply.status(STATUS[err.code] ?? 400).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) return reply.status(400).send({ error: err.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; '), code: 'invalid_payload' });
    if (err instanceof ConcurrencyError) return reply.status(409).send({ error: err.message, code: 'conflict' });
    const status = (err as any).statusCode ?? 500;
    if (status >= 500) console.error(err);
    return reply.status(status).send({ error: (err as Error).message, code: 'error' });
  });

  /* ---- command side: POST /api/commands/:type → events appended */
  server.post<{ Params: { type: string }; Body: Record<string, unknown> }>('/api/commands/:type', async (req, reply) => {
    const { type } = req.params;
    if (!PUBLIC_COMMANDS.has(type)) throw new DomainError(`Unknown command ${type}`, 'unknown_command');
    const payload = req.body ?? {};
    const lane = typeof payload.sessionId === 'string' ? payload.sessionId : 'global';
    const result = await app.commands.dispatch({ type, payload }, lane);
    return reply.status(202).send({
      commandId: result.commandId,
      position: app.store.position,
      events: result.events.map((e) => ({ seq: e.seq, type: e.type, streamId: e.streamId, version: e.version })),
    });
  });

  /* ---- query side: GET only, served from read models */
  server.get<{ Querystring: { archived?: string } }>('/api/sessions', async (req) => app.queries.ask('ListSessions', { includeArchived: req.query.archived !== '0' }));
  server.get<{ Params: { id: string } }>('/api/sessions/:id', async (req) => {
    const s = app.queries.ask('GetSession', { sessionId: req.params.id });
    if (!s) throw new DomainError(`Session ${req.params.id} not found`, 'not_found');
    return s;
  });
  server.get<{ Querystring: { sessionId?: string; types?: string; limit?: string; before?: string } }>('/api/events', async (req) =>
    app.queries.ask('ListEvents', {
      sessionId: req.query.sessionId || undefined,
      types: req.query.types ? req.query.types.split(',') : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      before: req.query.before ? Number(req.query.before) : undefined,
    }));
  server.get<{ Querystring: { refresh?: string } }>('/api/providers', async (req) => {
    if (req.query.refresh === '1') await app.providers.refresh();
    return app.queries.ask('ListProviders');
  });
  server.get<{ Querystring: { sessionId?: string; refresh?: string } }>('/api/connections', async (req) => {
    if (req.query.refresh === '1') await app.checkConnections({ sessionId: req.query.sessionId || undefined });
    return app.queries.ask('ListConnections', { sessionId: req.query.sessionId || undefined });
  });
  // Re-runs one connection's health check (a status read, not a state change: nothing is appended).
  server.post<{ Params: { id: string }; Body: { sessionId?: string } }>('/api/connections/:id/check', async (req) => {
    await app.checkConnections({ id: req.params.id as never, sessionId: req.body?.sessionId });
    return app.queries.ask<{ id: string }[]>('ListConnections', { sessionId: req.body?.sessionId }).find((c) => c.id === req.params.id);
  });
  server.get<{ Querystring: { sessionId?: string } }>('/api/pull-requests', async (req) => app.queries.ask('ListPullRequests', { sessionId: req.query.sessionId || undefined }));
  server.get<{ Params: { id: string } }>('/api/pull-requests/:id', async (req) => {
    const pr = app.queries.ask('GetPullRequest', { prId: req.params.id });
    if (!pr) throw new DomainError(`Pull request ${req.params.id} not found`, 'not_found');
    return pr;
  });
  // Asks GitHub for the state of open pull requests; changes come back as events.
  server.post('/api/pull-requests/refresh', async () => ({ checked: await app.refreshPullRequests() }));
  server.get('/api/health', async () => ({ ok: true, position: app.store.position }));

  /* ---- live updates: Server-Sent Events of every appended event */
  server.get('/api/stream', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`event: hello\ndata: ${JSON.stringify({ position: app.store.position })}\n\n`);
    const off = app.store.subscribe((e) => {
      res.write(`id: ${e.seq}\nevent: domain\ndata: ${JSON.stringify({ seq: e.seq, id: e.id, type: e.type, streamId: e.streamId, version: e.version, at: e.at, payload: e.payload, actor: e.meta?.actor })}\n\n`);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => { off(); clearInterval(ping); });
  });

  const staticDir = opts.staticDir && resolve(opts.staticDir);
  if (staticDir && existsSync(staticDir)) {
    await server.register(fastifyStatic, { root: staticDir, wildcard: false });
    server.setNotFoundHandler((req, reply) => (req.url.startsWith('/api/') ? reply.status(404).send({ error: 'Not found' }) : reply.sendFile('index.html')));
  }
  return server;
}
