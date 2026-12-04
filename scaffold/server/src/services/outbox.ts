import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { ensureConversation, isMongoDuplicateKeyError } from './conversations.js';
import { emitWsEvent } from './wsEvents.js';

const workerListeners = new Set<() => void>();

export function onOutboxWakeup(fn: () => void): () => void {
  workerListeners.add(fn);
  return () => workerListeners.delete(fn);
}

export function triggerOutboxWakeup(): void {
  for (const fn of workerListeners) {
    fn();
  }
}

export interface EnqueueReplyResult {
  ok: true;
  duplicate: boolean;
}

/**
 * Durably stores an outbound reply before returning 202. Duplicate submissions
 * with the same (workspace, clientRef) collapse via unique index to one row.
 */
export async function enqueueReply(
  workspace: string,
  contact: string,
  text: string,
  clientRef: string
): Promise<EnqueueReplyResult> {
  if (!config.allowedWorkspaces.has(workspace)) {
    throw new Error(`Unknown workspace: ${workspace}`);
  }

  const now = new Date();
  await ensureConversation(workspace, contact, now);

  const db = await getDb();
  const { messages } = getCollections(db);
  let duplicate = false;

  try {
    await messages.insertOne({
      workspace,
      contact,
      direction: 'outbound',
      messageId: null,
      clientRef,
      text,
      status: 'queued',
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
      leaseOwner: null,
      leaseUntil: null,
      nextAttemptAt: now,
      attempts: 0,
      providerMessageId: null,
      lastError: null,
    });
  } catch (err) {
    if (!isMongoDuplicateKeyError(err)) throw err;
    duplicate = true;
  }

  await emitWsEvent(workspace, `status:${clientRef}:queued`, {
    type: 'message.status',
    contact,
    client_ref: clientRef,
    status: 'queued',
  });

  triggerOutboxWakeup();
  return { ok: true, duplicate };
}
