import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { config } from '../config.js';
import { getCollections, getDb } from '../db.js';
import { getRedis } from '../redis.js';
import type { OutboundStatus } from '../schema.js';
import { ensureConversation, isMongoDuplicateKeyError } from '../services/conversations.js';
import { allowedPrevOutboundStatuses } from '../services/messageRules.js';
import { emitWsEvent } from '../services/wsEvents.js';

const MAX_SIGNATURE_AGE_SECONDS = 300;
const VALID_OUTBOUND_STATUSES = new Set(['sent', 'delivered', 'failed']);

export interface ParsedSignature {
  timestamp: number;
  v1Hex: string;
}

/** Parses `t=<unix_sec>,v1=<hex>` from `x-pigeon-signature`. */
export function parsePigeonSignature(headerValue: string | undefined): ParsedSignature | null {
  if (!headerValue) return null;
  let tStr: string | undefined;
  let v1Hex: string | undefined;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 't') tStr = val;
    else if (key === 'v1') v1Hex = val;
  }

  if (!tStr || !v1Hex) return null;
  if (!/^\d+$/.test(tStr)) return null;
  if (!/^[0-9a-f]{64}$/i.test(v1Hex)) return null;

  const timestamp = Number(tStr);
  if (!Number.isSafeInteger(timestamp)) return null;
  return { timestamp, v1Hex };
}

/** Verifies HMAC-SHA256 signature and ±300 s timestamp window over raw request bytes. */
export function verifyPigeonWebhook(
  headerValue: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): { ok: true } | { ok: false; reason: 'invalid_signature' | 'stale_timestamp' } {
  const parsed = parsePigeonSignature(headerValue);
  if (!parsed) return { ok: false, reason: 'invalid_signature' };

  const expectedMac = createHmac('sha256', secret)
    .update(`${parsed.timestamp}.${rawBody.toString('utf8')}`)
    .digest();
  const providedMac = Buffer.from(parsed.v1Hex, 'hex');

  if (providedMac.length !== expectedMac.length || !timingSafeEqual(providedMac, expectedMac)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  if (Math.abs(nowSeconds - parsed.timestamp) > MAX_SIGNATURE_AGE_SECONDS) {
    return { ok: false, reason: 'stale_timestamp' };
  }

  return { ok: true };
}

export const webhooksRouter = Router();

webhooksRouter.post(
  '/pigeon',
  express.raw({ type: '*/*', limit: '1mb' }),
  async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

      const sigCheck = verifyPigeonWebhook(
        req.header('x-pigeon-signature'),
        rawBody,
        config.pigeon.webhookSecret
      );
      if (!sigCheck.ok) {
        res.status(401).json({ error: sigCheck.reason });
        return;
      }

      let payload: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          res.status(400).json({ error: 'invalid_json_object' });
          return;
        }
        payload = parsed as Record<string, unknown>;
      } catch {
        res.status(400).json({ error: 'invalid_json' });
        return;
      }

      const workspace = typeof payload.workspace === 'string' ? payload.workspace : '';
      if (!config.allowedWorkspaces.has(workspace)) {
        res.status(200).json({ ok: true, ignored: 'unknown_workspace' });
        return;
      }

      const eventType = typeof payload.type === 'string' ? payload.type : '';
      const data =
        payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
          ? (payload.data as Record<string, unknown>)
          : null;

      if (eventType === 'message.inbound') {
        if (
          !data ||
          typeof data.message_id !== 'string' ||
          !data.message_id ||
          typeof data.from !== 'string' ||
          !data.from ||
          typeof data.text !== 'string' ||
          typeof payload.occurred_at !== 'string'
        ) {
          res.status(400).json({ error: 'invalid_inbound_payload' });
          return;
        }

        const occurredAt = new Date(payload.occurred_at);
        if (Number.isNaN(occurredAt.getTime())) {
          res.status(400).json({ error: 'invalid_occurred_at' });
          return;
        }

        const db = await getDb();
        const { messages } = getCollections(db);
        const redis = getRedis();
        const now = new Date();
        const touchKey = `ws:conv_touch:${workspace}:${data.from}`;

        const shouldTouch = await redis.set(touchKey, '1', 'PX', 500, 'NX');
        const touchPromise = shouldTouch
          ? ensureConversation(workspace, data.from, occurredAt).catch(async (err) => {
              await redis.del(touchKey).catch(() => undefined);
              throw err;
            })
          : Promise.resolve();

        const insertPromise = messages
          .insertOne({
            workspace,
            contact: data.from,
            direction: 'inbound',
            messageId: data.message_id,
            clientRef: null,
            text: data.text,
            status: 'received',
            occurredAt,
            createdAt: now,
            updatedAt: now,
            leaseOwner: null,
            leaseUntil: null,
            nextAttemptAt: null,
            attempts: 0,
            providerMessageId: data.message_id,
            lastError: null,
          })
          .catch((err) => {
            if (!isMongoDuplicateKeyError(err)) throw err;
          });

        await Promise.all([touchPromise, insertPromise]);

        await emitWsEvent(workspace, `inbound:${data.message_id}`, {
          type: 'message.inbound',
          contact: data.from,
          message_id: data.message_id,
          text: data.text,
          occurred_at: occurredAt.toISOString(),
        });

        res.status(200).json({ ok: true });
        return;
      }

      if (eventType === 'message.status') {
        if (!data || typeof data.client_ref !== 'string' || !data.client_ref) {
          res.status(200).json({ ok: true, ignored: 'missing_client_ref' });
          return;
        }
        const status = typeof data.status === 'string' ? data.status : '';
        if (!VALID_OUTBOUND_STATUSES.has(status)) {
          res.status(200).json({ ok: true, ignored: 'unknown_status' });
          return;
        }

        const clientRef = data.client_ref;
        const providerMessageId = typeof data.message_id === 'string' ? data.message_id : null;
        const allowedPrev = allowedPrevOutboundStatuses(status as OutboundStatus);

        const db = await getDb();
        const { messages } = getCollections(db);
        const updated = await messages.findOneAndUpdate(
          {
            workspace,
            clientRef,
            direction: 'outbound',
            status: { $in: allowedPrev },
          },
          {
            $set: {
              status: status as 'sent' | 'delivered' | 'failed',
              ...(providerMessageId ? { providerMessageId } : {}),
              leaseOwner: null,
              leaseUntil: null,
              nextAttemptAt: null,
              updatedAt: new Date(),
            },
          },
          { returnDocument: 'after' }
        );

        if (updated) {
          await emitWsEvent(workspace, `status:${clientRef}:${status}`, {
            type: 'message.status',
            contact: updated.contact,
            client_ref: clientRef,
            status,
          });
        } else {
          // Handle retry after crash between DB status write and Redis emit,
          // while safely ignoring statuses for messages we never sent.
          const existing = await messages.findOne(
            { workspace, clientRef, direction: 'outbound' },
            { projection: { contact: 1, status: 1 } }
          );
          if (existing && existing.status === status) {
            await emitWsEvent(workspace, `status:${clientRef}:${status}`, {
              type: 'message.status',
              contact: existing.contact,
              client_ref: clientRef,
              status,
            });
          }
        }

        res.status(200).json({ ok: true });
        return;
      }

      res.status(200).json({ ok: true, ignored: 'unknown_type' });
    } catch (err) {
      next(err);
    }
  }
);
