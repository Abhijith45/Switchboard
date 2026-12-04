# Architectural Decisions & Chaos Invariants

> Status: **P0 Architecture Locked** (updated as phases complete and verified against `npm run check:full`).

## 1. What We Are Building (P0 Scope)
- **Stateless Express + TypeScript backend** (`scaffold/server/`) behind a load balancer (`PORT` from env, zero in-memory queues, locks, or shared timers).
- **MongoDB (standalone, no multi-doc transactions)** for durable conversations, inbound messages, and outbound outbox state.
- **Redis** for OIDC PKCE state, user sessions, per-workspace Pigeon rate limiting / outage cool-off, reset epoch fencing, and strictly ordered WebSocket event logs + Pub/Sub fan-out.
- **React + Vite UI** (`scaffold/web/`) for login, workspace switching, paginated inbox, ordered message timeline, atomic claim/close/reopen, reply composer, and live WS updates with `?after=<seq>` catch-up.
- **Focused `node:test` unit tests** covering webhook signature/timestamp verification, monotonic outbound status transitions, and inbound message ordering.

## 2. Explicit Cuts (P2) and Rationale
- **Elasticsearch search (`up:search`)**: Cut to stay well inside the 6 GB RAM ceiling and protect the 100-minute budget.
- **End-to-end encrypted private notes (`PROTOCOL.md`)**: Cut. Qualitative bonus only (0 automated points); client key distribution + WebCrypto threatens core chaos hardening time.
- **Paybox billing (`BONUS_BILLING.md`)**: Cut. Explicitly scored separately ("Last, if at all").

## 3. Data Model & Stateless Coordination Decisions
- **MongoDB Collections & Indexes (Standalone-Safe):**
  - `conversations`: `{ workspace, contact, status: 'open'|'closed', assignee: string|null, lastMessageAt, createdAt, updatedAt }`
    - Unique compound index `{ workspace: 1, contact: 1 }`
    - Inbox sort index `{ workspace: 1, lastMessageAt: -1 }`
  - `messages`: `{ workspace, contact, direction: 'inbound'|'outbound', messageId, clientRef, text, status, occurredAt, createdAt, leaseOwner, leaseUntil, nextAttemptAt, attempts, providerMessageId, lastError }`
    - Unique partial index `{ workspace: 1, messageId: 1 }` (`messageId` string) for inbound deduplication
    - Unique partial index `{ workspace: 1, clientRef: 1 }` (`clientRef` string) for outbound idempotency
    - Ordered timeline index `{ workspace: 1, contact: 1, occurredAt: 1, messageId: 1 }`
    - Outbox claim index `{ direction: 1, status: 1, nextAttemptAt: 1, leaseUntil: 1 }`
- **Redis Keys & TTLs:**
  - `oidc:state:<state>` (JSON `{ codeVerifier, nonce }`, TTL `300s`, consumed via `GETDEL`)
  - `sess:<sid>` (JSON `{ sub, name, email, workspaces }`, TTL `86400s`)
  - `sys:epoch` (integer incremented on `POST /__grader/reset` to fence stale in-flight worker writes)
  - `ws:seq:<ws>` (monotonic counter), `ws:events:<ws>` (ZSET scored by `seq`), `ws:emit:<ws>:<dedupeKey>` (`SET NX EX 3600`), `ws:pub:<ws>` (Pub/Sub notification)
  - `pigeon:rl:<ws>` (proactive token bucket: cap `6`, refill `3.5/s`, TTL `60s`) & `pigeon:cooloff:<ws>` (`PX` cool-off on `429`/`503`)

## 4. Chaos Failure-Mode Invariants & Fixes Locked
1. **Atomic Claim Race (`POST /__grader/claim`):** Two-step pattern—`ensureConversation` (`updateOne` `upsert: true`, ignore `E11000`), then `findOneAndUpdate({ workspace, contact, $or: [{ assignee: null }, { assignee: agent }] }, { $set: { assignee: agent } })` (`200` on match, `409` on `null`). Prevents `E11000` ambiguity when 6 agents race on a brand-new contact.
2. **Idempotent Reply (`POST /__grader/reply`):** Always `insertOne` outbound doc first; catch `E11000` on `(workspace, clientRef)` and still return `202`. Never `202` before durable Mongo write.
3. **Cross-Replica `429 Retry-After` & Outage Guard:** Proactive shared Redis Lua token bucket (`6` cap, `3.5/s` vs Pigeon's `8`/`4s`) + shared `pigeon:cooloff:<ws>` key (`Retry-After * 1000 + 300 ms` on `429`; exponential backoff `1s -> 2s -> 4s -> 5s` on `503`) checked *before* claiming a Mongo lease so replicas do not stampede during cool-off or hold DB leases while throttled.
4. **Slow-Accept (`12 s`) vs. Failover (`60 s`):** Send deterministic `Idempotency-Key: ${workspace}:${clientRef}` on every `POST /v1/messages`, use `14,000 ms` `AbortController` timeout, `16,000 ms` Mongo worker lease TTL, `500 ms` poll interval, and release owned leases on `SIGTERM`.
5. **Monotonic Outbound State Machine:** Never regress `delivered`/`failed` back to `sent` or `queued` (both on status webhooks and late `12 s` HTTP `200` responses) via Mongo status preconditions (`status: 'queued'` for `sent`; `status: { $in: ['queued', 'sent'] }` for `delivered`/`failed`).
6. **Raw-Body Webhook Verification (`POST /webhooks/pigeon`):** Mount `express.raw({ type: '*/*' })` before JSON parsing; verify HMAC-SHA256 + `|now - t| <= 300` (`401`) before `JSON.parse` (`400`), returning `2xx` for unknown event types, unknown workspaces, or unknown status `client_ref`s.
7. **Standalone MongoDB Crash Safety (No Transactions):**
   - Upsert `conversations` *before* `messages.insertOne`; `GET /__grader/snapshot` merges `contacts` from both collections so a crash mid-pair never hides a message or assignee.
   - Guard WS emission in a single Redis Lua script (`SET ws:emit:... NX` + `INCR` + `ZADD` + `PUBLISH`), invoked on both fresh inserts and `E11000` webhook retries, guaranteeing strictly rising `seq` and zero lost/duplicate WS frames across replicas.
   - Fence worker post-HTTP DB/Redis writes against `sys:epoch` captured before calling Pigeon so post-reset responses never pollute the next phase.
8. **Cross-Replica OIDC:** Always pass `config.oidc.redirectUri` (never `Host` header, which breaks when checked via `127.0.0.1`), store PKCE state in Redis, and refresh `/jwks` on unknown `kid`.
9. **Load-Balancer Keep-Alive & Burst Lock Contention:** Set `server.keepAliveTimeout = 65_000` (`> LB idle pool`) with `server.closeIdleConnections()` on shutdown so idle upstream sockets do not trigger `502 ECONNRESET` on the balancer; pre-warm MongoDB pool (`minPoolSize: 15`) and throttle same-contact `conversations` upserts (`ws:conv_touch:<ws>:<contact>`, `PX 500`, < Pigeon's 1.5 s retry) in parallel with `messages.insertOne`.

## 5. Known Limitations / Assumptions
- **Same-contact burst `lastMessageAt` precision:** During a sub-500 ms burst for the exact same contact, `conversations.lastMessageAt` is updated at most once per 500 ms (`ws:conv_touch`); `messages` still stores every exact `occurredAt` and `GET /__grader/snapshot` reconstructs `inbound` directly from `messages`.
- **Close/reopen UI sync:** Conversation `open`/`closed` toggles update synchronously via HTTP response without emitting a separate non-contract WebSocket event type.
- **MongoDB `ws:events` retention:** Replay log `ws:events:<ws>` is unbounded between resets (fine for test/MVP lifetimes; production would cap with `ZREMRANGEBYRANK`).
