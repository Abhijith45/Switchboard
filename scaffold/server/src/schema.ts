import type { ObjectId } from 'mongodb';

export type ConversationStatus = 'open' | 'closed';
export type MessageDirection = 'inbound' | 'outbound';
export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';
export type MessageStatus = 'received' | OutboundStatus;

export interface ConversationDoc {
  _id?: ObjectId;
  workspace: string;
  contact: string;
  status: ConversationStatus;
  assignee: string | null;
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageDoc {
  _id?: ObjectId;
  workspace: string;
  contact: string;
  direction: MessageDirection;
  messageId: string | null;
  clientRef: string | null;
  text: string;
  status: MessageStatus;
  occurredAt: Date;
  createdAt: Date;
  updatedAt: Date;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  nextAttemptAt: Date | null;
  attempts: number;
  providerMessageId: string | null;
  lastError: string | null;
}

export interface SnapshotContact {
  inbound: string[];
  assignee: string | null;
}

export interface SnapshotWorkspace {
  contacts: Record<string, SnapshotContact>;
  outbound: Record<string, OutboundStatus>;
}

export interface SnapshotResponse {
  workspaces: Record<string, SnapshotWorkspace>;
}
