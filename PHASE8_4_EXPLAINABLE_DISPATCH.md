# Phase 8.4 – Explainable Dispatch Decisions & Admin Audit API (`PHASE8_4_EXPLAINABLE_DISPATCH.md`)

## 1. Objective
Phase 8.4 makes every real dispatch attempt auditable by atomically persisting **why** a rider was selected, **why** other eligible candidates ranked lower, **why** nearby riders were excluded before ranking, **why** any candidate failed transaction-time revalidation, and **why** an order exhausted without an offer — without altering existing dispatch ranking semantics, lock ordering, or public API shapes.

## 2. Database Schema & Indexes (`migrations/006_dispatch_decisions.sql`)
One compact row per `(order_id, dispatch_round)` with a capped `candidates` JSONB array:

- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `order_id UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT`
- `dispatch_round INT NOT NULL CHECK (dispatch_round >= 0)`
- `selected_rider_id UUID NULL REFERENCES riders(id) ON DELETE RESTRICT`
- `offer_id UUID NULL REFERENCES dispatch_offers(id) ON DELETE RESTRICT`
- `algorithm TEXT NOT NULL CHECK (algorithm IN ('weighted', 'distance'))`
- `algorithm_version TEXT NOT NULL CHECK (char_length(algorithm_version) > 0)`
- `search_radius_km DOUBLE PRECISION NULL CHECK (search_radius_km IS NULL OR search_radius_km > 0)`
- `weights JSONB NULL` (normalized weights snapshot in `weighted` mode; `NULL` when `distance` or `scoring_skipped = true`)
- `candidate_count INT NOT NULL DEFAULT 0`
- `eligible_count INT NOT NULL DEFAULT 0`
- `excluded_count INT NOT NULL DEFAULT 0`
- `candidates_truncated BOOLEAN NOT NULL DEFAULT FALSE`
- `scoring_skipped BOOLEAN NOT NULL DEFAULT FALSE`
- `decision_reason TEXT NOT NULL`
- `candidates JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(candidates) = 'array')`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()`

**Constraints & Indexes:**
- `uq_dispatch_decisions_order_round UNIQUE (order_id, dispatch_round)` — guarantees at most one decision per dispatch round and directly serves `WHERE order_id = $1 ORDER BY dispatch_round DESC` (no redundant `(order_id)` index).
- `chk_dispatch_decisions_offer_requires_rider CHECK (offer_id IS NULL OR selected_rider_id IS NOT NULL)`.
- `idx_dispatch_decisions_created_at ON dispatch_decisions (created_at)` — supports bounded retention pruning.
- **No GIN index** on `candidates` JSONB to avoid unnecessary write amplification at 50k orders/day.
- **Foreign-key deletion policy (`ON DELETE RESTRICT`):** Ordinary deletes on `orders`, `riders`, or `dispatch_offers` cannot silently erase dispatch audit history. Aged decisions must be pruned first via bounded retention before archival parent deletion. Test cleanup uses `TRUNCATE ... CASCADE`, which remains fully compatible.

## 3. Candidate Explanation Structure (Zero PII)
Each entry inside `candidates` JSONB contains only rider UUIDs, numerical metrics, outcomes, and machine-readable reason codes — **never** names, emails, phones, tokens, or raw GPS coordinate histories:

```json
{
  "rider_id": "uuid",
  "outcome": "SELECTED | NOT_SELECTED | REVALIDATION_FAILED | EXCLUDED",
  "reason": "RANKED_FIRST | RANKED_LOWER | RANKED_LOWER_BY_DISTANCE | SELECTED_SINGLE_ELIGIBLE | SELECTED_NEAREST_ELIGIBLE | REVALIDATION_* | EXCLUDED_*",
  "rank": 1,
  "distance_meters": 542.3,
  "distance_score": 0.819233,
  "reliability_score": 0.9125,
  "workload_score": 1.0,
  "gps_freshness_score": 1.0,
  "fairness_score": 1.0,
  "overall_score": 0.892482
}
```

- **No fabricated scores:** Unavailable score fields are always `null` for `distance` mode, single-candidate fast path (`scoring_skipped = true`), and `EXCLUDED` riders.
- **Deterministic exclusion precedence (SQL `CASE`):**
  1. `EXCLUDED_ALREADY_OFFERED`
  2. `EXCLUDED_OFFLINE`
  3. `EXCLUDED_NO_LOCATION`
  4. `EXCLUDED_STALE_GPS`
  5. `EXCLUDED_CAPACITY_FULL`
- **Transaction-time revalidation failure reasons:** `REVALIDATION_RIDER_NOT_FOUND`, `REVALIDATION_ALREADY_OFFERED`, `REVALIDATION_OFFLINE`, `REVALIDATION_STALE_GPS`, `REVALIDATION_CAPACITY_FULL`.
- **Search radius reporting:** For successful dispatches, `search_radius_km` is the exact ring that yielded eligible candidates. When all rings exhaust with zero eligible riders, `search_radius_km` is the **widest non-empty ring** where Redis returned riders (or `null` when zero GEO hits occurred across all rings).
- **Top-N truncation priority (`DISPATCH_DECISION_MAX_CANDIDATES`, default `20`):**
  1. `SELECTED` candidate (original rank preserved)
  2. `REVALIDATION_FAILED` candidates (original rank order)
  3. Remaining `NOT_SELECTED` eligible candidates (original rank order)
  4. `EXCLUDED` candidates (distance ascending)
  Sets `candidates_truncated = true` whenever any entry is omitted while preserving accurate `candidate_count`, `eligible_count`, and `excluded_count`.

## 4. Algorithm Versioning
Defined in [riderScoring.ts](src/modules/dispatch/riderScoring.ts):
- `weighted-v1` (effective normalized weights snapshot saved in `weights` JSONB unless `scoring_skipped = true`)
- `distance-v1` (`weights = null`, component scores `null`)

Existing ranking formulas and tie-breaking are completely unchanged.

## 5. Transactional & Concurrency Guarantees
Implemented in [dispatchDecisions.ts](src/modules/dispatch/dispatchDecisions.ts) and [dispatch.service.ts](src/modules/dispatch/dispatch.service.ts):
- **Atomic offer + decision commit:** When `DISPATCH_DECISIONS_ENABLED=true`, inserting `dispatch_offers`, updating `orders.dispatch_status = 'OFFERED'`, and inserting `dispatch_decisions` all occur inside the exact same PostgreSQL transaction (`orders → dispatch_offers → riders`). If decision insertion fails, the error propagates and rolls back the entire transaction — zero unaudited offers.
- **Exhausted attempts:** `RESTAURANT_NOT_FOUND`, `NO_RIDERS_IN_RADIUS`, `ALL_CANDIDATES_EXCLUDED`, and `ALL_CANDIDATES_FAILED_REVALIDATION` persist inside the same transaction as `markOrderExhaustedWithBackoff()` with `selected_rider_id = null` and `offer_id = null`.
- **Skipped jobs never audited:** `ORDER_NOT_FOUND`, `ALREADY_ASSIGNED`, `STALE_ROUND`, `ACTIVE_OFFER_EXISTS`, duplicate stream deliveries, and `23505` races never write decision rows.
- **Idempotency & retry rounds:** `UNIQUE (order_id, dispatch_round)` + `ON CONFLICT (order_id, dispatch_round) DO NOTHING` protect against duplicate replays; Phase 8.1 retry rounds advance `dispatch_round` and store independent audit rows without overwriting prior rounds.
- **No Redis inside transactions & no extra pool checkout:** Unlocked pre-check → unlocked GEO/eligibility/scoring → short locked revalidation/insert transaction.

## 6. Admin-Only Audit API & Authorization
Implemented in [admin.routes.ts](src/modules/admin/admin.routes.ts), mounted at `/api/admin` in [app.ts](src/app.ts), and documented in [openapi.ts](src/docs/openapi.ts):

`GET /api/admin/orders/:orderId/dispatch-decisions?limit=20&before_round=5`

- **Auth:** `requireAuth` + `requireRoles('ADMIN')` (`401` unauthenticated; `403` for `CUSTOMER`, `RESTAURANT`, `RIDER`).
- **Validation:** UUID check (`400 INVALID_ID`), `limit` in `[1, 50]` (default `20`), optional `before_round >= 0` (`400 INVALID_QUERY`).
- **Responses:** `404 ORDER_NOT_FOUND` for unknown orders; `200` with `{ order_id, decisions: [], pagination: { limit, next_before_round, has_more } }` for existing orders with no recorded decisions.
- **Pagination:** Deterministic descending `dispatch_round` cursor pagination.

## 7. Feature Flag & Configuration
Added to [env.ts](src/config/env.ts) (no `.env` / `.env.example` modifications needed):

| Env Variable | Default | Bounds | Purpose |
| --- | --- | --- | --- |
| `DISPATCH_DECISIONS_ENABLED` | `true` | boolean | Master switch; `false` skips decision inserts completely |
| `DISPATCH_DECISION_MAX_CANDIDATES` | `20` | `1..100` (finite int) | Top-N cap for `candidates` JSONB |
| `DISPATCH_DECISION_RETENTION_DAYS` | `30` | `1..3650` (finite int) | Default TTL for retention pruning |

## 8. Bounded Retention Operation
`pruneExpiredDispatchDecisions({ retentionDays, batchSize })` in [dispatchDecisions.ts](src/modules/dispatch/dispatchDecisions.ts) executes one bounded delete per call (`batchSize` clamped `1..5000`, default `1000`):

```sql
DELETE FROM dispatch_decisions
WHERE id IN (
  SELECT id
  FROM dispatch_decisions
  WHERE created_at < clock_timestamp() - make_interval(days => $1)
  ORDER BY created_at ASC
  LIMIT $2
);
```

No unbounded background cleanup loop is added inside the dispatch worker. Run operationally via a scheduled job or cron calling `pruneExpiredDispatchDecisions()` in controlled intervals until `0` rows are deleted.

## 9. Verification Results
- **Migrations (`006_dispatch_decisions.sql`):** Applied on `tomato_live` (run 1 `APPLY/DONE`, run 2 `SKIP`), applied on `tomato_live_test` (run 1 `APPLY/DONE`, run 2 `SKIP`).
- **`npm run typecheck` & `npm run build`:** **PASS** (0 errors).
- **Unit & Integration Tests:** **74 / 74 PASS** across 18 suites (`tests/unit/dispatchDecisions.test.ts` 5/5 + `tests/integration/phase8_4.decisions.test.ts` 8/8 + all existing Phase 2–8.3 suites passing).
  - Covers weighted persistence, distance mode, single-candidate skipped scoring, top-20 truncation priority, zero PII keys, exclusion precedence, no riders / all excluded / restaurant not found, revalidation failure fallback, rollback atomicity via trigger, 10 concurrent dispatch attempts, retry rounds, feature flag disabled, `ON DELETE RESTRICT`, admin RBAC (401/403/400/404/200), cursor pagination, and bounded retention.
- **`npm run test:concurrency`:** **6 / 6 PASS** (`13.50 s`).
- **Load Tests (`100` riders, `300` orders, capacity `2`, `2` workers):**
  - `weighted`: `300/300` delivered, `300` offers, `0` dups, `0` capacity violations, `0` failed ops, `38,660 ms` total (`25,804 ms` dispatch, `11.63 ops/s`, `redis_p50: 48.15 ms`, `avg_offer_ms: 12,831.45 ms`).
  - `distance`: `300/300` delivered, `300` offers, `0` dups, `0` capacity violations, `0` failed ops, `32,183 ms` total (`22,123 ms` dispatch, `13.56 ops/s`, `redis_p50: 47.72 ms`, `avg_offer_ms: 10,573.74 ms`).
  - *Note:* Single paired runs on external Redis Cloud show multi-second variance; do not claim performance superiority from a single pair.

## 10. Known Limitations
- Because `ON DELETE RESTRICT` protects audit history, archiving/deleting old parent `orders` or `riders` requires running `pruneExpiredDispatchDecisions()` first.
- No automated retention scheduler runs inside the worker process (by design, to avoid background write contention).
- Only the top `N` (default `20`) candidates are persisted inside `candidates` JSONB; full counts remain accurate in `candidate_count`, `eligible_count`, `excluded_count`, and `candidates_truncated`.
- Docker Compose and live Gemini/OpenAI providers remain **UNTESTED** locally (Docker Desktop not installed; `AI_PROVIDER=fallback`).
