# Tomato Live

**Intelligent Real-Time Delivery Orchestration System** — a backend-focused order dispatch, rider tracking, and operational intelligence service built with Node.js, TypeScript, Express, PostgreSQL, and Redis.

Tomato Live addresses the core backend challenges of on-demand food delivery: keeping orders and payments consistent under retries and webhook replays, dispatching ready orders asynchronously without blocking HTTP requests, preventing double-assignment and rider-capacity violations under concurrent workers, recovering gracefully from exhausted dispatch attempts, streaming live order tracking over Server-Sent Events (SSE), and grounding customer support responses in real database state.

---

## Key Engineering Features

- **JWT authentication and role-based access control:** Stateless Bearer token auth (`jsonwebtoken`) and `bcryptjs` password hashing across `CUSTOMER`, `RESTAURANT`, `RIDER`, and `ADMIN` roles. Public registration rejects `ADMIN` creation.
- **Order lifecycle and idempotency:** Enforced state machine (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, with cancellation allowed before `PICKED_UP`), transactional event logging (`order_events`), and `Idempotency-Key` request hashing on order creation.
- **Signed payment webhook verification:** Raw-body HMAC-SHA256 verification (`X-Signature`) mounted before global JSON parsing, timestamp tolerance enforcement, and duplicate/replayed event protection.
- **Rider GPS ingestion and Redis GEO:** Coordinate validation, 60-second heartbeat TTL (`RIDER_OFFLINE_AFTER_SECONDS`), PostgreSQL persistence, and `GEOSEARCH` discovery backed by `riders:geo`.
- **Transactional outbox and Redis Streams dispatch:** `READY` transitions commit a `dispatch_outbox` row inside the order transaction. Separate background worker processes relay jobs to Redis Streams (`dispatch:orders`), consume them via consumer groups (`XREADGROUP`), acknowledge (`XACK`) only after PostgreSQL commit, and reclaim stuck messages via `XAUTOCLAIM`.
- **Concurrency-safe assignment and capacity enforcement:** Multi-layer protection combining deterministic row locking (`orders` → `dispatch_offers` → `riders`), locked revalidation before inserting offers, a partial unique index for active offers per order, and database `CHECK` constraints enforcing `0 <= active_orders_count <= capacity`.
- **Offer expiration and automatic failed-dispatch recovery:** 30-second offer TTL evaluated against PostgreSQL `clock_timestamp()`, plus bounded exponential-backoff retry recovery for `EXHAUSTED` orders triggered by worker sweeps and capacity-release checks without resetting scheduled backoff.
- **Bayesian rider reliability scoring:** Single-query batched PostgreSQL aggregation combining offer acceptance, delivery completion (excluding cancelled orders and normal in-flight deliveries), GPS freshness, and active workload headroom using Beta-Binomial smoothing for new riders.
- **Weighted rider ranking:** Deterministic multi-factor ranking across distance, reliability, workload (active orders + pending offers), GPS freshness, and recent assignment fairness, with instant rollback to legacy distance-only ranking via `DISPATCH_ALGORITHM=distance`.
- **Explainable dispatch decisions:** Atomic per-round audit rows (`dispatch_decisions`) capturing algorithm version, normalized weight snapshots, candidate outcomes, exclusion reasons, revalidation failures, and top-N truncation metadata — accessible via an admin-only cursor-paginated API.
- **Smart delivery delay intelligence:** Deterministic, database-grounded delay classification (`PAYMENT_CONFIRMATION_DELAY`, `RESTAURANT_PREPARATION_DELAY`, `DISPATCH_RETRY_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_ASSIGNMENT_DELAY`, `RIDER_PICKUP_DELAY`, `RIDER_TRAVEL_DELAY`, `UNKNOWN`, `NONE`) with secondary stale-GPS warnings and an admin aggregate endpoint.
- **Authorized SSE tracking and unified ETA policy:** Shared `TrackingHub` over Redis Pub/Sub with automatic channel resubscription on reconnect, no-token-in-query enforcement, heartbeat liveness comments, and a single shared `evaluateOrderEta()` policy used across initial SSE snapshots, live updates, and support tools.
- **Database-backed customer support assistant:** Read-only PostgreSQL tools scoped to the authenticated customer's JWT identity, prompt-injection filtering, and optional `gemini` or `openai` provider integration backed by a deterministic `fallback` responder.

---

## Technology Stack

Versions verified against [package.json](package.json), [Dockerfile](Dockerfile), and [docker-compose.yml](docker-compose.yml):

| Layer | Technology | Version / Requirement | Notes |
| --- | --- | --- | --- |
| Runtime | Node.js | `>=20.0.0` | `Dockerfile` uses `node:20-alpine`; local tests ran on `v24.20.0` |
| Language | TypeScript | `^5.7.3` | Strict compilation to CommonJS (`dist/`) |
| HTTP Framework | Express | `^4.21.2` | `helmet ^8.0.0`, `cors ^2.8.5`, `express-rate-limit ^7.5.0` |
| Validation | Zod | `^3.24.2` | Environment variables, request bodies, and query params |
| Database | PostgreSQL | `pg ^8.13.3` | Compose image: `postgres:16-alpine`; raw SQL migrations `001`–`007` |
| Cache / Messaging / GEO | Redis + `ioredis` | `ioredis ^5.5.0` | Compose image: `redis:7-alpine`; GEO, Streams, Pub/Sub, heartbeat TTLs |
| Auth & Crypto | `jsonwebtoken`, `bcryptjs` | `^9.0.2`, `^2.4.3` | Bearer JWTs + Node `crypto` HMAC-SHA256 webhooks |
| Logging | `pino`, `pino-http` | `^9.6.0`, `^10.4.0` | Structured JSON logging |
| API Docs | `swagger-ui-express` | `^5.0.1` | Interactive OpenAPI UI served at `/docs` |
| Dev / Testing | `tsx`, `node:test`, `supertest` | `tsx ^4.19.3`, `supertest ^7.0.0` | Tests execute via `tsx --test` using Node's built-in test runner (`vitest ^3.0.7` is present in `devDependencies` but not wired into `npm test`) |
| Packaging | Docker & Docker Compose | Multi-stage `Dockerfile` | Compose stack defined, **not executed** locally (Docker CLI unavailable) |

---

## System Architecture

The API server (`src/server.ts`) and dispatch worker (`src/worker.ts`) run as separate Node.js processes. No rider dispatch executes inside an HTTP request handler.

```mermaid
flowchart LR
    Client["Clients (Customer, Restaurant, Rider, Admin)"]
    Webhook["Payment Webhook Sender"]
    subgraph APIProcess["API Server Process (src/server.ts)"]
        API["Express API Routes"]
        SSE["TrackingHub SSE Endpoint (in-process)"]
        Support["Support Module (DB Tools + AI/Fallback Provider)"]
    end
    PG[("PostgreSQL (Source of Truth)")]
    Outbox["dispatch_outbox Table"]
    Worker["Dispatch Worker Process (src/worker.ts)"]
    Streams["Redis Streams (dispatch:orders)"]
    GEO["Redis GEO & Heartbeats (riders:geo, rider:hb:*)"]
    PubSub["Redis Pub/Sub (Order Tracking Channels)"]

    Client -->|"REST / JWT Bearer"| API
    Client -->|"GET /api/orders/:id/track (SSE)"| SSE
    Webhook -->|"POST /api/payments/webhook (HMAC Raw Body)"| API
    API -->|"Transactions, State, Audit"| PG
    API -->|"READY inserts PENDING row"| Outbox
    API -->|"GPS writes + TTL heartbeat"| GEO
    API -->|"Read-only scoped tools"| Support
    Support --> PG
    API -->|"Publish status, location, offer-accept, ETA"| PubSub
    Worker -->|"Relay PENDING jobs"| Outbox
    Worker -->|"XADD / XREADGROUP / XAUTOCLAIM / XACK"| Streams
    Worker -->|"GEOSEARCH candidates"| GEO
    Worker -->|"Revalidate, Offer, Decisions, Expiry, Retry"| PG
    PubSub --> SSE
```

### Core PostgreSQL Tables (`migrations/`)

- Identity & actors: `users`, `customers`, `restaurants`, `riders`
- Orders & lifecycle: `orders`, `order_events`
- Payments: `payments`, `payment_events`
- Async dispatch & audit: `dispatch_outbox`, `dispatch_offers`, `dispatch_decisions`

---

## Intelligent Dispatch Design

Implemented across [dispatch.service.ts](src/modules/dispatch/dispatch.service.ts), [riderReliability.ts](src/modules/dispatch/riderReliability.ts), [riderScoring.ts](src/modules/dispatch/riderScoring.ts), and [dispatchDecisions.ts](src/modules/dispatch/dispatchDecisions.ts).

### 1. Three-Stage Execution (Locking & Redis Boundaries)

1. **Unlocked pre-check:** Reads order/restaurant state and skips stale, assigned, or already-offered jobs immediately.
2. **Unlocked discovery and scoring:** Searches Redis GEO across expanding rings (`DISPATCH_RADII_KM`, default `3,6,12` km), enforces hard eligibility rules in PostgreSQL, and—when `DISPATCH_ALGORITHM=weighted` and more than one eligible candidate exists—executes **one** combined batched SQL query (`getDispatchScoringMetrics()`) for reliability and fairness metrics.
3. **Short locked revalidation transaction (`orders → dispatch_offers → riders`):** Re-locks the order, checks active offers `FOR UPDATE`, locks candidates in ranked order `FOR UPDATE`, revalidates every eligibility and capacity invariant against PostgreSQL `clock_timestamp()`, inserts the `PENDING` offer, updates `orders.dispatch_status = 'OFFERED'`, and writes the `dispatch_decisions` audit row atomically.

Both `processDispatchJob()` and `retryExhaustedOrders()` avoid Redis calls while holding order or rider locks. By contrast, `relayPendingOutboxJobs()` currently performs Redis `XADD` calls inside its open `FOR UPDATE SKIP LOCKED` transaction on `dispatch_outbox` rows. Because the transaction remains open across Redis network round-trips, high Redis latency or WAN jitter increases transaction duration and outbox row-lock hold time for that relay batch.

### 2. Hard Eligibility Rules (Enforced Before Ranking)

Ranking never overrides eligibility:

- Located inside the current Redis GEO search ring (`3 → 6 → 12 km`).
- `riders.status = 'ONLINE'` with non-null `last_lat` and `last_lng`.
- Fresh GPS ping: `last_location_at` within `RIDER_OFFLINE_AFTER_SECONDS` (default `60` s) of PostgreSQL `clock_timestamp()`.
- Available capacity: `active_orders_count + pending_offers_count < capacity` (only unexpired `PENDING` offers count).
- No prior offer for `(order_id, rider_id)`.

### 3. Algorithms and Configured Weights

Controlled by `DISPATCH_ALGORITHM` (default `weighted`; set `distance` for legacy distance-only rollback).

- **`distance` (`distance-v1`):** Nearest eligible rider, then lowest active load, then lexicographic `rider_id`.
- **`weighted` (`weighted-v1`):** Deterministic score in `[0, 1]` rounded to 6 decimal places using normalized weights (if any configured weight is negative/non-finite or all sum to `0`, defaults are used):

```text
overall_score =
  w_distance      * distance_score
+ w_reliability   * reliability_score
+ w_workload      * workload_score
+ w_gps_freshness * gps_freshness_score
+ w_fairness      * fairness_score
```

| Env Variable | Default | Component Formula |
| --- | --- | --- |
| `DISPATCH_WEIGHT_DISTANCE` | `0.35` | `clamp01(1 - distance_meters / (radiusKm * 1000))` |
| `DISPATCH_WEIGHT_RELIABILITY` | `0.3` | Phase 8.2 Bayesian score scaled to `[0, 1]` (`0.45*A + 0.25*C + 0.15*G + 0.15*W_active_only`; prior `p = 0.80`, strength `K = 10`) |
| `DISPATCH_WEIGHT_WORKLOAD` | `0.2` | `clamp01((capacity - (active_orders_count + pending_offers_count)) / capacity)` |
| `DISPATCH_WEIGHT_GPS` | `0.1` | `1.0` at `<= 5 s`, linear decay to `0.0` at `RIDER_OFFLINE_AFTER_SECONDS` (`60 s`) |
| `DISPATCH_WEIGHT_FAIRNESS` | `0.05` | `clamp01(1 / (1 + recent_assigned_count))` over `DISPATCH_FAIRNESS_WINDOW_MINUTES` (`60` min), non-cancelled orders only |

> **Effective weight transparency:** Because Phase 8.2's reliability score already embeds `0.15 * gps_freshness` and `0.15 * workload` (active orders only), the effective signal contributions under default weights are: distance `35.0%`, workload blend `24.5%`, GPS freshness `14.5%`, offer acceptance reliability `13.5%`, delivery completion reliability `7.5%`, and fairness `5.0%`.

Deterministic tie-breaking: higher `overall_score` → higher `reliability_score` → shorter `distance_meters` → ascending `rider_id`.

### 4. Offer Lifecycle

- Offers expire after `DISPATCH_OFFER_TTL_SECONDS` (default `30` s), evaluated against PostgreSQL `clock_timestamp()`.
- Riders can `accept` or `reject` pending offers; accepting under lock re-checks offer status, expiration, rider ownership, and capacity before transitioning the offer to `ACCEPTED` and assigning the order.
- A periodic worker sweep marks overdue offers `EXPIRED` and stale riders `OFFLINE`.

### 5. Explainable Dispatch Decisions

When `DISPATCH_DECISIONS_ENABLED=true`, each actual dispatch attempt persists one row per `(order_id, dispatch_round)` in `dispatch_decisions` with:

- `algorithm`, `algorithm_version`, `search_radius_km`, and normalized `weights` snapshot (`null` for `distance` mode or single-candidate fast path).
- `candidate_count`, `eligible_count`, `excluded_count`, `candidates_truncated`, and `decision_reason`.
- Compact, PII-free `candidates` JSONB array capped at `DISPATCH_DECISION_MAX_CANDIDATES` (default `20`), preserving priority order: `SELECTED` → `REVALIDATION_FAILED` → remaining `NOT_SELECTED` → `EXCLUDED`.
- Foreign keys use `ON DELETE RESTRICT` so ordinary parent deletions cannot erase audit history. A bounded pruning helper (`pruneExpiredDispatchDecisions()`) is provided using `DISPATCH_DECISION_RETENTION_DAYS` (default `30` days).

---

## Failed Dispatch Recovery

When a `READY` order finds zero eligible riders, `processDispatchJob()` marks `orders.dispatch_status = 'EXHAUSTED'` and schedules bounded exponential backoff using:

```text
backoffSeconds = Math.min(maxSeconds, Math.max(1, baseSeconds) * 2 ** Math.max(0, retryAttempt - 1))
```

With default settings (`DISPATCH_EXHAUSTED_BASE_BACKOFF_SECONDS=15`, `DISPATCH_EXHAUSTED_MAX_BACKOFF_SECONDS=300`, `DISPATCH_EXHAUSTED_MAX_RETRIES=5`), retry delays progress through `15 s → 30 s → 60 s → 120 s → 240 s`. Once `exhausted_retry_count >= maxRetries`, `next_retry_at` is set to `NULL` (terminal exhaustion).

Recovery executes via `retryExhaustedOrders()` (PostgreSQL only, no Redis calls under lock):

1. **Worker sweep:** `dispatch.worker.ts` runs `retryExhaustedOrders()` every `DISPATCH_EXHAUSTED_RETRY_INTERVAL_MS` (default `5000` ms) with `FOR UPDATE OF o SKIP LOCKED` and batch cap `DISPATCH_EXHAUSTED_RETRY_BATCH_SIZE` (default `25`).
2. **Capacity-release check:** When a rider completes (`DELIVERED`) or cancels (`CANCELLED`) an assigned order, `orders.service.ts` invokes `retryExhaustedOrders()` post-commit to pick up `EXHAUSTED` orders whose scheduled `next_retry_at` is **already due**. It does not reset `next_retry_at` or bypass exponential backoff, and it never dispatches synchronously inside the HTTP request.
3. **Outbox replay:** Claimed retries advance `dispatch_round` and `exhausted_retry_count`, mark `dispatch_status = 'QUEUED'`, supersede older `PENDING` outbox rows, and insert a new `PENDING` outbox row for the relay loop to publish to Redis Streams.

---

## API Reference

Interactive OpenAPI documentation is served at **`GET /docs`**. All routes verified against `src/app.ts` and `src/modules/**/*.routes.ts`.

| Method | Endpoint | Auth / Access | Purpose |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Process liveness check (`status`, `service`, `timestamp`, `uptime_seconds`) |
| `GET` | `/ready` | Public | Readiness check probing PostgreSQL and Redis (`200` or `503`) |
| `GET` | `/docs` | Public | Interactive Swagger UI OpenAPI documentation |
| `POST` | `/api/auth/register` | Public | Register `CUSTOMER`, `RESTAURANT`, or `RIDER` (`ADMIN` forbidden) |
| `POST` | `/api/auth/login` | Public | Authenticate user and issue JWT Bearer token |
| `POST` | `/api/orders` | Bearer JWT (`CUSTOMER`) | Create order (`CUSTOMER` only; supports `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Bearer JWT | Retrieve order details (authorization enforced in service layer) |
| `POST` | `/api/orders/:id/status` | Bearer JWT (role & ownership checked) | Transition order status; allowed transitions depend on role, order ownership, rider assignment, and the order state machine (`CUSTOMER`: cancel `PLACED` only; `RESTAURANT`: `ACCEPTED`/`READY`/`CANCELLED`; `RIDER`: `PICKED_UP`/`DELIVERED` on assigned orders; `ADMIN`: not restricted by actor ownership, but still enforces the state machine). `READY` writes a `dispatch_outbox` row |
| `GET` | `/api/orders/:id/track` | Bearer JWT (header only) | Real-time SSE tracking stream (`connected`, `order_status`, `rider_location`, `eta_update`, `order_completed`, `tracking_error`). Tokens in query strings are rejected (`400`) |
| `POST` | `/api/payments/webhook` | HMAC `X-Signature` | Raw-body payment webhook (`payment.succeeded`, `payment.failed`) with timestamp tolerance and replay protection |
| `POST` | `/api/riders/:id/location` | Bearer JWT (`RIDER` self / `ADMIN`) | Ingest rider GPS coordinates and refresh Redis GEO + heartbeat TTL |
| `GET` | `/api/riders/:id/offers` | Bearer JWT (`RIDER` self / `ADMIN`) | Evaluator/rider endpoint: retrieve offers for a rider |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Bearer JWT (`RIDER` self / `ADMIN`) | Accept a pending dispatch offer under locked capacity/expiry validation |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Bearer JWT (`RIDER` self / `ADMIN`) | Reject a pending dispatch offer |
| `POST` | `/api/support/chat` | Bearer JWT (`CUSTOMER`) | Database-grounded customer support assistant (rate-limited) |
| `POST` | `/api/support/ask` | Bearer JWT (`CUSTOMER`) | Backward-compatible alias for `/api/support/chat` |
| `GET` | `/api/admin/orders/:orderId/dispatch-decisions` | Bearer JWT (`ADMIN`) | Cursor-paginated explainable dispatch audit log (`limit` 1–50, `before_round`) |
| `GET` | `/api/admin/intelligence/delays` | Bearer JWT (`ADMIN`) | PII-free aggregate delay intelligence (`window_hours` 1–168, default `24`) |
| `POST` | `/api/eval/actors` | Gated by `ENABLE_EVAL_ENDPOINTS=true` | Evaluator endpoint: bulk-create test riders, restaurants, and customers, and seed riders into Redis GEO + heartbeats (`404` when disabled) |

---

## Local Development Setup

### Prerequisites

- Node.js `>=20.0.0` and `npm`
- PostgreSQL (16 recommended to match Compose)
- Redis (`redis://` or TLS `rediss://`; e.g., local Redis, Memurai, or Redis Cloud)

### Installation and Configuration

1. Install dependencies:
   ```powershell
   npm install
   ```
2. Copy [.env.example](.env.example) to `.env` and configure your local values (**never commit `.env` or real credentials**):
   ```powershell
   Copy-Item .env.example .env
   ```

Key environment variables (all verified against [.env.example](.env.example) and [src/config/env.ts](src/config/env.ts)):

| Variable | Example / Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test`, or `production` (enforces non-default secrets and explicit `CORS_ORIGIN` in `production`) |
| `PORT` | `3000` | API server listening port |
| `CORS_ORIGIN` | `*` (dev only) | Must be an explicit origin (not `*`) when `NODE_ENV=production` |
| `DATABASE_URL` | `postgresql://tomato:tomato@localhost:5432/tomato_live` | PostgreSQL connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis URL (`redis://` or TLS `rediss://`) |
| `REDIS_TLS` | `false` | Set `true` only when TLS is needed with a `redis://` URL |
| `REDIS_KEY_PREFIX` | *(empty)* | Optional prefix to isolate keys (used by tests instead of `FLUSHDB`) |
| `JWT_SECRET` | *(dev default; min 16 chars)* | Required strong non-default secret in `production` |
| `PAYMENT_WEBHOOK_SECRET` | *(dev default)* | Required non-default secret in `production` |
| `ENABLE_EVAL_ENDPOINTS` | `false` | Enables `POST /api/eval/actors` (test/eval environments only) |
| `DISPATCH_ALGORITHM` | `weighted` | `weighted` or `distance` |
| `DISPATCH_DECISIONS_ENABLED` | `true` | Persist `dispatch_decisions` audit rows |
| `DISPATCH_EXHAUSTED_RETRY_ENABLED` | `true` | Enable automatic bounded `EXHAUSTED` recovery |
| `RIDER_OFFLINE_AFTER_SECONDS` | `60` | Heartbeat TTL and offline threshold |
| `SUPPORT_STALE_GPS_WARNING_SECONDS` | `180` | Stale GPS threshold for ETA suppression and warnings |
| `AI_PROVIDER` | `fallback` | `fallback`, `gemini`, or `openai` (`AI_API_KEY` required for non-fallback) |

### Running Locally

```powershell
# 1. Apply idempotent SQL migrations (001 through 007)
npm run migrate

# 2. Start API server (development hot reload)
npm run dev

# 3. In a second terminal, start the background dispatch worker
npm run dev:worker
```

Verify readiness once both PostgreSQL and Redis are reachable:

```powershell
curl http://localhost:3000/health
curl http://localhost:3000/ready
```

### Build, Type Check, and Test Commands

All scripts verified against [package.json](package.json):

```powershell
npm run typecheck         # tsc -p tsconfig.json --noEmit
npm run build             # tsc -p tsconfig.json -> dist/
npm start                 # node dist/server.js
npm run start:worker      # node dist/worker.js
npm test                  # unit + integration suites (tsx --test --test-concurrency=1)
npm run test:concurrency  # Phase 7 concurrency & crash-recovery suite
npm run test:load         # Configurable load simulator (uses *_test DB + isolated prefix)
```

> Integration tests and `npm run test:load` enforce a safety guard requiring the target database name to end in `_test` (e.g., `tomato_live_test`) and isolate Redis keys via `REDIS_KEY_PREFIX` without calling `FLUSHDB`.

---

## Docker Deployment

The repository provides a 3-stage [Dockerfile](Dockerfile) (`builder` → `prod-deps` → non-root `runtime` running `USER node` on `node:20-alpine`) and [docker-compose.yml](docker-compose.yml).

### Compose Services

| Service | Command / Image | Purpose |
| --- | --- | --- |
| `postgres` | `postgres:16-alpine` | Primary database with `pg_isready` healthcheck and `postgres_data` volume |
| `redis` | `redis:7-alpine` (`--appendonly yes`) | GEO, Streams, Pub/Sub, and heartbeats with `redis-cli ping` healthcheck and `redis_data` volume |
| `migrate` | `node dist-scripts/migrate.js` | One-time schema migration runner compiled in the `builder` stage (keeps runtime image free of `devDependencies` such as `tsx`) |
| `api` | `node dist/server.js` | Express API server; starts after `postgres` and `redis` are healthy and `migrate` exits `0`. Healthcheck probes `/ready` via Node `fetch()` |
| `worker` | `node dist/worker.js` | Dedicated background dispatch worker; starts after `postgres`, `redis`, and `migrate` |

### Startup and Shutdown Commands

[docker-compose.yml](docker-compose.yml) defaults `NODE_ENV` to `production` for both `api` and `worker`, configures both services to use the internal Compose Redis service URL `redis://redis:6379` (`REDIS_TLS=false`), and requires `CORS_ORIGIN` (explicit origin, not `*`), `JWT_SECRET` (min 16 chars), and `PAYMENT_WEBHOOK_SECRET` via Compose `:?` required-variable checks (failing fast if unset). Also replace the local Compose defaults for `POSTGRES_USER`/`POSTGRES_PASSWORD` (`tomato`/`tomato`) with strong credentials for any non-local deployment.

```powershell
docker compose up --build -d
docker compose ps
docker compose logs -f api worker
docker compose down
```

> **Important Docker limitations:**
> 1. **Not verified in this environment:** Docker CLI is unavailable on the development machine. Docker image builds, `docker compose config`, Compose startup, containerized migrations, container healthchecks, and containerized `SIGTERM` handling have **NOT been executed or verified**.
> 2. **PostgreSQL password encoding:** `docker-compose.yml` interpolates `POSTGRES_PASSWORD` directly into `DATABASE_URL`. If your password contains URL-reserved characters (such as `@`, `:`, `/`, `?`, `#`, or `%`), supply a URL-safe or correctly percent-encoded password.
> 3. **Replace default local credentials:** Replace `POSTGRES_USER`/`POSTGRES_PASSWORD` defaults (`tomato`/`tomato`) and provide strong `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, and explicit `CORS_ORIGIN` before any non-local deployment.

---

## Testing and Performance Evidence

All results below are **historical verification records** captured before this README was created; none were rerun during this documentation-only phase.

### Test Suite Coverage

- **Unit tests (`tests/unit/` — 13 files):** `env`, `stateMachine`, `geo`, `health`, `recovery`, `riderReliability`, `riderScoring`, `dispatchDecisions`, `delayIntelligence`, `etaPolicy`, `tracking`, `support`, `shutdown`.
- **Integration tests (`tests/integration/` — 10 files):** `phase3` (auth/roles/orders/idempotency/payment webhooks), `phase4` (locations/GEO/dispatch/offers/capacity), `phase5` (SSE tracking/Pub/Sub reconnect), `phase6` (support tools/privacy/fallback), `phase8_1.recovery`, `phase8_2.reliability`, `phase8_3.weighted`, `phase8_4.decisions`, `phase8_5.delay`, `phase8_6.tracking`.
- **Concurrency & crash-recovery suite (`tests/concurrency/phase7.concurrency.test.ts` — 6 tests):** 10 concurrent dispatch calls for one order, 6 simultaneous accepts on a capacity-2 rider, 6 duplicate accepts of one offer, offer expiry vs. accept race (`clock_timestamp()`), 2 workers + `XAUTOCLAIM` crash recovery, and mid-transaction rollback verification.

### Historical Automated Test Totals

| Milestone | `npm test` | `npm run test:concurrency` | Source |
| --- | --- | --- | --- |
| Phase 8.5 | `83 / 83` pass (20 suites) | `6 / 6` pass | [PHASE8_5_DELAY_INTELLIGENCE.md](PHASE8_5_DELAY_INTELLIGENCE.md) |
| Phase 8.6 | `91 / 91` pass (22 suites) | `6 / 6` pass | [PHASE8_6_TRACKING_RELIABILITY.md](PHASE8_6_TRACKING_RELIABILITY.md) |
| Phase 9B.2 (historical session record) | `99 / 99` pass (24 suites) | `6 / 6` pass | Prior session verification record (added `env.test.ts` and `shutdown.test.ts`); no separate committed Phase 9B.2 report file exists in the repository |

### Historical Load Simulation Results (`scripts/loadTest.ts`)

Default configuration: `100` riders (capacity `2` = `200` concurrent slots), `10` restaurants, `50` customers, `300` orders, `2` dispatch workers, `10` concurrent HTTP clients, run against local PostgreSQL 16 (`tomato_live_test`) and external Redis Cloud free tier:

| Run (Documented Source) | Algorithm | Delivered | Duplicate Assignments | Capacity Violations | Failed Ops | Total Time (ms) | Async Dispatch Window (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Phase 7 ([PHASE7_TESTING.md](PHASE7_TESTING.md))* | `distance` | `300 / 300` | `0` | `0` | `0` | `27,182` | `18,214` |
| Phase 8.1 ([PHASE8_1_RECOVERY.md](PHASE8_1_RECOVERY.md)) | `distance` + auto-recovery | `300 / 300` | `0` | `0` | `0` | `26,648` | — |
| Phase 8.3 paired ([PHASE8_3_WEIGHTED_DISPATCH.md](PHASE8_3_WEIGHTED_DISPATCH.md)) | `weighted` | `300 / 300` | `0` | `0` | `0` | `37,053` | `25,511` |
| Phase 8.3 paired ([PHASE8_3_WEIGHTED_DISPATCH.md](PHASE8_3_WEIGHTED_DISPATCH.md)) | `distance` | `300 / 300` | `0` | `0` | `0` | `45,976` | `28,452` |
| Phase 8.5 ([PHASE8_5_DELAY_INTELLIGENCE.md](PHASE8_5_DELAY_INTELLIGENCE.md)) | `weighted` | `300 / 300` | `0` | `0` | `0` | `36,891` | `23,735` |

*\*Phase 7 used the simulator's `requeueExhaustedOrders()` helper prior to Phase 8.1's automatic production recovery loop.*

- **API decoupling (Phase 7):** `POST /api/orders/:id/status` (`READY`) recorded `p50` `68.01 ms` (`p95` `96.68 ms`), completely decoupled from async dispatch completion (`READY → Offer created` `p50` `9,234.79 ms` while draining `300` burst orders through `200` rider slots).
- **Network bottleneck:** Local PostgreSQL `p50` was `0.64 ms`–`1.01 ms`, while external Redis Cloud WAN round-trips averaged `42.98 ms`–`45.9 ms` `p50`.
- **No speed-advantage claim:** Paired Phase 8.3 load runs showed variance dominated by external Redis Cloud WAN and host timing; weighted dispatch is **not** claimed to be faster than distance-only dispatch.
- **Repeated 5× stress runs** were not executed back-to-back against the external Redis Cloud free tier to avoid hitting plan limits (~100 ops/s, 30 MB).

---

## Engineering Decisions and Trade-offs

- **PostgreSQL as source of truth:** All authoritative order states, offers, rider capacities, payment events, and dispatch decisions live in PostgreSQL with `clock_timestamp()` used for TTL/freshness comparisons across workers.
- **Redis for fast discovery and async coordination:** Redis GEO accelerates nearby-rider filtering, Streams coordinate competing workers, and Pub/Sub fans out live tracking events. Loss of ephemeral Redis state never corrupts durable order or assignment state.
- **Transactional outbox:** Writing `dispatch_outbox` inside the order status transaction avoids dual-write failures between PostgreSQL and Redis. Outbox rows remain `PENDING` until published; stale prior-round rows are superseded on retry.
- **Redis Streams PEL recovery:** Workers `XACK` only after PostgreSQL commits. Messages left pending by a crashed worker are reclaimed via `XAUTOCLAIM` and processed idempotently.
- **SSE over WebSockets for tracking:** Order tracking is server-to-client. SSE uses standard HTTP with Bearer header auth (tokens in query strings are rejected) and works through proxies with `X-Accel-Buffering: no`. `Last-Event-ID` is used only to deduplicate a matching live event (`envelope.event_id === client.lastEventId`); it does **not** replay missed historical events. Reconnecting clients instead receive a fresh authoritative snapshot from PostgreSQL.
- **Client-side stale ETA expiration contract:** When GPS is missing, future-dated (`locMs > nowMs`), invalid, or older than `SUPPORT_STALE_GPS_WARNING_SECONDS` (default `180` s), `evaluateOrderEta()` returns unavailable and SSE **omits** `eta_update` rather than inventing a new event type or emitting a fabricated numeric ETA. Consumers must expire their last displayed ETA once `now - last_eta_timestamp > SUPPORT_STALE_GPS_WARNING_SECONDS` (or `now - rider_location.location_updated_at > SUPPORT_STALE_GPS_WARNING_SECONDS`). SSE heartbeat comments (`: heartbeat <iso>`) indicate connection liveness only, not GPS freshness.
- **Approximate straight-line ETA only:** ETA uses Haversine distance divided by `ETA_AVG_SPEED_KMPH` (default `25` km/h) — two-leg (`rider → restaurant → customer`) for assigned `READY` orders (`haversine_straight_line_two_leg`) and single-leg (`rider → customer`) for `PICKED_UP` (`haversine_straight_line`). There is **no** road-network routing, traffic feed, prep-time prediction, or contractual delivery SLA (`promised_delivery_time_available: false` always).
- **Live AI providers unverified:** `support.provider.ts` supports `fallback`, `gemini`, and `openai`, but tests run with mocked/fallback providers (`AI_PROVIDER=fallback`); live external Gemini/OpenAI API calls have **not** been verified.
- **No fault attribution on cancellations:** Because the schema does not record who is at fault for `CANCELLED` orders, Phase 8.2 excludes all cancellations neutrally from delivery completion reliability.
- **Outbox relay batching:** `relayPendingOutboxJobs()` publishes stream entries one `XADD` at a time rather than pipelining.

---

## Project Documentation

- [PROJECT_BRIEF.md](PROJECT_BRIEF.md) — original project specification and requirements
- [PLAN.md](PLAN.md) — phased engineering implementation plan
- [AGENTS.md](AGENTS.md) — repository rules and engineering constraints
- [PHASE7_TESTING.md](PHASE7_TESTING.md) — load simulator, concurrency guarantees, and benchmark results
- [PHASE8_1_RECOVERY.md](PHASE8_1_RECOVERY.md) — automatic failed-dispatch recovery design and verification
- [PHASE8_1_CODE_REVIEW.md](PHASE8_1_CODE_REVIEW.md) — Phase 8.1 engineering review findings
- [PHASE8_2_RIDER_RELIABILITY.md](PHASE8_2_RIDER_RELIABILITY.md) — Bayesian rider reliability scoring design
- [PHASE8_3_WEIGHTED_DISPATCH.md](PHASE8_3_WEIGHTED_DISPATCH.md) — weighted dispatch engine, effective weights, and query-plan validation
- [PHASE8_4_EXPLAINABLE_DISPATCH.md](PHASE8_4_EXPLAINABLE_DISPATCH.md) — explainable dispatch decisions schema, truncation, and admin audit API
- [PHASE8_5_DELAY_INTELLIGENCE.md](PHASE8_5_DELAY_INTELLIGENCE.md) — deterministic delay intelligence, privacy boundaries, and admin summary API
- [PHASE8_6_TRACKING_RELIABILITY.md](PHASE8_6_TRACKING_RELIABILITY.md) — unified ETA policy, future-dated GPS handling, and SSE compatibility

---

## Future Improvements

The following capabilities are **not currently implemented**:

- Road-network routing and live traffic-aware ETA estimation.
- Docker-enabled CI verification covering image build, Compose startup, migrations, healthchecks, and containerized `SIGTERM` shutdown.
- OpenTelemetry distributed tracing, Prometheus metrics scraping, and alerting dashboards.
- Multi-run load testing against local Redis and automated fault-injection tests (simulated Redis/PostgreSQL partitions and packet loss).
- Pipelined outbox `XADD` publishing and Redis caching of reliability scores at higher order volumes.
- Scheduled operational pruning job invoking `pruneExpiredDispatchDecisions()`.
- Live integration verification against Gemini and OpenAI APIs with valid credentials.
