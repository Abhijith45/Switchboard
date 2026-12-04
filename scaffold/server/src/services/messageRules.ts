import type { MessageStatus, OutboundStatus } from '../schema.js';

const OUTBOUND_RANK: Record<OutboundStatus, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  failed: 2,
};

/** Returns the valid predecessor statuses that may monotonically transition to `next`. */
export function allowedPrevOutboundStatuses(next: OutboundStatus): MessageStatus[] {
  if (next === 'queued') return [];
  if (next === 'sent') return ['queued'];
  return ['queued', 'sent'];
}

/** Returns true iff transitioning an outbound message from `current` to `next` is strictly forward. */
export function canTransitionOutboundStatus(
  current: OutboundStatus,
  next: OutboundStatus
): boolean {
  return OUTBOUND_RANK[next] > OUTBOUND_RANK[current];
}

export interface OrderableInbound {
  occurredAt: Date | string;
  messageId: string;
}

/** Canonical oldest-first inbound message order: occurred_at ASC, then message_id ASC. */
export function compareInboundOrder(a: OrderableInbound, b: OrderableInbound): number {
  const ta = a.occurredAt instanceof Date ? a.occurredAt.getTime() : Date.parse(a.occurredAt);
  const tb = b.occurredAt instanceof Date ? b.occurredAt.getTime() : Date.parse(b.occurredAt);
  if (ta !== tb) return ta - tb;
  if (a.messageId < b.messageId) return -1;
  if (a.messageId > b.messageId) return 1;
  return 0;
}
