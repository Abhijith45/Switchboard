import express, { type NextFunction, type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { closeDb, ensureIndexes, getDb, pingDb } from './db.js';
import { closeRedis, pingRedis } from './redis.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { graderRouter } from './routes/grader.js';
import { webhooksRouter } from './routes/webhooks.js';
import { startOutboxWorker, stopOutboxWorker } from './workers/pigeonSender.js';
import { attachWebSocketServer, closeWebSocketServer } from './ws/gateway.js';

const app = express();
let ready = false;
let shuttingDown = false;

app.get('/healthz', async (_req, res) => {
  if (!ready || shuttingDown) {
    res.status(503).json({ ok: false });
    return;
  }
  try {
    await Promise.all([pingDb(), pingRedis()]);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[healthz] check failed:', err);
    res.status(503).json({ ok: false });
  }
});

// Mount raw-body webhooks before any JSON middleware, and keep JSON parsing
// route-local on /__grader and /api routers.
app.use('/webhooks', webhooksRouter);
app.use('/auth', authRouter);
app.use('/api', apiRouter);
app.use('/__grader', graderRouter);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[http] unhandled error:', err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'internal_error' });
});

const server = createServer(app);
// Keep idle upstream sockets open longer than load-balancer keep-alive pools to prevent 502 ECONNRESET races.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  console.log(`[server] received ${signal}, shutting down`);

  const forceExit = setTimeout(() => {
    console.error('[server] forced exit after shutdown timeout');
    process.exit(1);
  }, 5000);
  forceExit.unref();

  try {
    await stopOutboxWorker();
    await closeWebSocketServer();
    server.closeIdleConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await Promise.all([closeDb(), closeRedis()]);
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.error('[server] shutdown error:', err);
    process.exit(1);
  }
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

async function bootstrap(): Promise<void> {
  const db = await getDb();
  await ensureIndexes(db);
  await pingRedis();
  await attachWebSocketServer(server);
  ready = true;
  startOutboxWorker();

  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port} (instance=${config.instanceId})`);
  });
}

bootstrap().catch((err) => {
  console.error('[server] failed to bootstrap:', err);
  process.exit(1);
});
