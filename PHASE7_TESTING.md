# Phase 7 – Performance Testing & Concurrency Validation

## 1. Test Architecture

Phase 7 validates both **correctness under concurrency** and **realistic city-scale throughput** without modifying Phase 1–6 business logic or touching real data.

- **Isolated Test Database:** `tomato_live_test` (enforced by guard checking database name ends in `_test`).
- **Isolated Redis Keys:** Unique `REDIS_KEY_PREFIX` per run (`test:<pid>:` or `sim:<pid>:<ts>:`), cleaned up via `SCAN` + `DEL`. **`FLUSHDB` / `FLUSHALL` are never executed.**
- **Reusable Metrics Collector:** [scripts/metrics.ts](scripts/metrics.ts) computes `count`, `avg`, `p50`, `p95`, `p99`, `max`, and `rps`.
- **Dedicated Concurrency & Recovery Suite:** [tests/concurrency/phase7.concurrency.test.ts](tests/concurrency/phase7.concurrency.test.ts) (kept separate from `npm test` so normal unit/integration runs remain fast).
- **Load-Testing Simulator:** [scripts/loadTest.ts](scripts/loadTest.ts) with env guard [scripts/loadTestEnv.ts](scripts/loadTestEnv.ts) spawns an ephemeral Express API server, `N` concurrent dispatch workers (`startDispatchWorker`), seeds riders/restaurants/customers via `POST /api/eval/actors`, submits paid `READY` orders, samples rider GPS pings, accepts offers, completes deliveries (`PICKED_UP → DELIVERED`) so rider capacity frees up, and runs authoritative SQL invariant checks.

## 2. Commands

```powershell
# Type check and build
npm run typecheck
npm run build

# Regular Phase 2–6 unit & integration suite (34 tests)
npm test

# Phase 7 concurrency & recovery validation suite (6 tests)
npm run test:concurrency

# Configurable load simulator (default: 100 riders, 300 orders, capacity 2, 2 workers)
npm run test:load
```

Environment overrides for `npm run test:load`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `SIM_RIDERS` | `100` | Number of riders seeded into PG + Redis GEO |
| `SIM_RESTAURANTS` | `10` | Number of restaurants |
| `SIM_CUSTOMERS` | `50` | Number of customers |
| `SIM_ORDERS` | `300` | Total orders created, paid, marked `READY`, dispatched, delivered |
| `SIM_RIDER_CAPACITY` | `2` | Maximum concurrent active orders per rider |
| `SIM_WORKERS` | `2` | Number of concurrent dispatch worker instances |
| `SIM_CONCURRENCY` | `10` | Bounded HTTP client concurrency |
| `SIM_CENTER_LAT` / `SIM_CENTER_LNG` | `16.5062` / `80.648` | City-center coordinate |
| `SIM_MAX_WAIT_MS` | `120000` | Maximum wait window for async dispatch & delivery |

## 3. Concurrency Guarantees Verified

All 6 scenarios in `tests/concurrency/phase7.concurrency.test.ts` passed (`0` failures):

1. **Duplicate assignment prevention:** 10 concurrent `processDispatchJob()` calls for one `READY` order → **exactly 1** offer created, backed by partial unique index `uq_active_offer_per_order`.
2. **Rider capacity protection:** 6 simultaneous `accept` requests on a capacity-2 rider → **exactly 2** succeed (`200`), **4** rejected (`409`), `active_orders_count = 2`.
3. **Concurrent duplicate offer acceptance:** 6 simultaneous `accept` requests for the same offer by the winning rider → idempotent `200`, capacity incremented **only once** (`active_orders_count = 1`).
4. **Offer expiry vs. accept race:** `expireOverdueOffers()` raced against `acceptOffer()` past `clock_timestamp()` → returns `409 OFFER_EXPIRED`, `assigned_rider_id = NULL`, offer committed as `EXPIRED`.
5. **Multiple workers + crash recovery:** 2 concurrent dispatch workers process 8 orders with `0` duplicate assignments; simulated crashed consumer leaves pending Redis Stream messages that are reclaimed with `XAUTOCLAIM`, processed cleanly, and replayed idempotently (`1` offer total).
6. **Transaction rollback:** Simulated mid-transaction error rolls back `order_events` cleanly with zero partial writes.

## 4. Actual Load-Test Benchmark Results

Executed against **local PostgreSQL 16 (`tomato_live_test`)** + **external Redis Cloud free tier** from Windows PowerShell (`node v24.20.0`):

### Scenario Outcomes
| Metric | Measured Value |
| --- | --- |
| Riders / Capacity | `100` riders × capacity `2` (`200` max concurrent active orders) |
| Restaurants / Customers | `10` / `50` |
| Dispatch workers | `2` concurrent workers |
| Orders created | `300` |
| Offers created | `301` |
| Offers accepted | `300` |
| Offers expired | `0` |
| Orders assigned | `300` |
| Orders delivered | `300` |
| Orders unassigned | `0` |
| Failed operations | `0` |
| Peak active orders on any rider | `2` |
| **Duplicate assignments** | **`0`** |
| **Capacity violations** | **`0`** |
| Total execution time | **`27,182 ms` (~27.2 s)** (well under 120 s target) |
| Async dispatch window | `18,214 ms` (`16.47` orders/sec) |

### API Response Latency (HTTP Request Time)
| Endpoint | Count | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | RPS |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `POST /api/orders` | 300 | 31.99 | 25.59 | 59.19 | 219.85 | 535.36 | 50.75 |
| `POST /api/orders/:id/status` (`READY`) | 300 | 73.55 | 68.01 | 96.68 | 170.71 | 497.02 | 50.75 |
| `POST /api/riders/:id/location` | 20 | 62.73 | 63.71 | 72.02 | 72.30 | 72.30 | 79.25 |
| `POST /api/riders/:id/offers/:offerId/accept` | 301 | 156.93 | 150.94 | 189.76 | 355.19 | 356.30 | 16.53 |

### Infrastructure & Async Dispatch Latency
| Metric | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
| --- | --- | --- | --- | --- | --- |
| PostgreSQL (`SELECT 1` / offer poll) | 8.57 | 0.64 | 1.46 | 260.86 | 260.86 |
| Redis Cloud (`PING` / `GEOSEARCH`) | 43.68 | 42.98 | 47.56 | 53.73 | 53.73 |
| Async `READY → Offer created` | 9,211.50 | 9,234.79 | 16,856.92 | — | 18,324.85 |
| Async `READY → Rider assigned` | 10,838.15 | — | 17,516.38 | — | — |

*(Note: API response times above are completely decoupled from asynchronous dispatch completion time — `POST /api/orders/:id/status` returns in ~68 ms p50 after committing the `dispatch_outbox` row.)*

## 5. Discovered Bottlenecks & Observations

1. **Redis Cloud WAN round-trip dominates per-request latency:** Local PostgreSQL `p50` is `0.64 ms`, whereas Redis Cloud `p50` is `42.98 ms` per command. Operations that publish multiple tracking events (`acceptOffer` publishes `order_status`, `rider_location`, and `eta_update` sequentially after commit) pay ~3× WAN RTT (~151 ms p50). Pipelining those publishes or running Redis locally will dramatically lower latency.
2. **`EXHAUSTED` orders require a retry trigger:** When all 200 concurrent rider slots are occupied, excess `READY` orders enter `dispatch_status = 'EXHAUSTED'`. The simulator explicitly re-queues them (`requeueExhaustedOrders`) once deliveries free capacity; in production, a low-frequency delayed retry sweep for `EXHAUSTED` orders would be a helpful Phase 8/future enhancement.
3. **Outbox relay serializes `XADD` per row:** `relayPendingOutboxJobs()` calls `redis.xadd()` one row at a time inside the loop; batching with a Redis pipeline would improve burst throughput when 300+ orders become `READY` simultaneously.

## 6. Limitations & Untested Scenarios

- **Docker Compose** remains **UNTESTED** (Docker Desktop is not installed on this machine).
- **Repeated 5× load runs** were not executed back-to-back against Redis Cloud free tier to avoid exhausting its ~100 ops/sec / 30 MB free plan limits; run `npm run test:load` against local Redis/Memurai for multi-run stress tests.
- **Temporary Redis outage during live API traffic** was not injected against the shared external Redis Cloud instance; error-handling paths are covered via `checkRedisHealth()` timeout and safe Pub/Sub catch blocks.
- **Simulated deliveries** complete faster than real city traffic (since riders accept and deliver immediately to test capacity turnover within 2 minutes).
