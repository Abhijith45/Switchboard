import { timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { bumpEpoch, deleteByPrefix } from '../redis.js';
import type { OutboundStatus, SnapshotResponse } from '../schema.js';

function constantTimeMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function requireGraderToken(req: Request, res: Response, next: NextFunction): void {
  const token = req.header('x-grader-token');
  if (!constantTimeMatch(token, config.graderToken)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  next();
}

export const graderRouter = Router();
graderRouter.use(requireGraderToken);
graderRouter.use(express.json());

graderRouter.post('/reset', async (_req, res, next) => {
  try {
    const db = await getDb();
    const { conversations, messages } = getCollections(db);

    await Promise.all([
      conversations.deleteMany({}),
      messages.deleteMany({}),
      bumpEpoch(),
      deleteByPrefix('ws:'),
      deleteByPrefix('pigeon:'),
      deleteByPrefix('oidc:'),
    ]);

    res.status(200).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

graderRouter.get('/snapshot', async (_req, res, next) => {
  try {
    const db = await getDb();
    const { conversations, messages } = getCollections(db);

    const out: SnapshotResponse = { workspaces: {} };
    for (const ws of config.allowedWorkspaces) {
      out.workspaces[ws] = { contacts: {}, outbound: {} };
    }

    const ensureWorkspaceContact = (ws: string, contact: string) => {
      if (!out.workspaces[ws]) {
        out.workspaces[ws] = { contacts: {}, outbound: {} };
      }
      if (!out.workspaces[ws].contacts[contact]) {
        out.workspaces[ws].contacts[contact] = { inbound: [], assignee: null };
      }
      return out.workspaces[ws].contacts[contact];
    };

    const [convDocs, inboundDocs, outboundDocs] = await Promise.all([
      conversations
        .find({}, { projection: { workspace: 1, contact: 1, assignee: 1 } })
        .toArray(),
      messages
        .find(
          { direction: 'inbound' },
          { projection: { workspace: 1, contact: 1, messageId: 1 } }
        )
        .sort({ occurredAt: 1, messageId: 1 })
        .toArray(),
      messages
        .find(
          { direction: 'outbound' },
          { projection: { workspace: 1, clientRef: 1, status: 1 } }
        )
        .toArray(),
    ]);

    for (const conv of convDocs) {
      const entry = ensureWorkspaceContact(conv.workspace, conv.contact);
      entry.assignee = conv.assignee ?? null;
    }

    for (const msg of inboundDocs) {
      if (!msg.messageId) continue;
      const entry = ensureWorkspaceContact(msg.workspace, msg.contact);
      entry.inbound.push(msg.messageId);
    }

    for (const msg of outboundDocs) {
      if (!msg.clientRef) continue;
      if (!out.workspaces[msg.workspace]) {
        out.workspaces[msg.workspace] = { contacts: {}, outbound: {} };
      }
      out.workspaces[msg.workspace].outbound[msg.clientRef] =
        msg.status === 'received' ? 'queued' : (msg.status as OutboundStatus);
    }

    res.status(200).json(out);
  } catch (err) {
    next(err);
  }
});
