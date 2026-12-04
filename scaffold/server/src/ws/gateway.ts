import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../config.js';
import { getRedis } from '../redis.js';
import { getSessionFromRequest } from '../services/auth.js';
import { wsEventsKey, wsPubChannel, wsSeqKey } from '../services/wsEvents.js';

interface ClientConn {
  ws: WebSocket;
  workspace: string;
  lastSentSeq: number;
  draining: boolean;
  drainAgain: boolean;
  alive: boolean;
}

const clientsByWorkspace = new Map<string, Set<ClientConn>>();
let wss: WebSocketServer | undefined;
let subClient: Redis | undefined;
let safetyTimer: NodeJS.Timeout | undefined;
let heartbeatTimer: NodeJS.Timeout | undefined;

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

async function drainClient(conn: ClientConn): Promise<void> {
  if (conn.draining) {
    conn.drainAgain = true;
    return;
  }
  conn.draining = true;

  try {
    const redis = getRedis();
    const key = wsEventsKey(conn.workspace);
    do {
      conn.drainAgain = false;
      if (conn.ws.readyState !== WebSocket.OPEN) break;

      const minScore = `(${conn.lastSentSeq}`;
      const frames = await redis.zrangebyscore(key, minScore, '+inf');
      for (const frameJson of frames) {
        if (conn.ws.readyState !== WebSocket.OPEN) break;
        let seq: number | undefined;
        try {
          const parsed = JSON.parse(frameJson) as { seq?: unknown };
          if (typeof parsed.seq === 'number') seq = parsed.seq;
        } catch {
          continue;
        }
        if (seq === undefined || seq <= conn.lastSentSeq) continue;
        conn.ws.send(frameJson);
        conn.lastSentSeq = seq;
      }
    } while (conn.drainAgain);
  } catch (err) {
    console.error('[ws] drain error:', err);
  } finally {
    conn.draining = false;
  }
}

function wakeWorkspace(workspace: string): void {
  const conns = clientsByWorkspace.get(workspace);
  if (!conns) return;
  for (const conn of conns) {
    void drainClient(conn);
  }
}

/** Attaches the stateless WebSocket server and Redis Pub/Sub fan-out to the HTTP server. */
export async function attachWebSocketServer(httpServer: HttpServer): Promise<void> {
  wss = new WebSocketServer({ noServer: true });

  subClient = getRedis().duplicate();
  subClient.on('error', (err) => {
    console.error('[ws-redis-sub] error:', err);
  });
  subClient.on('pmessage', (_pattern, channel) => {
    const prefix = 'ws:pub:';
    if (!channel.startsWith(prefix)) return;
    const workspace = channel.slice(prefix.length);
    wakeWorkspace(workspace);
  });
  await subClient.psubscribe(wsPubChannel('*'));

  safetyTimer = setInterval(() => {
    for (const workspace of clientsByWorkspace.keys()) {
      wakeWorkspace(workspace);
    }
  }, 2000);
  safetyTimer.unref();

  heartbeatTimer = setInterval(() => {
    for (const conns of clientsByWorkspace.values()) {
      for (const conn of conns) {
        if (!conn.alive) {
          conn.ws.terminate();
          continue;
        }
        conn.alive = false;
        conn.ws.ping();
      }
    }
  }, 15_000);
  heartbeatTimer.unref();

  httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/ws') {
          rejectUpgrade(socket, 404, 'Not Found');
          return;
        }

        const workspace = url.searchParams.get('workspace') ?? '';
        if (!workspace || !config.allowedWorkspaces.has(workspace)) {
          rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }

        const session = await getSessionFromRequest(req);
        if (!session) {
          rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }

        const isMember = session.user.workspaces.some((w) => w.id === workspace);
        if (!isMember) {
          rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }

        const afterParam = url.searchParams.get('after');
        let initialSeq: number;
        if (afterParam !== null && /^\d+$/.test(afterParam)) {
          initialSeq = Number(afterParam);
        } else {
          const current = await getRedis().get(wsSeqKey(workspace));
          initialSeq = current ? Number(current) : 0;
        }

        wss!.handleUpgrade(req, socket, head, (ws) => {
          const conn: ClientConn = {
            ws,
            workspace,
            lastSentSeq: initialSeq,
            draining: false,
            drainAgain: false,
            alive: true,
          };

          let set = clientsByWorkspace.get(workspace);
          if (!set) {
            set = new Set();
            clientsByWorkspace.set(workspace, set);
          }
          set.add(conn);

          ws.on('pong', () => {
            conn.alive = true;
          });
          ws.on('error', (err) => {
            console.error('[ws] socket error:', err);
          });
          ws.on('close', () => {
            const wsSet = clientsByWorkspace.get(workspace);
            if (wsSet) {
              wsSet.delete(conn);
              if (wsSet.size === 0) clientsByWorkspace.delete(workspace);
            }
          });

          void drainClient(conn);
        });
      } catch (err) {
        console.error('[ws] upgrade error:', err);
        rejectUpgrade(socket, 500, 'Internal Server Error');
      }
    })();
  });
}

/** Cleanly closes all WebSocket connections and the Redis subscriber client. */
export async function closeWebSocketServer(): Promise<void> {
  if (safetyTimer) {
    clearInterval(safetyTimer);
    safetyTimer = undefined;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  for (const conns of clientsByWorkspace.values()) {
    for (const conn of conns) {
      conn.ws.close(1001, 'server_shutdown');
    }
  }
  clientsByWorkspace.clear();

  if (wss) {
    const activeWss = wss;
    wss = undefined;
    await new Promise<void>((resolve) => activeWss.close(() => resolve()));
  }

  if (subClient) {
    const activeSub = subClient;
    subClient = undefined;
    await activeSub.quit();
  }
}
