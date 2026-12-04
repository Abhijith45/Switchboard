import { randomInt } from 'node:crypto';
import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { getEpoch } from '../redis.js';
import type { MessageDoc } from '../schema.js';
import { onOutboxWakeup } from '../services/outbox.js';
import {
  clearTransientOutage,
  reportCoolOff,
  reportTransientOutage,
  tryAcquireSendSlot,
} from '../services/pigeonLimiter.js';
import { emitWsEvent } from '../services/wsEvents.js';

const POLL_INTERVAL_MS = 400;
const LEASE_TTL_MS = 16_000;
const PIGEON_HTTP_TIMEOUT_MS = 14_000;
const MAX_TRANSIENT_ATTEMPTS = 12;
const MAX_IN_FLIGHT_PER_REPLICA = 6;

const inFlight = new Set<Promise<void>>();
let running = false;
let loopTimer: NodeJS.Timeout | undefined;
let unsubscribeWakeup: (() => void) | undefined;
let tickScheduled = false;

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return 2000;
  const sec = Number(headerVal);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.ceil(sec * 1000);
  }
  return 2000;
}

function jitteredExponentialBackoffMs(attempts: number): number {
  const base = Math.min(5000, 500 * 2 ** Math.min(Math.max(0, attempts - 1), 4));
  return base + randomInt(0, 400);
}

async function markFailed(
  job: MessageDoc,
  reason: string,
  expectedEpoch: number
): Promise<void> {
  if ((await getEpoch()) !== expectedEpoch) return;
  const db = await getDb();
  const { messages } = getCollections(db);
  const updated = await messages.findOneAndUpdate(
    { _id: job._id, status: { $in: ['queued', 'sent'] } },
    {
      $set: {
        status: 'failed',
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt: null,
        lastError: reason,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  if (updated && job.clientRef) {
    await emitWsEvent(job.workspace, `status:${job.clientRef}:failed`, {
      type: 'message.status',
      contact: job.contact,
      client_ref: job.clientRef,
      status: 'failed',
    });
  }
}

async function rescheduleTransient(
  job: MessageDoc,
  delayMs: number,
  reason: string,
  expectedEpoch: number
): Promise<void> {
  if (job.attempts >= MAX_TRANSIENT_ATTEMPTS) {
    await markFailed(job, `max_attempts_exceeded:${reason}`, expectedEpoch);
    return;
  }
  if ((await getEpoch()) !== expectedEpoch) return;

  const db = await getDb();
  const { messages } = getCollections(db);
  await messages.updateOne(
    { _id: job._id, status: 'queued' },
    {
      $set: {
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt: new Date(Date.now() + Math.max(100, delayMs)),
        lastError: reason,
        updatedAt: new Date(),
      },
    }
  );
}

async function dispatchJob(job: MessageDoc, expectedEpoch: number): Promise<void> {
  const apiKey = config.pigeon.apiKeys[job.workspace];
  if (!apiKey || !job.clientRef) {
    await markFailed(job, 'missing_workspace_key_or_client_ref', expectedEpoch);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PIGEON_HTTP_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': `${job.workspace}:${job.clientRef}`,
      },
      body: JSON.stringify({
        to: job.contact,
        text: job.text,
        client_ref: job.clientRef,
      }),
      signal: controller.signal,
    });

    if ((await getEpoch()) !== expectedEpoch) return;

    if (res.status >= 200 && res.status < 300) {
      let providerMessageId: string | null = null;
      try {
        const body = (await res.json()) as { id?: unknown };
        if (typeof body?.id === 'string') providerMessageId = body.id;
      } catch {
        // Non-JSON 2xx still counts as accepted
      }

      await clearTransientOutage(job.workspace);

      const db = await getDb();
      const { messages } = getCollections(db);
      // Monotonic guard: only transition queued -> sent so an earlier webhook
      // arriving during a 12s slow-accept never gets overwritten.
      const transitioned = await messages.findOneAndUpdate(
        { _id: job._id, status: 'queued' },
        {
          $set: {
            status: 'sent',
            ...(providerMessageId ? { providerMessageId } : {}),
            leaseOwner: null,
            leaseUntil: null,
            nextAttemptAt: null,
            lastError: null,
            updatedAt: new Date(),
          },
        },
        { returnDocument: 'after' }
      );

      if (transitioned) {
        await emitWsEvent(job.workspace, `status:${job.clientRef}:sent`, {
          type: 'message.status',
          contact: job.contact,
          client_ref: job.clientRef,
          status: 'sent',
        });
      } else {
        await messages.updateOne(
          { _id: job._id },
          {
            $set: {
              ...(providerMessageId ? { providerMessageId } : {}),
              leaseOwner: null,
              leaseUntil: null,
              nextAttemptAt: null,
              updatedAt: new Date(),
            },
          }
        );
      }
      return;
    }

    await res.arrayBuffer().catch(() => undefined);

    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      const coolOffMs = await reportCoolOff(job.workspace, retryAfterMs);
      await rescheduleTransient(
        job,
        coolOffMs + randomInt(50, 250),
        'http_429',
        expectedEpoch
      );
      return;
    }

    if (res.status >= 500) {
      const outageMs = await reportTransientOutage(job.workspace);
      const delayMs = Math.max(outageMs, jitteredExponentialBackoffMs(job.attempts));
      await rescheduleTransient(job, delayMs, `http_${res.status}`, expectedEpoch);
      return;
    }

    // Non-429 4xx (e.g., 400/401/403) is permanent: do not retry.
    await markFailed(job, `http_${res.status}`, expectedEpoch);
  } catch (err) {
    if ((await getEpoch()) !== expectedEpoch) return;
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const outageMs = await reportTransientOutage(job.workspace);
    const delayMs = Math.max(outageMs, jitteredExponentialBackoffMs(job.attempts));
    await rescheduleTransient(
      job,
      delayMs,
      isAbort ? 'timeout' : `network_error:${String(err)}`,
      expectedEpoch
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function pollOnce(): Promise<void> {
  if (!running) return;
  const db = await getDb();
  const { messages } = getCollections(db);

  for (const workspace of config.allowedWorkspaces) {
    while (running && inFlight.size < MAX_IN_FLIGHT_PER_REPLICA) {
      const now = new Date();
      const due = await messages.findOne(
        {
          workspace,
          direction: 'outbound',
          status: 'queued',
          nextAttemptAt: { $lte: now },
          $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }],
        },
        { projection: { _id: 1 }, sort: { nextAttemptAt: 1, createdAt: 1 } }
      );
      if (!due) break;

      const slot = await tryAcquireSendSlot(workspace);
      if (!slot.allowed) break;

      const epoch = await getEpoch();
      const claimNow = new Date();
      const job = await messages.findOneAndUpdate(
        {
          workspace,
          direction: 'outbound',
          status: 'queued',
          nextAttemptAt: { $lte: claimNow },
          $or: [{ leaseUntil: null }, { leaseUntil: { $lt: claimNow } }],
        },
        {
          $set: {
            leaseOwner: config.instanceId,
            leaseUntil: new Date(claimNow.getTime() + LEASE_TTL_MS),
            updatedAt: claimNow,
          },
          $inc: { attempts: 1 },
        },
        {
          sort: { nextAttemptAt: 1, createdAt: 1 },
          returnDocument: 'after',
        }
      );

      if (!job) break;

      const task = dispatchJob(job, epoch)
        .catch((err) => {
          console.error('[outbox] unexpected dispatch error:', err);
        })
        .finally(() => {
          inFlight.delete(task);
          if (running) schedulePoll();
        });
      inFlight.add(task);
    }
  }
}

function schedulePoll(): void {
  if (!running || tickScheduled) return;
  tickScheduled = true;
  setImmediate(() => {
    tickScheduled = false;
    if (!running) return;
    void pollOnce().catch((err) => {
      console.error('[outbox] poll error:', err);
    });
  });
}

/** Starts the stateless outbox polling loop on this replica. */
export function startOutboxWorker(): void {
  if (running) return;
  running = true;
  unsubscribeWakeup = onOutboxWakeup(() => schedulePoll());
  loopTimer = setInterval(() => {
    void pollOnce().catch((err) => {
      console.error('[outbox] periodic poll error:', err);
    });
  }, POLL_INTERVAL_MS);
  loopTimer.unref();
  schedulePoll();
}

/** Stops polling and immediately releases any MongoDB leases owned by this replica. */
export async function stopOutboxWorker(): Promise<void> {
  running = false;
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = undefined;
  }
  if (unsubscribeWakeup) {
    unsubscribeWakeup();
    unsubscribeWakeup = undefined;
  }

  if (inFlight.size > 0) {
    await Promise.race([
      Promise.allSettled(Array.from(inFlight)),
      new Promise<void>((resolve) => setTimeout(resolve, 1500)),
    ]);
  }

  try {
    const db = await getDb();
    const { messages } = getCollections(db);
    await messages.updateMany(
      { leaseOwner: config.instanceId, status: 'queued' },
      { $set: { leaseOwner: null, leaseUntil: null, updatedAt: new Date() } }
    );
  } catch (err) {
    console.error('[outbox] failed to release owned leases on shutdown:', err);
  }
}
