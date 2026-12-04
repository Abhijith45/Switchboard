import { getRedis } from '../redis.js';

export interface WsEventPayload {
  type: 'message.inbound' | 'message.status' | 'conversation.assigned';
  contact: string;
  message_id?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
  text?: string;
  occurred_at?: string;
}

const EMIT_WS_EVENT_LUA = `
local emitKey = KEYS[1]
local seqKey = KEYS[2]
local eventsKey = KEYS[3]
local pubChannel = KEYS[4]
local ttl = tonumber(ARGV[1])
local payloadJson = ARGV[2]

if redis.call('SET', emitKey, '1', 'NX', 'EX', ttl) == false then
  return 0
end

local seq = redis.call('INCR', seqKey)
local doc = cjson.decode(payloadJson)
doc['seq'] = seq
local frameJson = cjson.encode(doc)

redis.call('ZADD', eventsKey, seq, frameJson)
redis.call('PUBLISH', pubChannel, tostring(seq))
return seq
`;

export function wsSeqKey(workspace: string): string {
  return `ws:seq:${workspace}`;
}

export function wsEventsKey(workspace: string): string {
  return `ws:events:${workspace}`;
}

export function wsPubChannel(workspace: string): string {
  return `ws:pub:${workspace}`;
}

/**
 * Atomically deduplicates, assigns a monotonic workspace seq, appends to the
 * replay log, and notifies all connected replicas via Redis Pub/Sub.
 */
export async function emitWsEvent(
  workspace: string,
  dedupeKey: string,
  payload: WsEventPayload
): Promise<number> {
  const redis = getRedis();
  const emitKey = `ws:emit:${workspace}:${dedupeKey}`;
  const result = await redis.eval(
    EMIT_WS_EVENT_LUA,
    4,
    emitKey,
    wsSeqKey(workspace),
    wsEventsKey(workspace),
    wsPubChannel(workspace),
    '3600',
    JSON.stringify(payload)
  );
  return Number(result);
}
