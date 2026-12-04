import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { emitWsEvent } from './wsEvents.js';

export function isMongoDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

/**
 * Idempotently ensures a conversation row exists for (workspace, contact).
 * Retries once on concurrent upsert E11000 so $max(lastMessageAt) is never lost.
 */
export async function ensureConversation(
  workspace: string,
  contact: string,
  lastMessageAt?: Date
): Promise<void> {
  const db = await getDb();
  const { conversations } = getCollections(db);
  const now = new Date();

  const update = lastMessageAt
    ? {
        $setOnInsert: {
          workspace,
          contact,
          status: 'open' as const,
          assignee: null,
          createdAt: now,
        },
        $max: { lastMessageAt },
        $set: { updatedAt: now },
      }
    : {
        $setOnInsert: {
          workspace,
          contact,
          status: 'open' as const,
          assignee: null,
          lastMessageAt: now,
          createdAt: now,
        },
        $set: { updatedAt: now },
      };

  try {
    await conversations.updateOne({ workspace, contact }, update, { upsert: true });
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    const retryUpdate = lastMessageAt
      ? { $max: { lastMessageAt }, $set: { updatedAt: new Date() } }
      : { $set: { updatedAt: new Date() } };
    await conversations.updateOne({ workspace, contact }, retryUpdate);
  }
}

export interface ClaimResult {
  ok: boolean;
  status: 200 | 409;
  assignee: string | null;
}

/**
 * Atomically claims a conversation for `agent`. Succeeds (200) if unclaimed or
 * already held by `agent`; returns 409 if held by a different agent.
 */
export async function claimConversation(
  workspace: string,
  contact: string,
  agent: string
): Promise<ClaimResult> {
  if (!config.allowedWorkspaces.has(workspace)) {
    throw new Error(`Unknown workspace: ${workspace}`);
  }

  await ensureConversation(workspace, contact);

  const db = await getDb();
  const { conversations } = getCollections(db);
  const now = new Date();

  const previous = await conversations.findOneAndUpdate(
    {
      workspace,
      contact,
      $or: [{ assignee: null }, { assignee: agent }],
    },
    {
      $set: { assignee: agent, updatedAt: now },
    },
    { returnDocument: 'before' }
  );

  if (!previous) {
    const current = await conversations.findOne(
      { workspace, contact },
      { projection: { assignee: 1 } }
    );
    return {
      ok: false,
      status: 409,
      assignee: current?.assignee ?? null,
    };
  }

  if (previous.assignee !== agent) {
    const stamp = previous.updatedAt instanceof Date ? previous.updatedAt.getTime() : now.getTime();
    await emitWsEvent(workspace, `assign:${contact}:${agent}:${stamp}`, {
      type: 'conversation.assigned',
      contact,
      assignee: agent,
    });
  }

  return { ok: true, status: 200, assignee: agent };
}
