# Phase 8.6 – SSE ETA Consistency & Tracking Reliability (`PHASE8_6_TRACKING_RELIABILITY.md`)

## 1. Root Cause of Phase 8.5 Finding M1
Previously, ETA calculation and GPS freshness checks were duplicated inconsistently across four code paths:
1. Initial SSE snapshot (`buildSnapshotEta()` in [tracking.service.ts](src/modules/tracking/tracking.service.ts)): used two-leg ETA on assigned `READY` orders, but **ignored** stale GPS.
2. Live GPS push (`locations.service.ts` → `maybeComputeEtaUpdate()`): always used **single-leg** ETA even on assigned `READY` orders, and ignored GPS staleness.
3. Offer accept push (`dispatch.service.ts` → `maybeComputeEtaUpdate({ force: true })`): always used **single-leg** ETA even on assigned `READY` orders, and ignored GPS staleness.
4. Customer support ETA tool (`toolGetOrderEta()` in [support.tools.ts](src/modules/support/support.tools.ts)): checked staleness using Node.js `Date.now()` instead of PostgreSQL `clock_timestamp()`.

## 2. Unified ETA Policy (`src/modules/tracking/etaPolicy.ts`)
A single pure helper `evaluateOrderEta()` now governs **all four** paths using PostgreSQL `clock_timestamp()` (`db_now`):

| State / Condition | Result | Method / Reason |
| --- | --- | --- |
| `DELIVERED` / `CANCELLED` | Unavailable | `ORDER_DELIVERED` / `ORDER_CANCELLED` |
| Unassigned | Unavailable | `NO_RIDER_ASSIGNED` |
| `PLACED` / `ACCEPTED` | Unavailable | `ORDER_NOT_READY` |
| Missing rider coords or missing/invalid/future timestamp (`locMs > nowMs`) | Unavailable | `LOCATION_UNAVAILABLE` (`location_age_seconds: null`) |
| Invalid rider/restaurant/delivery coords | Unavailable | `INVALID_COORDINATES` |
| Stale rider GPS (`> SUPPORT_STALE_GPS_WARNING_SECONDS`) | Unavailable | `LOCATION_STALE` (with `location_age_seconds`) |
| Missing restaurant (for `READY`) or delivery coords | Unavailable | `COORDINATES_UNAVAILABLE` |
| `READY` + assigned rider + fresh GPS | Available | `haversine_straight_line_two_leg` (`rider → restaurant → customer`) |
| `PICKED_UP` + fresh GPS | Available | `haversine_straight_line` (`rider → customer`) |

## 3. Files Changed
- **Created:**
  - [etaPolicy.ts](src/modules/tracking/etaPolicy.ts) — shared pure ETA policy.
  - [etaPolicy.test.ts](tests/unit/etaPolicy.test.ts) — 4 unit tests (deterministic clocks, zero sleeps).
  - [phase8_6.tracking.test.ts](tests/integration/phase8_6.tracking.test.ts) — 2 integration tests covering real PostgreSQL + Redis Cloud SSE snapshots, live updates, stale suppression, fresh recovery, payload compatibility, auth, and reconnect resubscription.
  - `PHASE8_6_TRACKING_RELIABILITY.md` — this document.
- **Modified:**
  - [tracking.service.ts](src/modules/tracking/tracking.service.ts) — returns `clock_timestamp() AS db_now` and delegates `buildSnapshotEta()` to `evaluateOrderEta()`.
  - [tracking.events.ts](src/modules/tracking/tracking.events.ts) — delegates `maybeComputeEtaUpdate()` to `evaluateOrderEta()`, clears throttle on `LOCATION_STALE`/`LOCATION_UNAVAILABLE` so recovery publishes immediately, and bypasses throttle when method switches (`READY` → `PICKED_UP`).
  - [locations.service.ts](src/modules/locations/locations.service.ts) — includes `o.status`, `restaurant_lat/lng`, and `clock_timestamp() AS db_now` in the single existing query and passes them to `maybeComputeEtaUpdate()`.
  - [dispatch.service.ts](src/modules/dispatch/dispatch.service.ts) — includes `restaurant_lat/lng` and `clock_timestamp() AS db_now` in the single existing post-commit tracking query and passes them to `maybeComputeEtaUpdate()`.
  - [support.tools.ts](src/modules/support/support.tools.ts) — removes duplicated status/coord/staleness logic and delegates `toolGetOrderEta()` directly to `evaluateOrderEta()` using `snapshot.db_now`.
  - [phase5.test.ts](tests/integration/phase5.test.ts#L421) — updated 1 assertion expecting `haversine_straight_line_two_leg` for a live update on an assigned `READY` order.

## 4. API & SSE Compatibility
- `GET /api/orders/:id/track` route, headers, auth/ownership (`401`/`403`), and event names are unchanged.
- `eta_update` keeps the exact existing 7 keys: `distance_meters`, `estimated_arrival_at`, `eta_minutes`, `eta_seconds`, `method`, `order_id`, `timestamp`.
- When ETA is unavailable (stale/missing/future-dated GPS, invalid coordinates, not ready, unassigned), SSE **omits** `eta_update` rather than fabricating a numeric/null `eta_update` payload.
- **Client stale-ETA expiration contract:** Because SSE omits `eta_update` when ETA becomes unavailable (and no new event name is introduced), consumers should expire their last received ETA once `now - last_eta_timestamp > SUPPORT_STALE_GPS_WARNING_SECONDS` (or `now - rider_location.location_updated_at > SUPPORT_STALE_GPS_WARNING_SECONDS`).
- **Heartbeat semantics:** Periodic `: heartbeat <iso>` SSE comments indicate **connection liveness only**, not GPS freshness or continued ETA validity.
- **Reconnect behavior:** Reconnecting clients receive a fresh authoritative database snapshot (`order_status`, `rider_location`, and `eta_update` only when `evaluateOrderEta()` reports fresh valid coordinates).
- `POST /api/support/ask` and `POST /api/support/chat` keep all existing response keys intact.
- Zero extra DB queries, zero extra Redis calls, and zero migrations added.

## 5. Verification Results
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS** (0 errors)
- `npm test`: **91 / 91 PASS**, 0 fail, 0 skipped across 22 suites (`130,853.92 ms`), including future-dated GPS regression tests (`+1s`, `+60s`, invalid, missing, and SSE `+30s`/`+45s` future ingestion tolerance test).
- `npm run test:concurrency`: **6 / 6 PASS**, 0 fail, 0 skipped (`20,771.27 ms`)
- `git diff --check`: clean (0 whitespace errors; LF→CRLF notices only)
- Load test: **SKIPPED** in Phase 8.6 to conserve external Redis Cloud free-tier command quota (zero dispatch/DB/locking paths changed).

## 6. Remaining Limitations
- Future-dated `rider_last_location_at` (`locMs > nowMs`) returns `{ available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null }`, even if accepted by `locations.service.ts`'s `+60s` ingestion tolerance.
- Straight-line Haversine distance only (no road-network routing, prep/pickup wait buffer, or live traffic data).
- No server-pushed invalidation event is emitted when a previously published ETA ages past `SUPPORT_STALE_GPS_WARNING_SECONDS`; consumers must apply the expiration contract above.
- Docker Compose and live Gemini/OpenAI providers remain **UNTESTED** locally (`AI_PROVIDER=fallback`).
