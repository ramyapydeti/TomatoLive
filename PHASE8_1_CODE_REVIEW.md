# Phase 8.1 – Senior Engineering Code Review (`PHASE8_1_CODE_REVIEW.md`)

**Status:** Fixes applied for **H1**, **M1**, **L1**, and **L2**; re-verified cleanly.  
**Final Recommendation:** **`APPROVED FOR COMMIT`**

---

## Resolution Summary

| ID | Severity | Status | Root Cause | Fix Implemented |
| --- | --- | --- | --- | --- |
| **H1** | HIGH | **RESOLVED** | `markExhaustedOrdersReadyForRetry()` unconditionally overwrote `next_retry_at = clock_timestamp()` on every `DELIVERED`/`CANCELLED` transition, bypassing exponential backoff and burning retries rapidly under city load. | Removed `markExhaustedOrdersReadyForRetry()`. On post-commit capacity release (`src/modules/orders/orders.service.ts:414-424`), `retryExhaustedOrders()` runs directly and strictly enforces `next_retry_at <= clock_timestamp()` (`src/modules/dispatch/dispatch.service.ts:917-1002`). Future-scheduled backoff and `exhausted_retry_count` are never reset or accelerated. |
| **M1** | MEDIUM | **RESOLVED** | Stale prior-round `PENDING` rows in `dispatch_outbox` stayed `PENDING` after `retryExhaustedOrders()` bumped `dispatch_round`, causing wasted Redis Stream relay and `STALE_ROUND` skips. | Added a `superseded` data-modifying CTE inside `retryExhaustedOrders()` (`src/modules/dispatch/dispatch.service.ts:969-977`) that updates prior-round `PENDING` rows (`ob.dispatch_round < b.dispatch_round`) to existing allowed status `'FAILED'` and merges `{"superseded_by_round": b.dispatch_round}` into `payload`. Never deletes history or touches the current valid round; zero migrations needed. |
| **M2** | MEDIUM | **DEFERRED (RESOLVED BY H1)** | Starvation risk from `markExhaustedOrdersReadyForRetry()` accelerating `next_retry_at ASC`. | Removing unconditional acceleration eliminated the promotion starvation path; normal due retries follow `next_retry_at ASC, id ASC`. |
| **M3** | MEDIUM | **ACCEPTED LIMITATION** | Riders returning `ONLINE` via GPS ping do not trigger `retryExhaustedOrders()`. | Orders still recover on the next worker `retryTimer` tick (`DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS`, default 5 s) once backoff elapses. |
| **M4** | MEDIUM | **ACCEPTED LIMITATION** | Pre-existing Phase 4 `NOT EXISTS` permanently excludes riders with any prior offer row for the order (including transient `CANCELLED` capacity races). | Preserved intentionally to avoid changing Phase 4 offer-exclusion semantics. |
| **L1** | LOW | **RESOLVED** | Worker startup log omitted `retryIntervalMs`. | Added `retryIntervalMs` and `exhaustedRetryEnabled` to startup log in `src/modules/dispatch/dispatch.worker.ts:266-279` (no secrets logged). |
| **L2** | LOW | **RESOLVED** | Missing regression coverage for repeated capacity releases, `CANCELLED` release trigger, retry feature flag, and transient Redis relay failure. | Expanded `tests/integration/phase8_1.recovery.test.ts` to cover all requested cases (repeated `DELIVERED` + `CANCELLED` preserve `next_retry_at`, `CANCELLED` triggers due retry, `DISPATCH_EXHAUSTED_RETRY_ENABLED=false` disables retry, stale prior-round outbox row marked `FAILED` with `superseded_by_round`, transient `redis.xadd` failure preserves `PENDING` row and relays cleanly after recovery). |
| **L3** | LOW | **ACCEPTED PRE-EXISTING** | Pre-existing Phase 4 `relayPendingOutboxJobs()` holds a PG transaction open across `redis.xadd()` (`src/modules/dispatch/dispatch.service.ts:1046-1085`). | New Phase 8.1 functions perform **zero** Redis calls inside DB transactions. Left untouched per minimal-change rule. |
| **L4** | LOW | **ACCEPTED** | Minor whitespace formatting (`for (; ;)`) at `scripts/loadTest.ts:38`. | Cosmetic only. |

---

## Guarantees Preserved
- PostgreSQL strict row-lock order (`orders` → `dispatch_offers` → `riders`) unchanged.
- `FOR UPDATE OF o SKIP LOCKED` + `UNIQUE (order_id, dispatch_round)` + `uq_active_offer_per_order` unchanged.
- Rider capacity `CHECK (active_orders_count <= capacity)` unchanged.
- No Redis network calls inside new Phase 8.1 database transactions.
- No `.env` or `.env.example` modifications; no new dependencies; no new migrations.
- No Phase 8.2 or other enhancements started.

---

## Re-Verification Results (Real Output)
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS** (0 errors)
- `npm test`: **40 pass, 0 fail, 0 skipped** (31.5 s)
- `npm run test:concurrency`: **6 pass, 0 fail, 0 skipped** (8.4 s)
- `npm run test:load` (100 riders, 300 orders, capacity 2, 2 workers, **strict exponential backoff — no bypass**):
  - `orders_created: 300`, `offers_created: 301`, `offers_accepted: 300`, `orders_assigned: 300`, `orders_delivered: 300`, `orders_unassigned: 0`, `failed_operations: 0`
  - `max_concurrent_orders_per_rider_observed: 2`, **`duplicate_assignments: 0`**, **`capacity_violations: 0`**
  - `total_execution_ms: 25,834 ms` (~25.8 s; `16.01` orders/sec dispatched)

---

## Final Recommendation

**`APPROVED FOR COMMIT`**

All `CRITICAL` and `HIGH` findings are resolved, `M1` and `L1`/`L2` are fixed and tested, and all test/concurrency/load suites pass with zero regressions.
