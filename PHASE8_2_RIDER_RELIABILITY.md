# Phase 8.2 – Rider Reliability Scoring (`PHASE8_2_RIDER_RELIABILITY.md`)

## 1. Purpose
Pure distance-only dispatch treats a rider who ignores or expires most offers identically to a consistently responsive, reliable rider with fresh GPS and low active workload. Phase 8.2 builds a **standalone, deterministic, transparent, and fair** rider reliability scoring module ready for Phase 8.3 (weighted dispatch ranking) — **without** modifying which rider the existing dispatch engine selects today.

## 2. Scoring Formula
Final score is strictly clamped to **`[0, 100]`** (rounded to 2 decimals):

```text
score = 100 * (0.45 * A + 0.25 * C + 0.15 * G + 0.15 * W)
```

Weights are defensively normalized so custom weight configs always sum to `1.0`.

| Component | Weight | Justification |
| --- | --- | --- |
| **Offer Acceptance Reliability (`A`)** | `0.45` | Strongest predictor that an offered order will be accepted promptly rather than timing out for 30s. |
| **Delivery Completion Reliability (`C`)** | `0.25` | Captures follow-through on accepted orders while excluding customer/restaurant cancellations and normal in-flight orders. |
| **GPS Freshness (`G`)** | `0.15` | Rewards live telemetry (`1.0` at `<= 5s`, linear decay to `0.0` at `60s`). |
| **Workload Headroom (`W`)** | `0.15` | `(capacity - active_orders_count) / capacity`, favoring less-loaded riders without overriding hard capacity limits. |

## 3. Bayesian Smoothing (Fairness for New & Low-Sample Riders)
Historical factors (`A` and `C`) use Beta-Binomial Bayesian smoothing with configurable defaults:
- **Prior reliability (`p`):** `0.80`
- **Prior strength (`K`):** `10` pseudo-observations

```text
A = (accepted + K * p) / (accepted + rejected + expired + K)
C = (delivered + K * p) / (delivered + stale_unfinished + K)
```

- A **new rider** (`0` offers, `0` deliveries, fresh GPS, `0` active orders) receives neutral historical scores (`0.80`) and overall score **`86.0 / 100`** with `LOW` confidence — never `0` and never starved.
- A single rejected offer only nudges `A` from `0.80` to `0.7273` (`8 / 11`), avoiding noisy swings on small samples.
- As real events accumulate (`sample_size >= 20`), historical outcomes dominate the prior.

## 4. Confidence Calculation
```text
sample_size = accepted + rejected + expired + delivered + stale_unfinished
confidence  = sample_size / (sample_size + K)   // smooth value in [0, 1)
```

| Tier | Rule |
| --- | --- |
| `LOW` | `sample_size < 5` |
| `MEDIUM` | `5 <= sample_size < 20` |
| `HIGH` | `sample_size >= 20` |

## 5. Fairness & Cancellation Handling
- **Cancelled offers (`dispatch_offers.status = 'CANCELLED'`)** are completely excluded from `A`.
- **Cancelled orders (`orders.status = 'CANCELLED'`)** — whether customer- or restaurant-cancelled — are completely excluded from `C`'s denominator (surfaced transparently as `excluded_cancelled` only).
- **Normal in-flight orders** (`READY`/`PICKED_UP` assigned `< 120 min`) are never penalized. Only `stale_unfinished_orders` (assigned `>= 120 min` without completion) enter `C`'s denominator.
- **Rejected and expired offers** are treated identically as non-accepted outcomes.
- **Duplicate offer events** are deduplicated via `DISTINCT ON (d.rider_id, d.order_id)` inside the lookback window (`30` days default).
- **Hard eligibility rules remain independent:** Online status, 60s GPS heartbeat, capacity checks, and locking are untouched in `dispatch.service.ts`.

## 6. Batched PostgreSQL Aggregation (`src/modules/dispatch/riderReliability.ts`)
- `getRiderReliabilityScores(riderIds, options)` executes **one single parameterized SQL query** for the entire batch of candidate riders (deduplicated `ANY($1::uuid[])`).
- Zero N+1 queries, zero raw historical rows loaded into Node.js memory, zero Redis calls inside DB transactions, zero schema migrations required.
- Uses existing indexes (`idx_dispatch_offers_rider_status_expires`, `idx_orders_rider_status`).

## 7. Performance Considerations (50k Orders/Day Scale)
- Dispatch candidates are bounded to `<= 50` riders per radius search, so `getRiderReliabilityScores()` aggregates at most 50 riders per call over a 30-day window.
- *Future optimization:* If 30-day history grows into millions of rows per city, add a composite index `(rider_id, status, created_at DESC)` on `dispatch_offers` or cache scores in Redis with a 300s TTL.

## 8. Verification Results (Real Output)
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS** (0 errors)
- `npm test`: **48 pass, 0 fail, 0 skipped** (includes 7 new Phase 8.2 unit tests + 1 batched PostgreSQL aggregation integration test)
- `npm run test:concurrency`: **6 pass, 0 fail, 0 skipped**
- **Existing dispatch engine untouched:** Zero files under `dispatch.service.ts`, `dispatch.worker.ts`, `orders.service.ts`, or `locations.service.ts` were modified.

## 9. Limitations
- Existing schema does not record fault attribution for `CANCELLED` orders, so all cancellations are neutrally excluded rather than classified.
- Not yet wired into rider selection (deferred to Phase 8.3 per scope).
- No public HTTP endpoint exposes rider reliability scores (avoids leaking internal scoring details).

## 10. How Phase 8.3 Will Consume This Score
In Phase 8.3 (`riderScoring.ts`), after hard eligibility filters run, the weighted dispatch engine will call `getRiderReliabilityScores(eligibleRiderIds)` **once per dispatch round** (outside any extra per-rider loop) and blend `score.reliability_score / 100` with normalized distance, workload, and GPS freshness behind `DISPATCH_ALGORITHM=weighted`.
