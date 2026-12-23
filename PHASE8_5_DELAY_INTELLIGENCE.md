# Phase 8.5 – Smart Delivery Delay Intelligence (`PHASE8_5_DELAY_INTELLIGENCE.md`)

## 1. Architecture
Phase 8.5 adds deterministic, database-grounded delivery delay intelligence in [delayIntelligence.ts](src/modules/intelligence/delayIntelligence.ts) with **zero new tables**, **zero JSONB blobs**, and **zero extra writes** on order creation, status updates, or dispatch hot paths.

- **Pure classifier:** `classifyOrderDelay(input, options)` evaluates one order deterministically using PostgreSQL `clock_timestamp()` (`db_now`).
- **Customer support read path:** `getCustomerOrderDelayIntelligence(customerId, orderId)` enforces `o.customer_id = $2` in SQL and joins `payments`, `riders`, and the latest `dispatch_decisions` row in one query.
- **Admin aggregate read path:** `getAdminDelayIntelligence(windowHours)` executes compact PostgreSQL aggregate queries using the **exact same** `CASE` precedence rules and threshold parameters (verified equal against `classifyOrderDelay()` in integration tests).

## 2. Classification Rules & Precedence
Never invents an official SLA or promised delivery time (`promised_delivery_time_available: false` always). Missing, invalid, or future-skewed timestamps return `null` elapsed durations and never trigger false delays or negative durations.

| Priority | Reason | Required Database Evidence | Confidence |
| ---: | --- | --- | --- |
| 1 | `NONE` | `status IN ('DELIVERED', 'CANCELLED')` | `HIGH` |
| 2 | `PAYMENT_CONFIRMATION_DELAY` | `status = 'PLACED'`, `orders.payment_status = 'PENDING'`, `COALESCE(payments.status, orders.payment_status) = 'PENDING'`, elapsed `>= SUPPORT_PAYMENT_DELAY_MINUTES` (`10`) | `HIGH` |
| 3 | `RESTAURANT_PREPARATION_DELAY` | `status = 'ACCEPTED'`, `accepted_at` elapsed `>= SUPPORT_PREP_DELAY_MINUTES` (`25`) | `HIGH` |
| 4 | `DISPATCH_RETRY_DELAY` | `status = 'READY'`, unassigned, `dispatch_status = 'EXHAUSTED'`, `exhausted_retry_count > 0`, `next_retry_at IS NOT NULL` | `HIGH` |
| 5 | `NO_RIDER_AVAILABLE` | `status = 'READY'`, unassigned, `dispatch_status = 'EXHAUSTED'` (without active retry) | `HIGH` with `dispatch_decisions` exhaustion evidence; else `MEDIUM` |
| 6 | `RIDER_ASSIGNMENT_DELAY` | `status = 'READY'`, unassigned, not exhausted, `ready_at` elapsed `>= SUPPORT_ASSIGNMENT_DELAY_MINUTES` (`5`) | `MEDIUM` |
| 7 | `RIDER_PICKUP_DELAY` | `status = 'READY'`, assigned, `assigned_at` elapsed `>= SUPPORT_PICKUP_DELAY_MINUTES` (`10`) | `HIGH` |
| 8 | `RIDER_TRAVEL_DELAY` | `status = 'PICKED_UP'`, `picked_up_at` elapsed `>= SUPPORT_TRAVEL_DELAY_MINUTES` (`30`) | `MEDIUM` |
| 9 | `UNKNOWN` | Active order with `placed_at` elapsed `>=` combined thresholds (`70` min default) and no stage match / missing stage timestamp | `LOW` |
| 10 | `NONE` | Active order within all thresholds | `HIGH` |

- **Secondary warning (`location_stale`):** Computed independently for assigned active orders (`READY` / `PICKED_UP`) when `riders.last_location_at` is `NULL` or older than `SUPPORT_STALE_GPS_WARNING_SECONDS` (`180s`). Never masks `RIDER_PICKUP_DELAY` or `RIDER_TRAVEL_DELAY`.
- **`TRAFFIC_DELAY` is never emitted** (no live traffic feed exists); retained only in `support.tools.ts`'s `DelayReason` type union for TypeScript compatibility.

## 3. ETA Estimation & Limitations
Implemented in [geo.ts](src/common/utils/geo.ts) and [tracking.service.ts](src/modules/tracking/tracking.service.ts):
- **`READY` + assigned rider (two-leg):** `rider → restaurant + restaurant → customer` using Haversine straight-line distance at `ETA_AVG_SPEED_KMPH` (`25`), `method: 'haversine_straight_line_two_leg'`.
- **`PICKED_UP` (single-leg):** `rider → customer`, `method: 'haversine_straight_line'`.
- **Pre-assignment / not ready (`PLACED`, `ACCEPTED`, unassigned `READY`):** Returns `available: false` (`ORDER_NOT_READY` / `NO_RIDER_ASSIGNED`). Never fabricates an ETA.
- **Missing or stale GPS (`> SUPPORT_STALE_GPS_WARNING_SECONDS`):** `toolGetOrderEta()` returns `available: false` (`LOCATION_UNAVAILABLE` / `LOCATION_STALE`) with `location_age_seconds`.
- **Existing SSE `eta_update` payload:** Keys and contract preserved unchanged.
- **Limitations:** Does not reflect road routing, prep/pickup wait times, or live traffic congestion.

## 4. Customer Privacy Boundaries
- `POST /api/support/ask` and `POST /api/support/chat` keep JWT-derived `customer_id` SQL enforcement and preserve all existing `SupportChatResponse` keys.
- `classifyOrderDelay()` separates `customer_evidence` from `internal_evidence`. Customer-facing tools and responses **never** expose:
  - rider reliability scores
  - `dispatch_decisions.candidates` JSONB
  - internal rejection reasons (e.g., `ALL_CANDIDATES_EXCLUDED`)
  - `exhausted_retry_count` or `next_retry_at`
  - other customers' orders
- Provider `SYSTEM_INSTRUCTIONS` in [support.provider.ts](src/modules/support/support.provider.ts) explicitly forbid inventing traffic, SLAs, or exposing internal dispatch data.

## 5. Admin Intelligence API
Implemented in [admin.routes.ts](src/modules/admin/admin.routes.ts) and documented in [openapi.ts](src/docs/openapi.ts):

`GET /api/admin/intelligence/delays?window_hours=24`

- **Auth:** `requireAuth` + `requireRoles('ADMIN')` (`401` unauthenticated; `403` for `CUSTOMER`, `RESTAURANT`, `RIDER`).
- **Validation:** `window_hours` finite integer in `1..168` (default `24`; `400 INVALID_QUERY` otherwise).
- **Output (PII-free aggregates computed in PostgreSQL):**
  - `active_by_reason` (`reason`, `confidence`, `count`)
  - `stage_averages_minutes` (`placed_to_accepted`, `accepted_to_ready`, `ready_to_assigned`, `assigned_to_picked_up`, `picked_up_to_delivered`, excluding null/inverted timestamps)
  - `awaiting_rider_assignment` (`count`, `oldest_wait_minutes`)
  - `dispatch_exhaustion` (`active_exhausted_count`, `repeated_retry_count`, `terminal_exhausted_count`)
  - `stale_rider_location` (`assigned_active_orders`, `stale_count`, `stale_rate`)

## 6. Configuration
Added to [env.ts](src/config/env.ts) (no `.env` modifications needed):

| Env Variable | Default | Purpose |
| --- | --- | --- |
| `SUPPORT_PAYMENT_DELAY_MINUTES` | `10` | Unpaid `PLACED` threshold |
| `SUPPORT_PICKUP_DELAY_MINUTES` | `10` | Assigned `READY` pickup wait threshold |
| `SUPPORT_STALE_GPS_WARNING_SECONDS` | `180` | Telemetry staleness threshold for ETA & warnings |

Existing `SUPPORT_PREP_DELAY_MINUTES` (`25`), `SUPPORT_ASSIGNMENT_DELAY_MINUTES` (`5`), `SUPPORT_TRAVEL_DELAY_MINUTES` (`30`), and `RIDER_OFFLINE_AFTER_SECONDS` (`60`) are retained.

## 7. Migration & Indexes (`migrations/007_delay_intelligence_indexes.sql`)
Verified via `EXPLAIN ANALYZE` on `tomato_live_test` that neither active-order filtering nor bounded `placed_at` windowing was indexed in `001`–`006`:
- `idx_orders_active_delay ON orders (status, placed_at) WHERE status NOT IN ('DELIVERED', 'CANCELLED')`
- `idx_orders_placed_at ON orders (placed_at DESC)`

Applied idempotently on `tomato_live` (run 1 `APPLY/DONE`, run 2 `SKIP`) and `tomato_live_test` (run 1 `APPLY/DONE`, run 2 `SKIP`).

## 8. Verification Results
- `npm run migrate` (twice on `tomato_live` and `tomato_live_test`): **PASS** (idempotent)
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS** (0 errors)
- `npm test`: **83 / 83 PASS**, 0 fail, 0 skipped across 20 suites (`155,081.70 ms`)
  - Includes [delayIntelligence.test.ts](tests/unit/delayIntelligence.test.ts) (8 unit tests) and [phase8_5.delay.test.ts](tests/integration/phase8_5.delay.test.ts) (full end-to-end DB + SQL/TS parity + privacy + admin RBAC + inverted timestamp test).
  - Updated 1 assertion in [phase6.test.ts](tests/integration/phase6.test.ts#L247) to expect `haversine_straight_line_two_leg` for an assigned `READY` order (matching the Phase 8.5 two-leg ETA requirement).
- `npm run test:concurrency`: **6 / 6 PASS** (`18,732.67 ms`)
- `npm run test:load` (`weighted`, `100` riders, `300` orders, capacity `2`, `2` workers): **PASS** (`300/300` delivered, `300` offers, `0` dups, `0` capacity violations, `0` failed, `36,891 ms` total, `23,735 ms` dispatch, `12.64 ops/s`, `pg_p50: 1.01 ms`, `redis_p50: 45.9 ms`).

## 9. Known Limitations
- No contractual SLA / promised delivery time is stored.
- No live road routing or traffic integration exists (`TRAFFIC_DELAY` is never emitted).
- No historical GPS trajectory table exists; `location_stale` reflects ping age only.
- Docker Compose and live Gemini/OpenAI providers remain **UNTESTED** locally (Docker Desktop not installed; `AI_PROVIDER=fallback`).
