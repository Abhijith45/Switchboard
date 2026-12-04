import { MongoClient, type Collection, type Db } from 'mongodb';
import { config } from './config.js';
import type { ConversationDoc, MessageDoc } from './schema.js';

let client: MongoClient | undefined;
let connectPromise: Promise<MongoClient> | undefined;

/** Returns the singleton connected MongoDB database handle. */
export async function getDb(): Promise<Db> {
  if (!client) {
    if (!connectPromise) {
      const c = new MongoClient(config.mongoUrl, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
        minPoolSize: 15,
        maxPoolSize: 40,
      });
      connectPromise = c.connect().then((connected) => {
        client = connected;
        return connected;
      }).catch((err) => {
        connectPromise = undefined;
        throw err;
      });
    }
    await connectPromise;
  }
  return client!.db();
}

/** Returns typed MongoDB collections for conversations and messages. */
export function getCollections(db: Db): {
  conversations: Collection<ConversationDoc>;
  messages: Collection<MessageDoc>;
} {
  return {
    conversations: db.collection<ConversationDoc>('conversations'),
    messages: db.collection<MessageDoc>('messages'),
  };
}

/** Ensures all unique and query indexes exist before serving traffic. */
export async function ensureIndexes(db: Db): Promise<void> {
  const { conversations, messages } = getCollections(db);

  await Promise.all([
    conversations.createIndex({ workspace: 1, contact: 1 }, { unique: true }),
    conversations.createIndex({ workspace: 1, lastMessageAt: -1 }),
    messages.createIndex(
      { workspace: 1, messageId: 1 },
      { unique: true, partialFilterExpression: { messageId: { $type: 'string' } } }
    ),
    messages.createIndex(
      { workspace: 1, clientRef: 1 },
      { unique: true, partialFilterExpression: { clientRef: { $type: 'string' } } }
    ),
    messages.createIndex({ workspace: 1, contact: 1, occurredAt: 1, messageId: 1 }),
    messages.createIndex({ direction: 1, status: 1, nextAttemptAt: 1, leaseUntil: 1 }),
  ]);
}

/** Verifies MongoDB responsiveness for health checks. */
export async function pingDb(): Promise<void> {
  const db = await getDb();
  await db.command({ ping: 1 });
}

/** Closes the MongoDB client cleanly during shutdown. */
export async function closeDb(): Promise<void> {
  if (client) {
    const active = client;
    client = undefined;
    connectPromise = undefined;
    await active.close();
  }
}
