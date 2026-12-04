import { Redis } from 'ioredis';
import { config } from './config.js';

export const SYS_EPOCH_KEY = 'sys:epoch';

let redis: Redis | undefined;

/** Returns the singleton Redis client with explicit error logging. */
export function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.redisUrl, {
      lazyConnect: false,
      maxRetriesPerRequest: 2,
      connectTimeout: 5000,
    });
    redis.on('error', (err) => {
      console.error('[redis] client error:', err);
    });
  }
  return redis;
}

/** Verifies Redis responsiveness for health checks. */
export async function pingRedis(): Promise<void> {
  const res = await getRedis().ping();
  if (res !== 'PONG') {
    throw new Error(`Unexpected Redis ping response: ${res}`);
  }
}

/** Returns the current reset epoch used to fence stale async worker writes. */
export async function getEpoch(): Promise<number> {
  const raw = await getRedis().get(SYS_EPOCH_KEY);
  return raw ? Number(raw) : 0;
}

/** Increments the reset epoch atomically when application state is wiped. */
export async function bumpEpoch(): Promise<number> {
  return getRedis().incr(SYS_EPOCH_KEY);
}

/** Non-blocking prefix deletion via SCAN + UNLINK. */
export async function deleteByPrefix(prefix: string): Promise<void> {
  const client = getRedis();
  let cursor = '0';
  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length > 0) {
      await client.unlink(...keys);
    }
  } while (cursor !== '0');
}

/** Closes the Redis connection cleanly during shutdown. */
export async function closeRedis(): Promise<void> {
  if (redis) {
    const active = redis;
    redis = undefined;
    await active.quit();
  }
}
