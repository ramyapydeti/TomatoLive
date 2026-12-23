import './setupEnv';
import { before, beforeEach, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { computeWebhookSignature } from '../../src/common/utils/crypto';
import { processDispatchJob } from '../../src/modules/dispatch/dispatch.service';
import { TrackingHub } from '../../src/modules/tracking/tracking.hub';
import { clearEtaThrottle } from '../../src/modules/tracking/tracking.events';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

interface SseClientHandle {
  events: ParsedSseEvent[];
  waitForEvent: (
    predicate: (e: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ParsedSseEvent>;
  close: () => void;
}

function signedWebhook(payload: object) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature(WEBHOOK_SECRET, ts, raw);
  return { raw, header: `t=${ts},v1=${sig}` };
}

function openSseStream(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<SseClientHandle> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseUrl}${path}`, { headers }, (res) => {
      const events: ParsedSseEvent[] = [];
      const waiters: Array<() => void> = [];
      let buffer = '';

      const notify = () => {
        const current = waiters.splice(0, waiters.length);
        for (const fn of current) fn();
      };

      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const rawBlock = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!rawBlock.trim() || rawBlock.startsWith(':')) continue;

          let id: string | undefined;
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          const dataRaw = dataLines.join('\n');
          events.push({
            id,
            event,
            data: dataRaw ? (JSON.parse(dataRaw) as Record<string, unknown>) : {},
          });
          notify();
        }
      });

      resolve({
        events,
        waitForEvent: (predicate, timeoutMs = 4000) => {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              rejWait(
                new Error(
                  `Timed out waiting for SSE event. Received: ${JSON.stringify(
                    events.map((e) => ({ event: e.event, method: e.data.method, status: e.data.status })),
                  )}`,
                ),
              );
            }, timeoutMs);
            const check = () => {
              const found = events.find(predicate);
              if (found) {
                clearTimeout(timer);
                resWait(found);
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        },
        close: () => {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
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
      100,
    );
    cursor = nextCursor;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

async function truncateTestDb(): Promise<void> {
  await pool.query(`
    TRUNCATE TABLE
      dispatch_decisions,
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

async function startServer(hub: TrackingHub) {
  const app = createApp({ trackingHub: hub });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await hub.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const EXPECTED_ETA_KEYS = [
  'distance_meters',
  'estimated_arrival_at',
  'eta_minutes',
  'eta_seconds',
  'method',
  'order_id',
  'timestamp',
];

describe('Phase 8.6 unified SSE ETA consistency & tracking reliability', () => {
  const hub = new TrackingHub({ name: 'p86-hub', heartbeatIntervalMs: 5000 });
  let srv: Awaited<ReturnType<typeof startServer>>;

  before(async () => {
    await ensureRedisConnected(redis);
    srv = await startServer(hub);
  });

  beforeEach(async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();
  });

  after(async () => {
    await srv.close();
    await cleanupPrefixedRedisKeys();
    await pool.end();
    redis.disconnect();
  });

  it('uses consistent two-leg ETA on READY and single-leg ETA on PICKED_UP for both initial snapshot and live updates', async () => {
    const actors = await request(srv.app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const [cust1, cust2] = actors.body.customers;
    const rider = actors.body.riders[0];

    await pool.query(`UPDATE restaurants SET lat = 16.52, lng = 80.62 WHERE id = $1`, [rest.id]);
    const ordRes = await request(srv.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ restaurant_id: rest.id, total: 500, delivery_lat: 16.54, delivery_lng: 80.64 });
    const orderId: string = ordRes.body.id;
    clearEtaThrottle(orderId);

    // Other customer still denied (403)
    assert.equal(
      (
        await request(srv.app)
          .get(`/api/orders/${orderId}/track`)
          .set('Authorization', `Bearer ${cust2.token}`)
      ).status,
      403,
    );

    const hook = signedWebhook({
      id: 'evt_p86_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 500 },
    });
    await request(srv.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', hook.header)
      .send(hook.raw);

    await request(srv.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(srv.app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    await request(srv.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.50, lng: 80.60 });

    const job = await processDispatchJob({ order_id: orderId, dispatch_round: 1 });
    assert.equal(job.action, 'OFFER_CREATED');
    await request(srv.app)
      .post(`/api/riders/${rider.id}/offers/${job.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    let streamReady: SseClientHandle | null = null;
    let streamPicked: SseClientHandle | null = null;
    try {
      // 1. READY initial SSE snapshot -> two-leg ETA with exact legacy payload keys
      streamReady = await openSseStream(srv.baseUrl, `/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${cust1.token}`,
      });
      const initReadyEta = await streamReady.waitForEvent((e) => e.event === 'eta_update');
      assert.equal(initReadyEta.data.method, 'haversine_straight_line_two_leg');
      assert.deepEqual(Object.keys(initReadyEta.data).sort(), EXPECTED_ETA_KEYS);

      // 2. READY live GPS update -> also two-leg ETA
      await request(srv.app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 16.51, lng: 80.61 });
      const liveReadyEta = await streamReady.waitForEvent(
        (e) =>
          e.event === 'eta_update' &&
          e.data.distance_meters !== initReadyEta.data.distance_meters,
      );
      assert.equal(liveReadyEta.data.method, 'haversine_straight_line_two_leg');

      // 3. Reconnect resubscription stays healthy (deterministic waitForResubscribe)
      const sub = hub.getSubscriberClient();
      assert.ok(sub);
      const reconnected = new Promise<void>((resolve) => sub.once('ready', () => resolve()));
      sub.disconnect(true);
      await reconnected;
      await hub.waitForResubscribe();

      // 4. Transition to PICKED_UP -> live GPS update switches to single-leg ETA
      await request(srv.app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'PICKED_UP' });
      await request(srv.app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 16.525, lng: 80.625 });

      const livePickedEta = await streamReady.waitForEvent(
        (e) => e.event === 'eta_update' && e.data.method === 'haversine_straight_line',
      );
      assert.deepEqual(Object.keys(livePickedEta.data).sort(), EXPECTED_ETA_KEYS);

      // 5. PICKED_UP initial SSE snapshot -> also single-leg ETA
      streamPicked = await openSseStream(srv.baseUrl, `/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${cust1.token}`,
      });
      const initPickedEta = await streamPicked.waitForEvent((e) => e.event === 'eta_update');
      assert.equal(initPickedEta.data.method, 'haversine_straight_line');
    } finally {
      streamReady?.close();
      streamPicked?.close();
    }
  });

  it('suppresses ETA on stale/missing GPS in initial snapshot and restores it on fresh GPS', async () => {
    const actors = await request(srv.app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const rider = actors.body.riders[0];

    await pool.query(`UPDATE restaurants SET lat = 16.52, lng = 80.62 WHERE id = $1`, [rest.id]);
    const ordRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, assigned_rider_id, status, payment_status, total,
         delivery_lat, delivery_lng, dispatch_status, dispatch_round,
         accepted_at, ready_at, assigned_at
       ) VALUES (
         $1, $2, $3, 'READY', 'PAID', 500,
         16.54, 80.64, 'ASSIGNED', 1,
         clock_timestamp() - interval '10 minutes',
         clock_timestamp() - interval '5 minutes',
         clock_timestamp() - interval '2 minutes'
       ) RETURNING id`,
      [cust.id, rest.id, rider.id],
    );
    const orderId = ordRes.rows[0].id;
    clearEtaThrottle(orderId);

    // Set rider GPS stale (> 180s)
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.5, last_lng = 80.6, last_location_at = clock_timestamp() - interval '300 seconds' WHERE id = $1`,
      [rider.id],
    );

    let stream: SseClientHandle | null = null;
    try {
      stream = await openSseStream(srv.baseUrl, `/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${cust.token}`,
      });
      // Wait for initial order_status snapshot; eta_update MUST NOT be emitted
      await stream.waitForEvent((e) => e.event === 'order_status');
      assert.equal(
        stream.events.filter((e) => e.event === 'eta_update').length,
        0,
      );

      // Fresh GPS push arrives -> restores ETA immediately with two-leg method
      await request(srv.app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 16.51, lng: 80.61 });

      const restoredEta = await stream.waitForEvent((e) => e.event === 'eta_update');
      assert.equal(restoredEta.data.method, 'haversine_straight_line_two_leg');
    } finally {
      stream?.close();
    }
  });

  it('does not emit ETA through SSE for future-dated GPS accepted by ingestion tolerance', async () => {
    const actors = await request(srv.app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const rider = actors.body.riders[0];

    await pool.query(`UPDATE restaurants SET lat = 16.52, lng = 80.62 WHERE id = $1`, [rest.id]);
    const ordRes = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, assigned_rider_id, status, payment_status, total,
         delivery_lat, delivery_lng, dispatch_status, dispatch_round,
         accepted_at, ready_at, assigned_at
       ) VALUES (
         $1, $2, $3, 'READY', 'PAID', 500,
         16.54, 80.64, 'ASSIGNED', 1,
         clock_timestamp() - interval '10 minutes',
         clock_timestamp() - interval '5 minutes',
         clock_timestamp() - interval '2 minutes'
       ) RETURNING id`,
      [cust.id, rest.id, rider.id],
    );
    const orderId = ordRes.rows[0].id;
    clearEtaThrottle(orderId);

    // Push a +30s future-dated GPS ping (within locations.service.ts +60s tolerance)
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    const locRes = await request(srv.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.505, lng: 80.605, recorded_at: futureIso });
    assert.equal(locRes.status, 200);

    let stream: SseClientHandle | null = null;
    try {
      stream = await openSseStream(srv.baseUrl, `/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${cust.token}`,
      });
      await stream.waitForEvent((e) => e.event === 'rider_location');
      assert.equal(
        stream.events.filter((e) => e.event === 'eta_update').length,
        0,
      );

      // Subsequent future-dated push while subscribed must also omit eta_update
      const futureIso2 = new Date(Date.now() + 45_000).toISOString();
      await request(srv.app)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 16.515, lng: 80.615, recorded_at: futureIso2 });

      await stream.waitForEvent(
        (e) => e.event === 'rider_location' && e.data.lat === 16.515,
      );
      assert.equal(
        stream.events.filter((e) => e.event === 'eta_update').length,
        0,
      );
    } finally {
      stream?.close();
    }
  });
});
