import './loadTestEnv';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createApp } from '../src/app';
import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import { ensureRedisConnected, redis } from '../src/config/redis';
import { computeWebhookSignature } from '../src/common/utils/crypto';
import { startDispatchWorker } from '../src/modules/dispatch/dispatch.worker';
import { ridersGeoKey } from '../src/modules/locations/locations.service';
import { defaultTrackingHub } from '../src/modules/tracking/tracking.hub';
import { LatencyRecorder } from './metrics';

const NUM_RIDERS = Number(process.env.SIM_RIDERS || 100);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS || 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS || 50);
const NUM_ORDERS = Number(process.env.SIM_ORDERS || 300);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const NUM_WORKERS = Number(process.env.SIM_WORKERS || 2);
const HTTP_CONCURRENCY = Number(process.env.SIM_CONCURRENCY || 10);
const CENTER_LAT = Number(process.env.SIM_CENTER_LAT || 16.5062);
const CENTER_LNG = Number(process.env.SIM_CENTER_LNG || 80.648);
const MAX_WAIT_MS = Number(process.env.SIM_MAX_WAIT_MS || 120_000);

interface Actor {
  id: string;
  token: string;
  capacity?: number;
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      await fn(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

async function httpJson<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  path: string,
  options?: {
    body?: object;
    rawBody?: string;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; data: T }> {
  const payload =
    options?.rawBody !== undefined
      ? options.rawBody
      : options?.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options?.headers ?? {}),
    },
    body: payload,
  });

  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = {} as T;
  }
  return { status: res.status, data };
}

async function cleanupPrefixedRedisKeys(): Promise<void> {
  const prefix = env.REDIS_KEY_PREFIX;
  if (!prefix) return;
  await ensureRedisConnected(redis);
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      'MATCH',
      `${prefix}*`,
      'COUNT',
      200,
    );
    cursor = nextCursor;
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } while (cursor !== '0');
}

async function truncateTestDb(): Promise<void> {
  await pool.query(`
    TRUNCATE TABLE
      dispatch_outbox,
      dispatch_offers,
      payment_events,
      payments,
      order_events,
      orders,
      riders,
      restaurants,
      customers,
      users
    RESTART IDENTITY CASCADE
  `);
}

async function requeueExhaustedOrders(): Promise<number> {
  const res = await pool.query<{ id: string; restaurant_id: string; dispatch_round: number }>(
    `WITH candidates AS (
       SELECT id, restaurant_id, dispatch_round
       FROM orders
       WHERE status = 'READY'
         AND assigned_rider_id IS NULL
         AND dispatch_status = 'EXHAUSTED'
       LIMIT 100
       FOR UPDATE SKIP LOCKED
     ),
     bumped AS (
       UPDATE orders o
       SET dispatch_status = 'QUEUED',
           dispatch_round = o.dispatch_round + 1,
           updated_at = clock_timestamp()
       FROM candidates c
       WHERE o.id = c.id
       RETURNING o.id, o.restaurant_id, o.dispatch_round
     )
     INSERT INTO dispatch_outbox (order_id, dispatch_round, payload, status)
     SELECT
       b.id,
       b.dispatch_round,
       jsonb_build_object(
         'order_id', b.id,
         'restaurant_id', b.restaurant_id,
         'dispatch_round', b.dispatch_round,
         'reason', 'SIMULATOR_RETRY_AFTER_CAPACITY_FREED'
       ),
       'PENDING'
     FROM bumped b
     ON CONFLICT (order_id, dispatch_round) DO NOTHING
     RETURNING order_id`,
  );
  return res.rowCount ?? 0;
}

async function main(): Promise<void> {
  const overallStart = performance.now();

  const orderCreateLatency = new LatencyRecorder();
  const readyLatency = new LatencyRecorder();
  const locationLatency = new LatencyRecorder();
  const acceptLatency = new LatencyRecorder();
  const pgQueryLatency = new LatencyRecorder();
  const redisOpLatency = new LatencyRecorder();

  let failedOps = 0;

  await ensureRedisConnected(redis);
  await cleanupPrefixedRedisKeys();
  await truncateTestDb();

  // Start API server on ephemeral port (no conflict with port 3000)
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Start N concurrent dispatch workers
  const workers = await Promise.all(
    Array.from({ length: NUM_WORKERS }, (_, i) =>
      startDispatchWorker({
        consumerName: `sim-worker-${i + 1}`,
        pollIntervalMs: 500,
        sweepIntervalMs: 1000,
        streamBlockMs: 500,
        reclaimIdleMs: 15000,
      }),
    ),
  );

  try {
    // 1. Baseline PostgreSQL & Redis micro-benchmarks
    for (let i = 0; i < 15; i++) {
      await pgQueryLatency.measure(() => pool.query('SELECT 1'));
      await redisOpLatency.measure(() => redis.ping());
    }

    // 2. Seed actors via official /api/eval/actors endpoint
    const seedRes = await httpJson<{
      riders: Actor[];
      restaurants: Actor[];
      customers: Actor[];
    }>(baseUrl, 'POST', '/api/eval/actors', {
      body: {
        riders: NUM_RIDERS,
        restaurants: NUM_RESTAURANTS,
        customers: NUM_CUSTOMERS,
        near: { lat: CENTER_LAT, lng: CENTER_LNG },
        rider_capacity: RIDER_CAPACITY,
      },
    });
    if (seedRes.status !== 201) {
      throw new Error(`Failed to seed actors: HTTP ${seedRes.status}`);
    }
    const { riders, restaurants, customers } = seedRes.data;
    const riderTokenById = new Map(riders.map((r) => [r.id, r.token]));

    // Sample Redis GEOSEARCH latency against the seeded 100 riders
    for (let i = 0; i < 10; i++) {
      await redisOpLatency.measure(() =>
        redis.geosearch(
          ridersGeoKey(),
          'FROMLONLAT',
          CENTER_LNG,
          CENTER_LAT,
          'BYRADIUS',
          6,
          'km',
          'ASC',
          'COUNT',
          50,
          'WITHDIST',
        ),
      );
    }

    // 3. Create, pay, accept, and mark READY all orders with bounded concurrency
    const createWindowStart = performance.now();
    const orderIds: string[] = [];
    const orderIndices = Array.from({ length: NUM_ORDERS }, (_, i) => i);

    await runPool(orderIndices, HTTP_CONCURRENCY, async (idx) => {
      const customer = customers[idx % customers.length];
      const restaurant = restaurants[idx % restaurants.length];
      const total = 200 + (idx % 10) * 50;

      const created = await orderCreateLatency.measure(() =>
        httpJson<{ id: string }>(baseUrl, 'POST', '/api/orders', {
          headers: {
            Authorization: `Bearer ${customer.token}`,
            'Idempotency-Key': `sim-${idx}`,
          },
          body: {
            restaurant_id: restaurant.id,
            total,
            delivery_lat: CENTER_LAT + ((idx % 10) * 0.002 - 0.01),
            delivery_lng: CENTER_LNG + ((Math.floor(idx / 10) % 10) * 0.002 - 0.01),
          },
        }),
      );

      if (created.status !== 201 || !created.data.id) {
        failedOps += 1;
        return;
      }
      const orderId = created.data.id;
      orderIds.push(orderId);

      const raw = JSON.stringify({
        id: `sim_pay_${idx}_${Date.now()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: total },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = computeWebhookSignature(env.PAYMENT_WEBHOOK_SECRET, ts, raw);
      const paid = await httpJson(baseUrl, 'POST', '/api/payments/webhook', {
        rawBody: raw,
        headers: { 'X-Signature': `t=${ts},v1=${sig}` },
      });
      if (paid.status !== 200) {
        failedOps += 1;
        return;
      }

      const acc = await httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
        headers: { Authorization: `Bearer ${restaurant.token}` },
        body: { status: 'ACCEPTED' },
      });
      if (acc.status !== 200) {
        failedOps += 1;
        return;
      }

      const ready = await readyLatency.measure(() =>
        httpJson(baseUrl, 'POST', `/api/orders/${orderId}/status`, {
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: { status: 'READY' },
        }),
      );
      if (ready.status !== 200) {
        failedOps += 1;
      }
    });
    const createWindowMs = performance.now() - createWindowStart;

    // 4. Sample rider GPS location updates while orders are being dispatched
    const gpsSampleRiders = riders.slice(0, Math.min(20, riders.length));
    const gpsStart = performance.now();
    await runPool(gpsSampleRiders, Math.min(5, HTTP_CONCURRENCY), async (r, i) => {
      const res = await locationLatency.measure(() =>
        httpJson(baseUrl, 'POST', `/api/riders/${r.id}/location`, {
          headers: { Authorization: `Bearer ${r.token}` },
          body: {
            lat: CENTER_LAT + (i % 5) * 0.001,
            lng: CENTER_LNG + Math.floor(i / 5) * 0.001,
          },
        }),
      );
      if (res.status !== 200) failedOps += 1;
    });
    const gpsWindowMs = performance.now() - gpsStart;

    // 5. Async dispatch loop: riders accept offers & complete deliveries to free capacity
    const dispatchStart = performance.now();
    let maxConcurrentCapacityObserved = 0;

    while (performance.now() - dispatchStart < MAX_WAIT_MS) {
      // Find pending unexpired offers in DB (low Redis cost; acceptance still goes via HTTP API)
      const pendingOffers = await pgQueryLatency.measure(() =>
        pool.query<{ id: string; rider_id: string; order_id: string }>(
          `SELECT id, rider_id, order_id
           FROM dispatch_offers
           WHERE status = 'PENDING' AND expires_at > clock_timestamp()
           ORDER BY created_at ASC
           LIMIT 30`,
        ),
      );

      if (pendingOffers.rows.length > 0) {
        await runPool(pendingOffers.rows, HTTP_CONCURRENCY, async (offer) => {
          const token = riderTokenById.get(offer.rider_id);
          if (!token) return;
          const res = await acceptLatency.measure(() =>
            httpJson(
              baseUrl,
              'POST',
              `/api/riders/${offer.rider_id}/offers/${offer.id}/accept`,
              { headers: { Authorization: `Bearer ${token}` } },
            ),
          );
          if (res.status !== 200 && res.status !== 409) {
            failedOps += 1;
          }
        });
      }

      // Check peak observed active_orders_count across riders
      const capCheck = await pool.query<{ max_active: number }>(
        `SELECT COALESCE(MAX(active_orders_count), 0)::int AS max_active FROM riders`,
      );
      if (capCheck.rows[0].max_active > maxConcurrentCapacityObserved) {
        maxConcurrentCapacityObserved = capCheck.rows[0].max_active;
      }

      // Riders pick up and deliver assigned orders so capacity frees up for orders 201..300
      const assigned = await pool.query<{
        id: string;
        status: string;
        assigned_rider_id: string;
      }>(
        `SELECT id, status, assigned_rider_id
         FROM orders
         WHERE assigned_rider_id IS NOT NULL
           AND status IN ('READY', 'PICKED_UP')
         LIMIT 40`,
      );

      if (assigned.rows.length > 0) {
        await runPool(assigned.rows, HTTP_CONCURRENCY, async (ord) => {
          const token = riderTokenById.get(ord.assigned_rider_id);
          if (!token) return;
          if (ord.status === 'READY') {
            await httpJson(baseUrl, 'POST', `/api/orders/${ord.id}/status`, {
              headers: { Authorization: `Bearer ${token}` },
              body: { status: 'PICKED_UP' },
            });
          }
          await httpJson(baseUrl, 'POST', `/api/orders/${ord.id}/status`, {
            headers: { Authorization: `Bearer ${token}` },
            body: { status: 'DELIVERED' },
          });
        });
      }

      // Re-queue EXHAUSTED orders once capacity frees up
      await requeueExhaustedOrders();

      const progress = await pool.query<{
        delivered: string;
        cancelled: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'DELIVERED') AS delivered,
           COUNT(*) FILTER (WHERE status = 'CANCELLED') AS cancelled
         FROM orders`,
      );
      const completed =
        Number(progress.rows[0].delivered) + Number(progress.rows[0].cancelled);
      if (completed >= orderIds.length) {
        break;
      }

      await new Promise((r) => setTimeout(r, 300));
    }
    const dispatchElapsedMs = performance.now() - dispatchStart;

    // 6. Authoritative SQL invariant & latency audit
    const statsRes = await pool.query<{
      orders_created: string;
      orders_assigned: string;
      orders_delivered: string;
      orders_unassigned: string;
      offers_created: string;
      offers_accepted: string;
      offers_expired: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM orders) AS orders_created,
         (SELECT COUNT(*) FROM orders WHERE assigned_rider_id IS NOT NULL) AS orders_assigned,
         (SELECT COUNT(*) FROM orders WHERE status = 'DELIVERED') AS orders_delivered,
         (SELECT COUNT(*) FROM orders WHERE assigned_rider_id IS NULL) AS orders_unassigned,
         (SELECT COUNT(*) FROM dispatch_offers) AS offers_created,
         (SELECT COUNT(*) FROM dispatch_offers WHERE status = 'ACCEPTED') AS offers_accepted,
         (SELECT COUNT(*) FROM dispatch_offers WHERE status = 'EXPIRED') AS offers_expired`,
    );

    const dupAssignments = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT order_id FROM dispatch_offers
         WHERE status = 'ACCEPTED'
         GROUP BY order_id
         HAVING COUNT(*) > 1
       ) d`,
    );

    const capacityViolations = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM riders WHERE active_orders_count > capacity OR active_orders_count < 0`,
    );

    const dispatchLatencies = await pool.query<{
      avg_offer_ms: number | null;
      p50_offer_ms: number | null;
      p95_offer_ms: number | null;
      max_offer_ms: number | null;
      avg_assign_ms: number | null;
      p95_assign_ms: number | null;
    }>(
      `SELECT
         ROUND(AVG(EXTRACT(EPOCH FROM (d.created_at - o.ready_at)) * 1000)::numeric, 2)::float AS avg_offer_ms,
         ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (d.created_at - o.ready_at)) * 1000)::numeric, 2)::float AS p50_offer_ms,
         ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (d.created_at - o.ready_at)) * 1000)::numeric, 2)::float AS p95_offer_ms,
         ROUND(MAX(EXTRACT(EPOCH FROM (d.created_at - o.ready_at)) * 1000)::numeric, 2)::float AS max_offer_ms,
         ROUND(AVG(EXTRACT(EPOCH FROM (o.assigned_at - o.ready_at)) * 1000)::numeric, 2)::float AS avg_assign_ms,
         ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (o.assigned_at - o.ready_at)) * 1000)::numeric, 2)::float AS p95_assign_ms
       FROM orders o
       JOIN dispatch_offers d ON d.order_id = o.id AND d.status = 'ACCEPTED'
       WHERE o.ready_at IS NOT NULL`,
    );

    const totalMs = Math.round(performance.now() - overallStart);
    const s = statsRes.rows[0];
    const summary = {
      config: {
        riders: NUM_RIDERS,
        restaurants: NUM_RESTAURANTS,
        customers: NUM_CUSTOMERS,
        orders: NUM_ORDERS,
        rider_capacity: RIDER_CAPACITY,
        workers: NUM_WORKERS,
        http_concurrency: HTTP_CONCURRENCY,
      },
      outcomes: {
        orders_created: Number(s.orders_created),
        offers_created: Number(s.offers_created),
        offers_accepted: Number(s.offers_accepted),
        offers_expired: Number(s.offers_expired),
        orders_assigned: Number(s.orders_assigned),
        orders_delivered: Number(s.orders_delivered),
        orders_unassigned: Number(s.orders_unassigned),
        failed_operations: failedOps,
        max_concurrent_orders_per_rider_observed: maxConcurrentCapacityObserved,
        duplicate_assignments: Number(dupAssignments.rows[0].cnt),
        capacity_violations: Number(capacityViolations.rows[0].cnt),
      },
      timing: {
        total_execution_ms: totalMs,
        order_pipeline_window_ms: Math.round(createWindowMs),
        async_dispatch_window_ms: Math.round(dispatchElapsedMs),
        orders_per_sec_dispatched: Number(
          ((Number(s.orders_assigned) / Math.max(dispatchElapsedMs, 1)) * 1000).toFixed(2),
        ),
      },
      api_latency: {
        order_create: orderCreateLatency.summarize(createWindowMs),
        order_mark_ready: readyLatency.summarize(createWindowMs),
        rider_location_update: locationLatency.summarize(gpsWindowMs),
        offer_accept: acceptLatency.summarize(dispatchElapsedMs),
      },
      infra_latency: {
        postgres_query: pgQueryLatency.summarize(),
        redis_operation: redisOpLatency.summarize(),
      },
      async_dispatch_latency_ms: dispatchLatencies.rows[0],
    };

    console.log(JSON.stringify(summary, null, 2));

    if (summary.outcomes.duplicate_assignments !== 0) {
      throw new Error(`Invariant failed: ${summary.outcomes.duplicate_assignments} duplicate assignments`);
    }
    if (summary.outcomes.capacity_violations !== 0) {
      throw new Error(`Invariant failed: ${summary.outcomes.capacity_violations} capacity violations`);
    }
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
    await defaultTrackingHub.shutdown().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanupPrefixedRedisKeys();
    await pool.end();
    redis.disconnect();
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
