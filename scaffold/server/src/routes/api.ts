import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { getSessionFromRequest, type SessionUser } from '../services/auth.js';
import { claimConversation } from '../services/conversations.js';
import { enqueueReply } from '../services/outbox.js';

interface AuthedRequest extends Request {
  sessionUser?: SessionUser;
  workspaceId?: string;
}

async function requireSession(
  req: AuthedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const session = await getSessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    req.sessionUser = session.user;
    next();
  } catch (err) {
    next(err);
  }
}

function requireWorkspaceMember(req: AuthedRequest, res: Response, next: NextFunction): void {
  const user = req.sessionUser;
  if (!user) {
    res.status(401).json({ error: 'unauthenticated' });
    return;
  }

  const rawWs =
    typeof req.query.workspace === 'string'
      ? req.query.workspace
      : typeof (req.body as Record<string, unknown> | undefined)?.workspace === 'string'
        ? ((req.body as Record<string, unknown>).workspace as string)
        : '';

  if (!rawWs) {
    res.status(400).json({ error: 'workspace_required' });
    return;
  }

  const isMember =
    config.allowedWorkspaces.has(rawWs) && user.workspaces.some((w) => w.id === rawWs);
  if (!isMember) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }

  req.workspaceId = rawWs;
  next();
}

export const apiRouter = Router();
apiRouter.use(express.json());
apiRouter.use(requireSession);

apiRouter.get('/me', (req: AuthedRequest, res) => {
  const user = req.sessionUser!;
  res.status(200).json({
    sub: user.sub,
    name: user.name,
    email: user.email,
    workspaces: user.workspaces,
  });
});

apiRouter.get('/conversations', requireWorkspaceMember, async (req: AuthedRequest, res, next) => {
  try {
    const workspace = req.workspaceId!;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : '';

    const filter: Record<string, unknown> = { workspace };
    if (cursorRaw) {
      const cursorDate = new Date(cursorRaw);
      if (Number.isNaN(cursorDate.getTime())) {
        res.status(400).json({ error: 'invalid_cursor' });
        return;
      }
      filter.lastMessageAt = { $lt: cursorDate };
    }

    const db = await getDb();
    const { conversations } = getCollections(db);
    const docs = await conversations
      .find(filter)
      .sort({ lastMessageAt: -1, contact: 1 })
      .limit(limit + 1)
      .toArray();

    const hasMore = docs.length > limit;
    const items = hasMore ? docs.slice(0, limit) : docs;
    const nextCursor =
      hasMore && items.length > 0 ? items[items.length - 1].lastMessageAt.toISOString() : null;

    res.status(200).json({
      conversations: items.map((c) => ({
        workspace: c.workspace,
        contact: c.contact,
        status: c.status,
        assignee: c.assignee,
        lastMessageAt: c.lastMessageAt.toISOString(),
      })),
      nextCursor,
    });
  } catch (err) {
    next(err);
  }
});

apiRouter.get(
  '/conversations/:contact/messages',
  requireWorkspaceMember,
  async (req: AuthedRequest, res, next) => {
    try {
      const workspace = req.workspaceId!;
      const contact = req.params.contact;
      if (!contact) {
        res.status(400).json({ error: 'contact_required' });
        return;
      }

      const db = await getDb();
      const { conversations, messages } = getCollections(db);
      const [conversation, msgDocs] = await Promise.all([
        conversations.findOne({ workspace, contact }),
        messages
          .find({ workspace, contact })
          .sort({ occurredAt: 1, messageId: 1, createdAt: 1 })
          .toArray(),
      ]);

      res.status(200).json({
        conversation: conversation
          ? {
              workspace: conversation.workspace,
              contact: conversation.contact,
              status: conversation.status,
              assignee: conversation.assignee,
              lastMessageAt: conversation.lastMessageAt.toISOString(),
            }
          : null,
        messages: msgDocs.map((m) => ({
          id: m._id?.toString(),
          direction: m.direction,
          messageId: m.messageId,
          clientRef: m.clientRef,
          text: m.text,
          status: m.status,
          occurredAt: m.occurredAt.toISOString(),
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

apiRouter.post(
  '/conversations/:contact/claim',
  requireWorkspaceMember,
  async (req: AuthedRequest, res, next) => {
    try {
      const workspace = req.workspaceId!;
      const contact = req.params.contact;
      if (!contact) {
        res.status(400).json({ error: 'contact_required' });
        return;
      }
      const result = await claimConversation(workspace, contact, req.sessionUser!.sub);
      res.status(result.status).json({ ok: result.ok, assignee: result.assignee });
    } catch (err) {
      next(err);
    }
  }
);

apiRouter.post(
  '/conversations/:contact/close',
  requireWorkspaceMember,
  async (req: AuthedRequest, res, next) => {
    try {
      const workspace = req.workspaceId!;
      const contact = req.params.contact;
      const db = await getDb();
      const { conversations } = getCollections(db);
      const updated = await conversations.findOneAndUpdate(
        { workspace, contact },
        { $set: { status: 'closed', updatedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.status(200).json({ ok: true, status: updated.status });
    } catch (err) {
      next(err);
    }
  }
);

apiRouter.post(
  '/conversations/:contact/reopen',
  requireWorkspaceMember,
  async (req: AuthedRequest, res, next) => {
    try {
      const workspace = req.workspaceId!;
      const contact = req.params.contact;
      const db = await getDb();
      const { conversations } = getCollections(db);
      const updated = await conversations.findOneAndUpdate(
        { workspace, contact },
        { $set: { status: 'open', updatedAt: new Date() } },
        { returnDocument: 'after' }
      );
      if (!updated) {
        res.status(404).json({ error: 'conversation_not_found' });
        return;
      }
      res.status(200).json({ ok: true, status: updated.status });
    } catch (err) {
      next(err);
    }
  }
);

apiRouter.post(
  '/conversations/:contact/reply',
  requireWorkspaceMember,
  async (req: AuthedRequest, res, next) => {
    try {
      const workspace = req.workspaceId!;
      const contact = req.params.contact;
      const body = req.body as Record<string, unknown> | undefined;
      const text = typeof body?.text === 'string' ? body.text : '';
      const clientRef =
        typeof body?.client_ref === 'string' && body.client_ref ? body.client_ref : randomUUID();

      if (!contact || !text) {
        res.status(400).json({ error: 'invalid_reply_request' });
        return;
      }

      await enqueueReply(workspace, contact, text, clientRef);
      res.status(202).json({ ok: true, client_ref: clientRef, status: 'queued' });
    } catch (err) {
      next(err);
    }
  }
);
