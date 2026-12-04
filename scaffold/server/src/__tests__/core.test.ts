import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { verifyPigeonWebhook } from '../routes/webhooks.js';
import {
  allowedPrevOutboundStatuses,
  canTransitionOutboundStatus,
  compareInboundOrder,
} from '../services/messageRules.js';

function signBody(body: string, t: number, secret: string): string {
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

test('verifyPigeonWebhook enforces HMAC over raw bytes and ±300 s window', () => {
  const secret = 'whsec_test_secret';
  const raw = Buffer.from('{"id":"evt_1","type":"message.inbound"}', 'utf8');
  const now = 1_700_000_000;

  assert.deepEqual(
    verifyPigeonWebhook(signBody(raw.toString('utf8'), now, secret), raw, secret, now),
    { ok: true }
  );

  // Boundary 300 s is valid; 301 s old or future is stale.
  assert.deepEqual(
    verifyPigeonWebhook(signBody(raw.toString('utf8'), now - 300, secret), raw, secret, now),
    { ok: true }
  );
  assert.deepEqual(
    verifyPigeonWebhook(signBody(raw.toString('utf8'), now - 301, secret), raw, secret, now),
    { ok: false, reason: 'stale_timestamp' }
  );
  assert.deepEqual(
    verifyPigeonWebhook(signBody(raw.toString('utf8'), now + 301, secret), raw, secret, now),
    { ok: false, reason: 'stale_timestamp' }
  );

  // Forged / missing / tampered payload must fail with invalid_signature.
  assert.deepEqual(verifyPigeonWebhook(undefined, raw, secret, now), {
    ok: false,
    reason: 'invalid_signature',
  });
  assert.deepEqual(
    verifyPigeonWebhook(signBody(raw.toString('utf8'), now, 'wrong_secret'), raw, secret, now),
    { ok: false, reason: 'invalid_signature' }
  );
  assert.deepEqual(
    verifyPigeonWebhook(
      signBody('{"id":"evt_1","type":"message.inbound" }', now, secret),
      raw,
      secret,
      now
    ),
    { ok: false, reason: 'invalid_signature' }
  );
});

test('outbound status state machine prevents out-of-order regressions', () => {
  assert.equal(canTransitionOutboundStatus('queued', 'sent'), true);
  assert.equal(canTransitionOutboundStatus('queued', 'delivered'), true);
  assert.equal(canTransitionOutboundStatus('queued', 'failed'), true);
  assert.equal(canTransitionOutboundStatus('sent', 'delivered'), true);
  assert.equal(canTransitionOutboundStatus('sent', 'failed'), true);

  // Late `sent` webhook or slow-accept 200 must never overwrite terminal states.
  assert.equal(canTransitionOutboundStatus('delivered', 'sent'), false);
  assert.equal(canTransitionOutboundStatus('failed', 'sent'), false);
  assert.equal(canTransitionOutboundStatus('delivered', 'failed'), false);
  assert.equal(canTransitionOutboundStatus('sent', 'queued'), false);

  assert.deepEqual(allowedPrevOutboundStatuses('sent'), ['queued']);
  assert.deepEqual(allowedPrevOutboundStatuses('delivered'), ['queued', 'sent']);
  assert.deepEqual(allowedPrevOutboundStatuses('failed'), ['queued', 'sent']);
});

test('compareInboundOrder sorts by occurredAt ASC then messageId ASC', () => {
  const items = [
    { occurredAt: '2026-11-18T09:30:02.000Z', messageId: 'pmsg_003' },
    { occurredAt: '2026-11-18T09:30:01.000Z', messageId: 'pmsg_002' },
    { occurredAt: '2026-11-18T09:30:01.000Z', messageId: 'pmsg_001' },
  ];
  const sorted = items.slice().sort(compareInboundOrder).map((m) => m.messageId);
  assert.deepEqual(sorted, ['pmsg_001', 'pmsg_002', 'pmsg_003']);
});
