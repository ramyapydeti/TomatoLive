# Phase 1 Plan — Tomato Live Backend

## Repository status
`c:\projects\TomatoLive` currently contains [PROJECT_BRIEF.md](file:///c:/projects/TomatoLive/PROJECT_BRIEF.md), [AGENTS.md](file:///c:/projects/TomatoLive/AGENTS.md), and this [PLAN.md](file:///c:/projects/TomatoLive/PLAN.md). No application code has been written yet.

## Why Node.js + TypeScript, PostgreSQL, and Redis? (in simple words)
- **Node.js + TypeScript**: Food delivery tracking handles many live connections at once (GPS pings every 5 seconds and live SSE tracking streams). Node.js handles thousands of open connections efficiently with low memory use, and TypeScript catches data-shape mistakes before the code runs. It also keeps the setup lighter and faster to build than Java Spring Boot for a focused backend project.
- **PostgreSQL**: Orders, payments, offers, and rider capacities must never lose data or double-assign. PostgreSQL gives us rock-solid transactions, row locks, `clock_timestamp()` checks, and unique constraints so the database itself enforces correctness even when many requests arrive at the same millisecond.
- **Redis**: GPS updates arrive constantly and need fast "who is the nearest rider?" lookups — Redis GEO answers those in milliseconds. Redis also gives us Redis Streams for the background dispatch queue (`XREADGROUP`, `XAUTOCLAIM`, `XACK`) and Pub/Sub for pushing live tracking updates to SSE clients.

---

## 1. Proposed Folder Structure

```text
TomatoLive/
├── PROJECT_BRIEF.md
├── AGENTS.md
├── PLAN.md
├── package.json
├── tsconfig.json
├── docker-compose.yml
├── Dockerfile
├── .env.example
├── migrations/
│   ├── 001_init.sql
│   └── 002_indexes_constraints.sql
├── src/
│   ├── server.ts                    # HTTP server bootstrap & graceful shutdown
│   ├── app.ts                       # Express app, middleware, raw-body capture, routes
│   ├── worker.ts                    # Standalone dispatch worker process entrypoint
│   ├── config/
│   │   ├── env.ts                   # Zod-validated environment variables
│   │   ├── db.ts                    # PostgreSQL pool & transaction helper
│   │   ├── redis.ts                 # Redis clients (cmd, pub, sub)
│   │   └── logger.ts                # Structured JSON logger (pino)
│   ├── common/
│   │   ├── errors.ts                # AppError classes & consistent error response shape
│   │   ├── middleware/
│   │   │   ├── auth.ts              # JWT verification, actor_id mapping & role guard
│   │   │   ├── validate.ts          # Zod request validation
│   │   │   ├── rateLimit.ts         # Configurable rate limiting (env-controlled)
│   │   │   ├── errorHandler.ts      # Centralized exception handler
│   │   │   └── requestLogger.ts     # Request correlation ID & structured logs
│   │   └── utils/
│   │       ├── geo.ts               # Haversine distance & ETA calculation
│   │       └── crypto.ts            # Timing-safe HMAC-SHA256 & canonical JSON hash
│   ├── modules/
│   │   ├── auth/                    # register, login, JWT issuance, role validation
│   │   ├── customers/               # customer profile & addresses
│   │   ├── restaurants/             # restaurant profile & menu metadata
│   │   ├── riders/                  # rider profile, online/offline status, capacity
│   │   ├── orders/                  # order CRUD, idempotency hash, state machine, outbox
│   │   ├── payments/                # signed webhook, amount check, refund flag, idempotency
│   │   ├── dispatch/                # outbox relay, stream producer, worker, XAUTOCLAIM, sweeper
│   │   ├── locations/               # GPS ingestion, Redis GEO, 60s offline detection
│   │   ├── tracking/                # SSE endpoint, Redis Pub/Sub fan-out, live ETA
│   │   ├── support/                 # POST /api/support/ask, DB tool calls, delay classifier
│   │   ├── admin/                   # /health, /ready, metrics & operational summary
│   │   └── eval/                    # POST /api/eval/actors (env-flag gated)
│   └── docs/
│       └── openapi.ts               # OpenAPI 3 spec served at /docs
├── scripts/
│   ├── migrate.ts                   # Simple SQL migration runner
│   └── simulator.ts                 # Good-to-have: 200 orders & 100 moving riders simulator
└── tests/
    ├── unit/                        # State machine, ETA, HMAC, idempotency hash, delay classifier
    └── integration/                 # Auth, orders, payments, tracking, AI support,
                                     # and the 100-rider / 300-order dispatch race test
```

---

## 2. Technology Stack & Libraries

| Area | Choice | Reason |
| --- | --- | --- |
| Runtime & Language | Node.js (LTS) + TypeScript | High concurrency for SSE/GPS I/O, strong static typing, minimal boilerplate |
| Web Framework | `express` | Simple, mature, explicit raw-body handling for payment webhook signatures |
| Validation | `zod` | Runtime validation + TypeScript types from one schema (requests and env config) |
| Database Client | `pg` (node-postgres) | Direct control over SQL transactions, `SELECT ... FOR UPDATE`, `clock_timestamp()`, and partial unique indexes without ORM magic hiding locks |
| Redis Client | `ioredis` | First-class support for Redis GEO, Streams (`XREADGROUP`/`XAUTOCLAIM`/`XACK`), TTL keys, and Pub/Sub |
| Auth & Passwords | `jsonwebtoken` + `bcryptjs` | Standard JWT signing/verification and safe password hashing (no native build issues on Windows) |
| Logging | `pino` | Fast structured JSON logging with low overhead |
| API Docs | `swagger-ui-express` | Serves OpenAPI docs directly at `/docs` |
| Security Middleware | `helmet`, `cors`, `express-rate-limit` | Basic hardening and configurable rate limiting (can be disabled for eval/load tests) |
| Testing | `node:test` + `supertest` (via `tsx --test`) | Built-in Node.js test runner; avoids Windows Application Control blocking Rollup's native `.node` binary used by `vitest` |
| AI Support | Pluggable LLM adapter (e.g., Gemini API or OpenAI-compatible HTTP) with deterministic DB-grounded fallback | Calls backend DB tools for live facts; never fabricates data even if no LLM API key is configured |
| Containers | Docker & Docker Compose | Single-command setup for API, worker, PostgreSQL, and Redis |

---

## 3. Requirements List (Grouped by Module)

1. **Authentication & Authorization (`auth`)**
   - Roles: `CUSTOMER`, `RESTAURANT`, `RIDER`, `ADMIN`.
   - `POST /api/auth/register` — public registration accepts only `CUSTOMER`, `RESTAURANT`, or `RIDER`; rejects `ADMIN` with HTTP `403`.
   - `POST /api/auth/login` — verifies email + password hash and issues JWT.
   - JWT payload includes:
     - `sub`: `users.id`
     - `role`: `CUSTOMER | RESTAURANT | RIDER | ADMIN`
     - `actor_id`: domain ID (`riders.id`, `customers.id`, `restaurants.id`, or `users.id` for admin)
   - Authorization for `/api/riders/:id/*` strictly checks `req.user.role === 'RIDER' && req.user.actor_id === req.params.id` (or `ADMIN` where explicitly allowed), so tokens from both `/api/auth/login` and `/api/eval/actors` map unambiguously to `:id`.
   - Password hashing, role-based middleware, request validation, and single consistent error JSON format: `{ "error": { "code": "...", "message": "...", "details": ... } }`.
2. **Customer (`customers`)**
   - Customer record linked to user account, delivery coordinates (`lat`, `lng`), order ownership checks.
3. **Restaurant (`restaurants`)**
   - Restaurant record linked to user account, pickup location (`lat`, `lng`), order status updates (`ACCEPTED`, `READY`, `CANCELLED`).
4. **Rider (`riders`)**
   - Rider record with `capacity`, `active_orders_count`, `status` (`ONLINE`/`OFFLINE`), `last_location_at`.
   - `GET /api/riders/:id/offers` returning exact shape `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }`.
   - `POST /api/riders/:id/offers/:offerId/accept` with clear errors (`OFFER_EXPIRED`, `ORDER_ALREADY_ASSIGNED`, `RIDER_CAPACITY_FULL`, `OFFER_NOT_FOUND`).
5. **Order Management (`orders`)**
   - `POST /api/orders` with `Idempotency-Key` header:
     - Store `idempotency_key` + canonical `request_hash` (SHA-256 of normalized request body).
     - Same key + same body hash → return the original order.
     - Same key + different body hash → return HTTP `409 Conflict` (`IDEMPOTENCY_KEY_CONFLICT`).
   - `GET /api/orders/:id` (authorized to owner customer, restaurant, assigned rider, or admin).
   - `POST /api/orders/:id/status` enforcing state machine: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (+ valid cancellation rules):
     - No one — **including `ADMIN`** — can execute an illegal state transition.
     - Never accept an order (`PLACED → ACCEPTED`) before `payment_status = 'PAID'`.
     - `PICKED_UP` requires `orders.assigned_rider_id IS NOT NULL` (and when called by a rider, must match `assigned_rider_id`).
     - Cancellation (in **one transaction**): updates order to `CANCELLED`, cancels any `PENDING` (or unpicked `ACCEPTED`) offers for that order, and if a rider was assigned, decrements `riders.active_orders_count` (floored at 0).
     - `DELIVERED` decrements the assigned rider's `active_orders_count` in the same transaction.
   - Order JSON always includes `{ "id": "...", "status": "...", "total": ... }`.
   - When transitioning to `READY`, write a `dispatch_outbox` record in the same transaction — never run dispatch inside the HTTP request.
6. **Payment (`payments`)**
   - `POST /api/payments/webhook` with raw-body HMAC-SHA256 verification of `X-Signature: t=<unix>,v1=<hex>`.
   - Timestamp freshness check and replay prevention.
   - Idempotent handling of duplicate `event_id`.
   - **Single DB transaction** inserts `payment_events` and updates `payments` + `orders`:
     - Verify `data.amount === order.total`; reject amount mismatch (do not mark paid, return clear error).
     - A later `payment.failed` event **must never undo** a prior `payment.succeeded` (`PAID` is terminal unless refunded).
     - If `payment.succeeded` arrives for an already-`CANCELLED` order, record the payment as `REFUND_REQUIRED` (flagged for refund) without reopening the order.
7. **Dispatch Management (`dispatch`)**
   - Background worker process consuming from Redis Streams (`dispatch:orders`) with consumer groups (`XREADGROUP`).
   - **`XACK` only after the PostgreSQL transaction commits.**
   - Periodic **`XAUTOCLAIM`** loop reclaims stuck/unacknowledged messages from crashed workers (configurable idle time).
   - Every dispatch job is **idempotent** (safe to run twice without duplicating offers or corrupting state).
   - Queries Redis GEO for nearby `ONLINE` riders with available capacity, excludes riders who already rejected/expired on this order in the current pass, sorts by distance.
   - Creates a `PENDING` offer with 30-second expiry (`expires_at = clock_timestamp() + interval '30 seconds'`).
   - Background expiry sweeper finds overdue `PENDING` offers; for each, **in one transaction**, marks the offer `EXPIRED`, increments `orders.dispatch_round`, and inserts the next `dispatch_outbox` row.
   - Stops when accepted or when no eligible riders remain (`dispatch_status = 'EXHAUSTED'` / retryable).
8. **Rider Location (`locations`)**
   - `POST /api/riders/:id/location` validating `lat` (-90..90) and `lng` (-180..180).
   - Stores coordinates in Redis GEO (`riders:geo`), updates rider heartbeat TTL key (`rider:hb:<id>`, 60s), persists latest coordinates in PostgreSQL.
   - Riders without updates for 60 seconds become `OFFLINE` (both via Redis heartbeat expiry check and periodic sweeper updating DB + removing from `riders:geo`).
9. **Real-Time Tracking (`tracking`)**
   - `GET /api/orders/:id/track` via Server-Sent Events (SSE).
   - Authorized only for the order's customer (or admin).
   - Emits initial snapshot, then pushes live rider `lat`/`lng`, `order.status`, `eta_minutes`, and `location_updated_at` as rider moves.
10. **AI Support (`support`)**
    - `POST /api/support/ask` answering "Where is my order?" and "Why is my order late?".
    - Uses backend tool/function calls against real PostgreSQL + Redis data.
    - Never fabricates status, location, or ETA; explicitly states when data is unavailable.
    - Classifies delay reason: `RESTAURANT_PREPARATION_DELAY`, `RIDER_ASSIGNMENT_DELAY`, `RIDER_TRAVEL_DELAY`, `TRAFFIC_DELAY`, or `UNKNOWN_DELAY`.
11. **Admin & Monitoring (`admin`), Evaluation (`eval`) & Rate Limiting**
    - Health/readiness checks and basic operational metrics (active orders, online riders, pending offers, queue depth).
    - `POST /api/eval/actors` enabled only when `ENABLE_EVAL_ENDPOINTS=true`, returning exact JSON shape with JWTs whose `actor_id` matches each actor's `id`.
    - Configurable rate limiting via `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, and `RATE_LIMIT_MAX_REQUESTS` so evaluation and load tests are never throttled.
    - Swagger UI at `/docs`.

---

## 4. Architecture Diagram

```mermaid
flowchart LR
    C["Customer / Restaurant / Rider"] -->|HTTP / JWT / SSE| API["API Server (Express + TS)"]
    PG_HOOK["Payment Provider"] -->|Signed Webhook| API

    API -->|SQL Transactions + Outbox| DB[("PostgreSQL")]
    API -->|GEO / Heartbeat / PubSub| R[("Redis")]

    RELAY["Outbox Relay (inside Worker)"] -->|Poll Pending Jobs| DB
    RELAY -->|XADD dispatch:orders| R

    R -->|XREADGROUP / XAUTOCLAIM| W["Dispatch Worker(s)"]
    W -->|GEOSEARCH nearest ONLINE riders| R
    W -->|Tx: Offer / Expire + Next Outbox| DB
    W -->|XACK after DB commit| R
    W -->|Publish tracking events| R

    R -->|Pub/Sub| API
    API -->|SSE /api/orders/:id/track| C

    API -->|DB Tool Calls| AI["AI Support Module"]
    AI --> DB
    AI --> R
```

Key design rule enforced: `POST /api/orders/:id/status` only updates PostgreSQL (and inserts a `dispatch_outbox` row) and immediately returns HTTP `200`. It never searches riders, sends offers, or calls Redis GEO/dispatch logic.

---

## 5. Database Schema (Tables, Keys, Constraints & Indexes)

1. **`users`**
   - PK: `id UUID`
   - Columns: `email TEXT UNIQUE NOT NULL`, `password_hash TEXT NOT NULL`, `role TEXT NOT NULL`, `created_at TIMESTAMPTZ`
   - Constraints: `CHECK (role IN ('CUSTOMER','RESTAURANT','RIDER','ADMIN'))`
2. **`customers`**
   - PK: `id UUID`, FK: `user_id UUID UNIQUE REFERENCES users(id)`
   - Columns: `name TEXT`, `default_lat DOUBLE PRECISION`, `default_lng DOUBLE PRECISION`, `created_at TIMESTAMPTZ`
3. **`restaurants`**
   - PK: `id UUID`, FK: `user_id UUID UNIQUE REFERENCES users(id)`
   - Columns: `name TEXT`, `lat DOUBLE PRECISION NOT NULL`, `lng DOUBLE PRECISION NOT NULL`, `created_at TIMESTAMPTZ`
   - Constraints: valid lat/lng ranges
4. **`riders`**
   - PK: `id UUID`, FK: `user_id UUID UNIQUE REFERENCES users(id)`
   - Columns: `name TEXT`, `status TEXT NOT NULL DEFAULT 'OFFLINE'`, `capacity INT NOT NULL`, `active_orders_count INT NOT NULL DEFAULT 0`, `last_lat DOUBLE PRECISION`, `last_lng DOUBLE PRECISION`, `last_location_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`
   - Constraints:
     - `CHECK (status IN ('ONLINE','OFFLINE'))`
     - `CHECK (capacity > 0)`
     - `CHECK (active_orders_count >= 0 AND active_orders_count <= capacity)`
   - Indexes: `(status, active_orders_count)`, `(last_location_at)`
5. **`orders`**
   - PK: `id UUID`
   - FKs: `customer_id UUID REFERENCES customers(id)`, `restaurant_id UUID REFERENCES restaurants(id)`, `assigned_rider_id UUID NULL REFERENCES riders(id)`
   - Columns: `status TEXT NOT NULL`, `payment_status TEXT NOT NULL DEFAULT 'PENDING'`, `total INT NOT NULL`, `delivery_lat DOUBLE PRECISION`, `delivery_lng DOUBLE PRECISION`, `idempotency_key TEXT`, `idempotency_request_hash TEXT`, `dispatch_status TEXT NOT NULL DEFAULT 'NOT_STARTED'`, `dispatch_round INT NOT NULL DEFAULT 0`, timestamps (`placed_at`, `accepted_at`, `ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `cancelled_at`, `updated_at`)
   - Constraints:
     - `CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'))`
     - `CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_REQUIRED'))`
     - `CHECK (total >= 0)`
     - `CHECK (status <> 'PICKED_UP' OR assigned_rider_id IS NOT NULL)`
     - `UNIQUE (customer_id, idempotency_key)` (where `idempotency_key IS NOT NULL`)
   - Indexes: `(customer_id, created_at DESC)`, `(restaurant_id, status)`, `(assigned_rider_id, status)`, `(status, dispatch_status)`
6. **`order_events`** (audit trail for state machine + delay classification)
   - PK: `id BIGSERIAL`, FK: `order_id UUID REFERENCES orders(id)`
   - Columns: `from_status TEXT`, `to_status TEXT NOT NULL`, `actor_user_id UUID`, `reason TEXT`, `created_at TIMESTAMPTZ`
   - Index: `(order_id, created_at)`
7. **`payments` & `payment_events`**
   - `payments`: PK `id UUID`, FK `order_id UUID UNIQUE REFERENCES orders(id)`, `amount INT NOT NULL`, `status TEXT NOT NULL` (`CHECK (status IN ('PENDING','PAID','FAILED','REFUND_REQUIRED'))`), `refund_flagged_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
   - `payment_events`: PK `id UUID`, `event_id TEXT UNIQUE NOT NULL`, `event_type TEXT NOT NULL`, `order_id UUID`, `amount INT NOT NULL`, `signature_timestamp BIGINT NOT NULL`, `payload_hash TEXT NOT NULL`, `processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
   - Constraint: `UNIQUE (event_id)` guarantees idempotent webhook processing even under concurrent retries.
8. **`dispatch_offers`**
   - PK: `id UUID`
   - FKs: `order_id UUID REFERENCES orders(id)`, `rider_id UUID REFERENCES riders(id)`
   - Columns: `status TEXT NOT NULL`, `round INT NOT NULL`, `distance_meters DOUBLE PRECISION`, `expires_at TIMESTAMPTZ NOT NULL`, `responded_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`
   - Constraints:
     - `CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED'))`
     - **Partial unique index**: `UNIQUE (order_id) WHERE status IN ('PENDING','ACCEPTED')` (at most ONE active or accepted offer per order)
   - Indexes: `(rider_id, status, expires_at)`, `(status, expires_at)` (for expiration sweeper)
9. **`dispatch_outbox`**
   - PK: `id BIGSERIAL`, FK: `order_id UUID REFERENCES orders(id)`
   - Columns: `dispatch_round INT NOT NULL`, `payload JSONB NOT NULL`, `status TEXT NOT NULL DEFAULT 'PENDING'`, `attempts INT NOT NULL DEFAULT 0`, `created_at TIMESTAMPTZ`, `published_at TIMESTAMPTZ`
   - Constraints: `UNIQUE (order_id, dispatch_round)`
   - Index: `(status, created_at) WHERE status = 'PENDING'`

---

## 6. Dispatch Concurrency Strategy (with example)

We defend every invariant in PostgreSQL (source of truth), not in memory or Redis alone:

1. **No double assignment**: Partial unique index on `dispatch_offers(order_id) WHERE status IN ('PENDING','ACCEPTED')` + locking the `orders` row with `SELECT ... FROM orders WHERE id = $1 FOR UPDATE`.
2. **No capacity overflow**: Lock the `riders` row with `SELECT ... FROM riders WHERE id = $1 FOR UPDATE`, verify `active_orders_count < capacity`, and increment atomically. Backed by DB `CHECK (active_orders_count <= capacity)`.
3. **Accept offer & real-time expiry check (`clock_timestamp()`)**:
   - Inside the accept transaction, acquire row locks in strict order: **`orders` → `dispatch_offers` → `riders`**.
   - **After** acquiring all locks, compare `expires_at` against PostgreSQL **`clock_timestamp()`** (not `NOW()`, which stays frozen at transaction start time and could miss an expiry that happened while waiting on a lock).
   - If `expires_at <= clock_timestamp()` (or status is already `EXPIRED`): mark `dispatch_offers.status = 'EXPIRED'`, bump `orders.dispatch_round`, insert the next `dispatch_outbox` row, **COMMIT** the transaction, and then return HTTP `409 Conflict` (`OFFER_EXPIRED`).
4. **Offer expiry sweeper (atomic handoff)**:
   - Finds overdue `PENDING` offers (`expires_at <= clock_timestamp()`).
   - For each, inside a single transaction (locking `orders` → `dispatch_offers`): marks the offer `EXPIRED`, bumps `orders.dispatch_round`, and inserts the next `dispatch_outbox` row. An order is never left stranded after an expiry.
5. **Safe parallel workers, crash recovery & idempotency**:
   - Jobs flow through a Redis Stream consumer group (`XREADGROUP`).
   - Workers call **`XACK` only after the PostgreSQL transaction commits**.
   - A periodic **`XAUTOCLAIM`** loop reclaims stuck messages left unacked by crashed workers.
   - Every dispatch job is **idempotent**: before creating a `PENDING` offer, the worker locks `orders`, verifies `dispatch_round == job.dispatch_round`, `status == 'READY'`, and `assigned_rider_id IS NULL`. Running the same job twice is a safe no-op (`dispatch_outbox` is unique on `(order_id, dispatch_round)` and `dispatch_offers` has the partial unique index).
6. **No deadlocks**: Every transaction acquires row locks in the exact same order: **`orders` → `dispatch_offers` → `riders`**.

**Concrete example (lock-wait expiry race):**
Rider A receives an offer expiring at `12:00:30.000`. At `12:00:29.950`, Rider A taps "Accept" — Transaction 1 starts (`NOW()` = `12:00:29.950`), and waits 100ms on a row lock held by another transaction. When Transaction 1 acquires the lock at `12:00:30.050`:
- If we checked `NOW()`, `12:00:29.950 < 12:00:30.000` would wrongly **accept** an expired offer!
- Because we check `clock_timestamp()` after locking, PostgreSQL sees `12:00:30.050 >= 12:00:30.000`. It updates the offer to `EXPIRED`, bumps `dispatch_round`, inserts the next `dispatch_outbox` job, **commits**, and returns HTTP `409 Conflict` (`OFFER_EXPIRED`).

**Concrete example (rider capacity race):**
Suppose Rider A has `capacity = 1`, `active_orders_count = 0`, and taps "Accept" on two offers simultaneously:
- Tx 1 locks `order 1` → `offer 1` → `rider A`, sees `0 < 1`, accepts offer 1, sets `active_orders_count = 1`, commits.
- Tx 2 waits on the `rider A` lock, then reads `1 == 1`. It rejects with HTTP `409 Conflict` (`RIDER_CAPACITY_FULL`), marks offer 2 `CANCELLED`, and enqueues the next dispatch round for Order 2.

---

## 7. Roadmap (Phases 2–8)

- **Phase 2 – Project setup** *(COMPLETE)*: Initialize `package.json`, `tsconfig.json`, `docker-compose.yml` (Postgres + Redis), `.env.example`, config loader, logger, migration runner, and initial SQL migrations.
- **Phase 3 – Core backend** *(COMPLETE)*: `POST /api/auth/register` & `POST /api/auth/login` (blocking public `ADMIN`), RBAC with `actor_id` mapping, configurable rate limiting, consistent error handling, `POST /api/eval/actors`, order CRUD + `Idempotency-Key` hash conflict check + strict state machine + outbox insert, and signed payment webhook (amount check, single tx, monotonic success, refund flag for cancelled orders).
- **Phase 4 – Dispatch engine** *(COMPLETE)*: Rider GPS ingestion (`Redis GEO` + 60s heartbeat + offline sweeper + out-of-order guard), eval actor Redis seeding, outbox relay (`FOR UPDATE SKIP LOCKED`), Redis Stream dispatch worker (`XREADGROUP`, `XACK` after commit, `XAUTOCLAIM`, idempotent jobs), 30s offers, safe concurrent accept endpoint (`clock_timestamp()` after locks + commit `EXPIRED`), reject endpoint, atomic expiry sweeper (expire + next outbox in one tx), and `003_dispatch_indexes.sql`. Verified against real PostgreSQL + Redis Cloud (`20/20` tests passing + live worker E2E).
- **Phase 5 – Real-time tracking** *(COMPLETE)*: Approximate Haversine ETA utility with movement/interval throttling, Redis Pub/Sub event distribution (`track:order:<orderId>`) with one shared subscriber and one shared heartbeat timer per API instance, automatic re-subscribe on reconnect, authorized SSE endpoint `GET /api/orders/:id/track` (no query-string tokens, `Last-Event-ID`, authoritative PostgreSQL snapshot, `connected`/`order_status`/`rider_location`/`eta_update`/`order_completed`/`tracking_error` events, graceful shutdown), OpenAPI documentation at `/docs`, and multi-instance integration tests (`26/26` tests passing).
- **Phase 6 – AI support** *(COMPLETE)*: Tool-based customer support at `POST /api/support/chat` (and mandatory alias `POST /api/support/ask`) with 5 authorization-enforced backend tools (`get_customer_orders`, `get_order_status`, `get_rider_location`, `get_order_eta` reusing Phase 5 ETA, `get_order_delay_information` classifying delay strictly from DB timestamps without claiming an unverified SLA), Redis-backed per-customer conversation context with TTL and history limit, pluggable AI provider abstraction (`fallback | gemini | openai`) with startup validation, timeouts, and safe deterministic fallback, dedicated rate limiting, OpenAPI docs at `/docs`, and unit/integration tests (`34/34` tests passing).
- **Phase 7 – Testing** *(COMPLETE)*: Dedicated concurrency & recovery suite (`npm run test:concurrency`, 6/6 passing) verifying duplicate dispatch, capacity overflow, duplicate accepts, expiry-vs-accept race, multi-worker dispatch, `XAUTOCLAIM` crash recovery, and DB rollback; reusable 100-rider / 300-order load simulator (`npm run test:load`) achieving `300/300` orders delivered in `27.2s` with **`0` duplicate assignments** and **`0` capacity violations**. Full results documented in [PHASE7_TESTING.md](PHASE7_TESTING.md). Regular suite `npm test` (`34/34` passing).
- **Phase 8 – Deployment & documentation**: Final Dockerfile + Docker Compose, complete Swagger UI at `/docs`, simulator script (`scripts/simulator.ts`), and detailed README with API examples and architecture notes.

---

## 8. Risks & How to Handle Them

| Risk | Mitigation |
| --- | --- |
| **Raw body altered by JSON parser before HMAC check** | Mount `express.raw({ type: 'application/json' })` specifically on `POST /api/payments/webhook` and verify HMAC against the exact byte buffer. |
| **Clock drift between webhook sender and server** | Configurable tolerance window (`PAYMENT_WEBHOOK_TOLERANCE_SECONDS=300`) compared using UTC unix seconds. |
| **Stuck/unacked dispatch jobs after worker crash** | `XACK` only after DB commit; periodic `XAUTOCLAIM` reclaims idle pending messages; all jobs are idempotent. |
| **Ghost/offline riders still inside Redis GEO** | Store a 60s TTL heartbeat key per rider; dispatch filters out any GEO candidate whose heartbeat key is missing and removes them from `riders:geo`. |
| **Lost dispatch jobs if Redis restarts or drops** | Transactional outbox (`dispatch_outbox`) in PostgreSQL ensures every `READY` order and every offer expiry eventually reaches Redis Streams. |
| **Deadlocks under heavy parallel accepts** | Enforce strict lock order (`orders` → `dispatch_offers` → `riders`) and retry cleanly on transient Postgres deadlock errors (`40P01`). |
| **Rate limiter blocking automated evaluation / load tests** | Make rate limiting configurable via `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, and `RATE_LIMIT_MAX_REQUESTS`. |
| **SSE connections leaking memory on disconnect** | Listen to `req.on('close')`, clean up heartbeat intervals and Redis Pub/Sub listeners immediately. |
| **AI inventing status/location when LLM key is absent** | Use strict DB-backed tool responses and a deterministic grounded formatter when no LLM API key is configured. |

---

## 9. Unclear Points in the Brief & Assumptions

1. **Order creation payload fields**: The brief specifies the order *response* must include `{ id, status, total }` but not the exact request body. *Assumption:* `POST /api/orders` accepts `{ restaurant_id, total, delivery_lat?, delivery_lng?, items? }` (defaulting delivery location from customer record if omitted).
2. **Webhook timestamp freshness window & secret**: The brief gives test secret `whsec_aiopen_r2_test` and requires timestamp freshness. *Assumption:* Read secret from `PAYMENT_WEBHOOK_SECRET` env var (never hardcoded in production code; set in `.env.example`/tests) with a default tolerance of `±300` seconds.
3. **Rider search radius & retry when no riders are available**: The brief doesn't specify search radius or retry policy. *Assumption:* Expand search radius progressively (`3km → 6km → 12km`), exclude riders who already received an offer for that order in the current pass, and retry after a short backoff up to a configurable max attempts.
4. **Who can transition order statuses**: *Assumption:* `RESTAURANT` transitions `PLACED → ACCEPTED` (only if `payment_status = 'PAID'`), `ACCEPTED → READY`, and can cancel before `PICKED_UP`; `RIDER` (assigned only) transitions `READY → PICKED_UP → DELIVERED`; `CUSTOMER` can cancel while `PLACED`; `ADMIN` follows the exact same legal transitions with no illegal-transition bypass.
5. **Offer acceptance HTTP status for expired/invalid offers**: *Assumption:* Return HTTP `409 Conflict` with clear machine-readable codes (`OFFER_EXPIRED`, `ORDER_ALREADY_ASSIGNED`, `RIDER_CAPACITY_FULL`, `OFFER_NOT_FOUND`).
6. **AI Support provider**: No specific LLM vendor or API key is specified. *Assumption:* Build a clean tool-calling adapter supporting Gemini/OpenAI via env vars, plus a deterministic DB-grounded fallback so tests and evaluators work reliably even without an external LLM key.
7. **Capacity decrement timing**: *Assumption:* `active_orders_count` increments when a rider accepts an offer and decrements when that order reaches `DELIVERED` or `CANCELLED`.
8. **Automated evaluation token auth**: *Assumption:* `POST /api/eval/actors` generates signed JWTs with the exact same secret and `actor_id` format as `/api/auth/login` so the returned tokens work on all protected endpoints, and seeds initial rider locations near the requested `{ lat, lng }` in both PostgreSQL and Redis GEO with active heartbeats so they are immediately `ONLINE`.
