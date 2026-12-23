# Phase 8.1 – Automatic Failed Dispatch Recovery (`PHASE8_1_RECOVERY.md`)

## 1. Existing Limitation
In Phases 4–7, when `processDispatchJob()` found zero eligible riders (for example, all 100 capacity-2 riders holding 200 active orders), it set `orders.dispatch_status = 'EXHAUSTED'` and stopped. Orders remained stuck in `EXHAUSTED` unless manually re-queued by the simulator helper `requeueExhaustedOrders()` in `scripts/loadTest.ts`.

## 2. Recovery Architecture
Phase 8.1 replaces the simulator-only workaround with a production, outbox-driven recovery loop inside the existing background dispatch worker:

1. **Exhaustion scheduling (`processDispatchJob`):** When no eligible rider is available:
   - If `exhausted_retry_count < DISPATCH_EXHAUSTED_MAX_RETRIES` (default `5`), sets `next_retry_at = clock_timestamp() + backoffSeconds`.
   - Once `exhausted_retry_count >= maxRetries`, sets `next_retry_at = NULL` (terminal exhaustion — stops infinite retry loops).
2. **Capacity-release acceleration (`orders.service.ts`):** When a rider completes (`DELIVERED`) or cancels (`CANCELLED`) an assigned order, after the DB transaction commits, `markExhaustedOrdersReadyForRetry()` accelerates `next_retry_at = clock_timestamp()` for a bounded batch (`DISPATCH_EXHAUSTED_RETRY_BATCH_SIZE`, default `25`) of eligible `EXHAUSTED` orders. **No synchronous dispatch and no Redis calls occur inside the HTTP request or delivery transaction.**
3. **Background retry sweep (`dispatch.worker.ts`):** A dedicated `retryTimer` (`DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS`, default `5000 ms`) runs `retryExhaustedOrders()`, which touches **PostgreSQL only** (no Redis lock holds), claims due orders with `FOR UPDATE OF o SKIP LOCKED`, increments `dispatch_round` and `exhausted_retry_count`, resets `next_retry_at = NULL`, sets `dispatch_status = 'QUEUED'`, and inserts a `PENDING` row into `dispatch_outbox`.
4. **Outbox relay & dispatch worker:** Existing `relayPendingOutboxJobs()` publishes the retry row to Redis Streams (`dispatch:orders`), and existing workers process it with `XREADGROUP`, `XACK` after commit, and `XAUTOCLAIM` recovery.
5. **Simulator update:** Removed manual `requeueExhaustedOrders()` from `scripts/loadTest.ts` so `npm run test:load` exercises the real production recovery mechanism end to end.

## 3. Retry State Transitions
```text
READY + no riders  ──► EXHAUSTED (exhausted_retry_count < max) → next_retry_at = now + backoff
EXHAUSTED (due)    ──► retryExhaustedOrders() → QUEUED, dispatch_round+1, exhausted_retry_count+1, next_retry_at=NULL → dispatch_outbox PENDING
READY + offer made ──► OFFERED (next_retry_at = NULL)
EXHAUSTED (at max) ──► EXHAUSTED (next_retry_at = NULL; terminal, never auto-re-enqueued)
```

## 4. Exponential Backoff Formula & Configuration
```ts
backoffSeconds = Math.min(maxSeconds, Math.max(1, baseSeconds) * 2 ** Math.max(0, retryAttempt - 1))
```
Default configuration in [src/config/env.ts](src/config/env.ts) (no `.env` or `.env.example` changes required):

| Env Variable | Default | Meaning |
| --- | --- | --- |
| `DISPATCH_EXHAUSTED_RETRY_ENABLED` | `true` | Feature flag / instant rollback switch |
| `DISPATCH_EXHAUSTED_MAX_RETRIES` | `5` | Maximum automatic retry attempts per order |
| `DISPATCH_EXHAUSTED_BASE_BACKOFF_SECONDS` | `15` | First retry delay (15s → 30s → 60s → 120s → 240s) |
| `DISPATCH_EXHAUSTED_MAX_BACKOFF_SECONDS` | `300` | Maximum backoff cap (5 min) |
| `DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS` | `5000` | Worker sweep interval |
| `DISPATCH_EXHAUSTED_RETRY_BATCH_SIZE` | `25` | Bounded batch size per sweep / release trigger |

## 5. Database Migration (`migrations/004_dispatch_intelligence.sql`)
- Adds `orders.exhausted_retry_count INT NOT NULL DEFAULT 0 CHECK (exhausted_retry_count >= 0)`
- Adds `orders.next_retry_at TIMESTAMPTZ NULL`
- Adds partial index `idx_orders_exhausted_retry ON orders (next_retry_at, id) WHERE status = 'READY' AND assigned_rider_id IS NULL AND dispatch_status = 'EXHAUSTED' AND next_retry_at IS NOT NULL`
- Idempotent (`IF NOT EXISTS`); verified twice on `tomato_live` (`SKIP` on run 2) and applied on `tomato_live_test`.

## 6. Concurrency & Failure Recovery Guarantees
- **Multiple recovery workers:** `FOR UPDATE OF o SKIP LOCKED` + `dispatch_status = 'EXHAUSTED'` + `UNIQUE (order_id, dispatch_round)` guarantee each due order is re-enqueued **once**.
- **Stale outbox guard fix:** During testing, checking `ob.status = 'PENDING'` across all rounds blocked retry if a prior round's outbox row had not been marked `PUBLISHED`. Fixed to `ob.dispatch_round > o.dispatch_round AND ob.status = 'PENDING'`.
- **No Redis calls under DB locks:** `retryExhaustedOrders()` and `markExhaustedOrdersReadyForRetry()` write only PostgreSQL.
- **Worker crash / Redis outage:** Committed retry rows sit safely in `dispatch_outbox` until Redis returns; unacked stream messages are reclaimed by `XAUTOCLAIM` and processed idempotently.
- **Duplicate capacity release:** Repeated `markExhaustedOrdersReadyForRetry()` calls only set `next_retry_at = clock_timestamp()` and never create outbox rows.
- **Strict existing invariants preserved:** `orders` → `dispatch_offers` → `riders` lock order, `clock_timestamp()` expiry check, `uq_active_offer_per_order`, and rider capacity `CHECK` are untouched.

## 7. Real Verification Results
- `npm run migrate` (twice on `tomato_live` + once on `tomato_live_test`): **PASS** (idempotent)
- `npm run typecheck` & `npm run build`: **PASS** (0 errors)
- `npm test`: **39 / 39 PASS** (includes 2 new backoff unit tests + 3 new Phase 8.1 integration tests)
- `npm run test:concurrency`: **6 / 6 PASS**
- `npm run test:load` (100 riders, 300 orders, capacity 2, 2 workers, **production auto-recovery with no manual simulator retry**):
  - `orders_created: 300`, `offers_created: 301`, `offers_accepted: 300`, `orders_assigned: 300`, `orders_delivered: 300`, `orders_unassigned: 0`, `failed_operations: 0`
  - `duplicate_assignments: 0`, `capacity_violations: 0`, `max_concurrent_orders_per_rider_observed: 2`
  - `total_execution_ms: 26648 ms` (~26.6 s)

## 8. Known Limitations
- Riders who previously received any offer for an order (including transient `CANCELLED` capacity races) remain excluded by Phase 4's existing `NOT EXISTS` filter; only `EXHAUSTED` orders caused by zero un-tried eligible riders benefit immediately without altering offer-exclusion semantics.
- Missing-restaurant exhaustion (`RESTAURANT_NOT_FOUND`) sets `next_retry_at = NULL` intentionally to avoid retrying permanently invalid orders.
- Docker Compose remains untested (Docker Desktop not installed locally).
- No other enhancements from `ENHANCEMENT_AUDIT.md` (reliability scoring, weighted ranking, explainable decisions, extended delay intelligence) were started in this phase.
