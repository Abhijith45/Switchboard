import { randomInt } from 'node:crypto';
import { getRedis } from '../redis.js';

const BUCKET_CAPACITY = 6;
const REFILL_PER_MS = 3.5 / 1000;

const ACQUIRE_SLOT_LUA = `
local coolKey = KEYS[1]
local bucketKey = KEYS[2]
local capacity = tonumber(ARGV[1])
local refillPerMs = tonumber(ARGV[2])

local t = redis.call('TIME')
local nowMs = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)

local coolPttl = redis.call('PTTL', coolKey)
if coolPttl > 0 then
  return {0, coolPttl}
end

local vals = redis.call('HMGET', bucketKey, 'tokens', 'ts')
local tokens = tonumber(vals[1])
local ts = tonumber(vals[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = nowMs
else
  local elapsed = math.max(0, nowMs - ts)
  tokens = math.min(capacity, tokens + (elapsed * refillPerMs))
  ts = nowMs
end

if tokens < 1 then
  local waitMs = math.ceil((1 - tokens) / refillPerMs)
  redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'ts', tostring(ts))
  redis.call('PEXPIRE', bucketKey, 60000)
  return {0, math.max(waitMs, 50)}
end

tokens = tokens - 1
redis.call('HSET', bucketKey, 'tokens', tostring(tokens), 'ts', tostring(ts))
redis.call('PEXPIRE', bucketKey, 60000)
return {1, 0}
`;

const EXTEND_COOLOFF_LUA = `
local coolKey = KEYS[1]
local ms = tonumber(ARGV[1])
local reason = ARGV[2]
local cur = redis.call('PTTL', coolKey)
if cur < ms then
  redis.call('SET', coolKey, reason, 'PX', ms)
  return ms
end
return cur
`;

function coolOffKey(workspace: string): string {
  return `pigeon:cooloff:${workspace}`;
}

function bucketKey(workspace: string): string {
  return `pigeon:rl:${workspace}`;
}

function outageCountKey(workspace: string): string {
  return `pigeon:outage:${workspace}`;
}

export interface SendSlotResult {
  allowed: boolean;
  waitMs: number;
}

/**
 * Checks shared workspace cool-off and acquires 1 token from the proactive
 * Redis token bucket before hitting Pigeon.
 */
export async function tryAcquireSendSlot(workspace: string): Promise<SendSlotResult> {
  const redis = getRedis();
  const res = (await redis.eval(
    ACQUIRE_SLOT_LUA,
    2,
    coolOffKey(workspace),
    bucketKey(workspace),
    String(BUCKET_CAPACITY),
    String(REFILL_PER_MS)
  )) as [number, number];
  return { allowed: Number(res[0]) === 1, waitMs: Number(res[1]) || 0 };
}

/**
 * Records a 429 Retry-After cool-off globally in Redis (never shortening an
 * existing longer window).
 */
export async function reportCoolOff(workspace: string, retryAfterMs: number): Promise<number> {
  const redis = getRedis();
  const ms = Math.max(2000, retryAfterMs) + 350;
  const applied = await redis.eval(EXTEND_COOLOFF_LUA, 1, coolOffKey(workspace), String(ms), '429');
  return Number(applied);
}

/**
 * Records a transient 5xx / network outage in Redis and applies shared
 * exponential backoff with jitter across all server replicas.
 */
export async function reportTransientOutage(workspace: string): Promise<number> {
  const redis = getRedis();
  const count = await redis.incr(outageCountKey(workspace));
  await redis.expire(outageCountKey(workspace), 30);
  const expMs = Math.min(5000, 1000 * 2 ** Math.min(count - 1, 3));
  const jitterMs = randomInt(50, 350);
  const applied = await redis.eval(
    EXTEND_COOLOFF_LUA,
    1,
    coolOffKey(workspace),
    String(expMs + jitterMs),
    '5xx'
  );
  return Number(applied);
}

/** Clears the shared transient outage streak counter after a 200 response. */
export async function clearTransientOutage(workspace: string): Promise<void> {
  await getRedis().del(outageCountKey(workspace));
}
