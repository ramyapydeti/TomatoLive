# Phase 8.3 – Intelligent Weighted Rider Dispatch Engine (`PHASE8_3_WEIGHTED_DISPATCH.md`)

## 1. Previous Nearest-Rider Behavior
Before Phase 8.3, `findEligibleCandidates()` in [dispatch.service.ts](src/modules/dispatch/dispatch.service.ts) queried Redis GEO across expanding radii (`3 → 6 → 12 km`, `COUNT 50`), filtered out ineligible riders in PostgreSQL, and sorted solely by:
1. Shortest `distance_meters`
2. Lowest `active_orders_count`
3. Lexicographic `rider_id`

That ignored rider offer acceptance/delivery reliability, pending unaccepted offers in workload headroom, GPS freshness within the 60-second window, and recent assignment fairness.

## 2. Weighted Ranking Design & Effective Weights (M1)
Phase 8.3 introduces a pure, deterministic ranker in [riderScoring.ts](src/modules/dispatch/riderScoring.ts) that runs **only over already-eligible riders**, controlled by `DISPATCH_ALGORITHM=weighted|distance` (default `weighted`).

All component scores and `overall_score` lie strictly in **`[0, 1]`** (rounded to 6 decimal places):

```text
overall_score =
  w_distance      * distance_score
+ w_reliability   * reliability_score
+ w_workload      * workload_score
+ w_gps_freshness * gps_freshness_score
+ w_fairness      * fairness_score
```

### Component Definitions & Configured Weights
| Component | Default Weight | Formula | Notes |
| --- | --- | --- | --- |
| **Distance** | `0.35` | `clamp01(1 - distance_meters / (radiusKm * 1000))` | Pickup proximity. `radius_km` is preserved on every `RankedCandidate` (L3). |
| **Reliability** | `0.30` | `clamp01(reliability_score_100 / 100)` (Phase 8.2) | Unified Bayesian score (`0.45*A + 0.25*C + 0.15*G + 0.15*W_active_only`). |
| **Workload** | `0.20` | `clamp01((capacity - (active_orders_count + pending_offers_count)) / capacity)` | Accounts for both active orders and live `PENDING` offers (`0` if `capacity <= 0`). |
| **GPS Freshness** | `0.10` | `1.0` if age `<= 5s`; linear decay to `0.0` at `RIDER_OFFLINE_AFTER_SECONDS` (`60s`) | Evaluated against PostgreSQL `clock_timestamp()` (`dbNow`) (L2). |
| **Fairness** | `0.05` | `clamp01(1 / (1 + recent_assigned_count))` over `DISPATCH_FAIRNESS_WINDOW_MINUTES` (`60` min) | Counts **non-cancelled** orders only (`status <> 'CANCELLED'`) (M2). |

### Actual Effective Signal Weights (M1 Transparency)
Because Phase 8.2's unified `reliability_score` already embeds `0.15 * gps_freshness` and `0.15 * workload` (active orders only, excluding pending offers), the **actual effective contribution** of each underlying signal under default weights is:

| Underlying Signal | Effective Weight | Derivation |
| --- | ---: | --- |
| Distance | `35.0%` | `0.35` |
| Workload (active + pending blend) | `24.5%` | `0.20` (active+pending) + `0.30 * 0.15` (active-only in Phase 8.2) |
| GPS Freshness | `14.5%` | `0.10` + `0.30 * 0.15` (in Phase 8.2) |
| Offer Acceptance Reliability (`A`) | `13.5%` | `0.30 * 0.45` |
| Delivery Completion Reliability (`C`) | `7.5%` | `0.30 * 0.25` |
| Fairness (non-cancelled 60-min count) | `5.0%` | `0.05` |

### Weight Validation & Configuration (L1)
Configured via [env.ts](src/config/env.ts) (no `.env` or `.env.example` edits required). All five weights require `.finite().min(0)` at startup:

| Env Variable | Default | Purpose |
| --- | --- | --- |
| `DISPATCH_ALGORITHM` | `weighted` | Rollback toggle (`distance` restores legacy selection immediately) |
| `DISPATCH_WEIGHT_DISTANCE` | `0.35` | Distance component weight |
| `DISPATCH_WEIGHT_RELIABILITY` | `0.3` | Reliability component weight |
| `DISPATCH_WEIGHT_WORKLOAD` | `0.2` | Workload component weight |
| `DISPATCH_WEIGHT_GPS` | `0.1` | GPS freshness component weight |
| `DISPATCH_WEIGHT_FAIRNESS` | `0.05` | Fairness component weight |
| `DISPATCH_FAIRNESS_WINDOW_MINUTES` | `60` | Lookback window for recent non-cancelled assignments |

`normalizeDispatchWeights()` ensures weights are finite, non-negative, and sum to `1.0`. If any weight is negative, `NaN`/`Infinity`, or all weights sum to `0`, it safely falls back to `DEFAULT_DISPATCH_WEIGHTS`.

## 3. Hard Eligibility Pipeline (Unchanged)
Weighted ranking never overrides hard eligibility rules. `findEligibleCandidates()` enforces every constraint **first**:
1. Redis GEO radius search expanding `3 km → 6 km → 12 km` (`COUNT 50`).
2. `riders.status = 'ONLINE'`
3. `last_lat IS NOT NULL AND last_lng IS NOT NULL`
4. `last_location_at > clock_timestamp() - make_interval(secs => RIDER_OFFLINE_AFTER_SECONDS)` (default `60s`)
5. `active_orders_count + pending_offers_count < capacity` (only `PENDING` offers with `expires_at > clock_timestamp()`)
6. `NOT EXISTS` prior offer for `(order_id, rider_id)`

## 4. Transaction Architecture & Connection Safety (H1, M3)
`processDispatchJob()` now executes in three clean stages:
1. **Unlocked pre-check:** Reads order/restaurant context and checks for any existing active offer via `pool.query()`. Stale, completed, or already-offered jobs exit immediately without calling Redis or taking row locks.
2. **Unlocked discovery & scoring (outside any PostgreSQL transaction):** Calls Redis GEO (`findNearbyGeoRiders()`), runs hard eligibility filtering, and—only in `weighted` mode when `eligibleGeo.length > 1`—executes **one** batched SQL query (`getDispatchScoringMetrics()`) on the shared `pool`.
   - **Zero Redis calls occur inside any PostgreSQL transaction (M3).**
   - **Zero second pool connection checkout occurs inside any open transaction (H1).**
   - `getRiderReliabilityScores()` and `getDispatchScoringMetrics()` both accept an optional `client?: Queryable` (`Pool | PoolClient`) so transactional callers reuse their checked-out client safely.
3. **Short locked PostgreSQL transaction (`orders` → `dispatch_offers` → `riders`):** Re-locks the order, checks active offers `FOR UPDATE`, locks each ranked candidate `FOR UPDATE`, and **revalidates all invariants** (`status = 'READY'`, unassigned, matching `dispatch_round`, `ONLINE`, fresh GPS via `clock_timestamp()`, `NOT already_offered`, and `active_orders_count + pending_count < capacity`) before inserting the `PENDING` offer.

Existing partial unique index `uq_active_offer_per_order`, `clock_timestamp()` offer expiry checks, capacity `CHECK` constraints, idempotency, and Phase 8.1 `EXHAUSTED` recovery remain intact.

## 5. Combined Scoring Query & Indexes (H2)
`getDispatchScoringMetrics()` in [riderReliability.ts](src/modules/dispatch/riderReliability.ts) combines Phase 8.2 reliability stats, Phase 8.3 non-cancelled fairness counts (`status <> 'CANCELLED'`), and `clock_timestamp() AS db_now` into **one single SQL query** (scanning `orders` once instead of twice).

Phase 8.2's `getRiderReliabilityScores()` delegates directly to it with zero semantic change to Bayesian smoothing, cancellation exclusions, in-flight order handling, `sample_size`, or `confidence`.

### Migration `migrations/005_dispatch_scoring_indexes.sql`
Verified non-overlapping with `002`–`004`:
- `idx_dispatch_offers_rider_status_created` on `dispatch_offers (rider_id, status, created_at DESC) WHERE status IN ('ACCEPTED', 'REJECTED', 'EXPIRED')` — matches `dedup_offers` CTE.
- `idx_orders_rider_created_at` on `orders (assigned_rider_id, created_at DESC) WHERE assigned_rider_id IS NOT NULL` — matches combined `order_stats` 30-day lookback.
- `idx_orders_rider_assigned_at` on `orders (assigned_rider_id, assigned_at DESC) WHERE assigned_rider_id IS NOT NULL AND assigned_at IS NOT NULL AND status <> 'CANCELLED'` — covers standalone fairness lookups with an `Index Only Scan`.

Verified idempotent on `tomato_live` (run 1 applied, run 2 `SKIP`) and applied on `tomato_live_test`.

### Query Plan Validation (`tomato_live_test`, 100 riders / 300 orders / 300 offers, batch = 50)
- Combined `getDispatchScoringMetrics()` latency (30 runs): `avg: 5.128 ms`, `p50: 4.796 ms`, `p95: 5.814 ms`, `max: 14.352 ms` (eliminated the prior `207.796 ms` double-checkout spike).
- Default planner at 300 rows naturally prefers `Seq Scan` (`exec: 0.767 ms`).
- With `SET LOCAL enable_seqscan = off` (verifying production-scale index match):
  - `dedup_offers` → `Bitmap Index Scan on idx_dispatch_offers_rider_status_created` (`shared hit=1 read=3`)
  - `order_stats` → `Bitmap Index Scan on idx_orders_rider_created_at` (`shared hit=1 read=3`)
  - Standalone fairness query → `Index Only Scan using idx_orders_rider_assigned_at` (`0.346 ms`)

## 6. Deterministic Tie-Breaking
`rankEligibleCandidates()` sorts candidates using:
1. Higher `overall_score` (`|diff| > 1e-9`)
2. Higher `reliability_score` (`|diff| > 1e-9`)
3. Shorter `distance_meters` (`|diff| > 1e-6`)
4. Lexicographic `rider_id` ascending

## 7. Paired Load Test Comparison (Identical Config)
Executed `npm run test:load` back-to-back (`100` riders, `10` restaurants, `50` customers, `300` orders, `rider_capacity: 2`, `2` workers, `http_concurrency: 10`):

| Metric | `weighted` (post-fix) | `distance` (post-fix) | Notes |
| --- | ---: | ---: | --- |
| `orders_created` / `offers_created` / `orders_delivered` | `300 / 300 / 300` | `300 / 300 / 300` | 100% completion |
| `offers_expired` / `orders_unassigned` / `failed_operations` | `0 / 0 / 0` | `0 / 0 / 0` | Zero failures |
| `duplicate_assignments` / `capacity_violations` / `max_load` | `0 / 0 / 2` | `0 / 0 / 2` | Invariants preserved |
| `total_execution_ms` | `37053` | `45976` | External WAN/host variance dominates |
| `order_pipeline_window_ms` | `6904` | `9390` | |
| `async_dispatch_window_ms` | `25511` | `28452` | |
| `orders_per_sec_dispatched` | `11.76` | `10.54` | |
| `order_create` p50 / `READY` p50 / `accept` p50 (ms) | `33.94 / 73.73 / 180.71` | `24.25 / 64.9 / 195.74` | |
| `postgres_query` p50 / `redis_operation` p50 (ms) | `1.18 / 49` | `1.16 / 45.2` | External Redis Cloud RTT |
| `async_dispatch_latency_ms` avg / p95 offer (ms) | `13176.86 / 23906.37` | `13150.28 / 26505.58` | Virtually identical avg offer latency |

> **Honest Assessment:** Multi-second variance between runs on shared Windows + external Redis Cloud (`~45–51 ms` RTT) prevents claiming a speedup from any single pair. Across all controlled runs (`distance` and `weighted`), both modes show comparable dispatch throughput, `100%` completion (`300/300`), and zero invariant violations. Earlier pre-remediation `distance` baseline (`25.8 s` in Phase 8.1) reflected lower Redis Cloud RTT (`42.76 ms`) and PG baseline (`0.75 ms`), not a weighted-ranking regression.

## 8. Verification Results (Real Output)
- `npm run migrate`: **PASS** (`005` applied on `tomato_live`, skipped on rerun, applied on `tomato_live_test`)
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS** (0 errors)
- `npm test`: **61 pass, 0 fail, 0 skipped** across 16 suites (`135014.67 ms`), including:
  - 7 unit tests in [riderScoring.test.ts](tests/unit/riderScoring.test.ts) (including `radius_km` check)
  - 6 integration tests in [phase8_3.weighted.test.ts](tests/integration/phase8_3.weighted.test.ts) (weighted vs distance + rollback bypass, previous-offer exclusion, live pending-offer workload, fairness + `CANCELLED` exclusion, single-candidate query bypass, `PoolClient` reuse with 0 `pool.query` calls)
- `npm run test:concurrency`: **6 pass, 0 fail, 0 skipped** (`26759.60 ms`)
- `npm run test:load`: **PASS** in both `weighted` (`37053 ms`) and `distance` (`45976 ms`) modes

## 9. Limitations & Untested Environments
- **No public API changes:** All existing REST endpoints and SSE/AI JSON shapes remain unchanged.
- **Standalone `idx_orders_rider_assigned_at`:** Currently unused by the combined `order_stats` query (which uses `idx_orders_rider_created_at`), retained intentionally to support standalone fairness/audit queries at production scale.
- **Multi-run local-Redis benchmark:** Not yet run locally because Docker Desktop is not installed locally; Docker Compose and live Gemini/OpenAI providers (`AI_PROVIDER=fallback`) remain **UNTESTED**.

## 10. Phase 8.4 Handoff
Phase 8.4 (Explainable Dispatch Decisions) can consume `RankedCandidate[]` returned by `rankEligibleCandidates()` directly — capturing the chosen rider, rejected candidates, component scores, effective normalized weights, and `radius_km` — without duplicating ranking logic or altering eligibility rules.
