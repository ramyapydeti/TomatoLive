import './setupEnv';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { signAccessToken } from '../../src/common/middleware/auth';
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
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  events: ParsedSseEvent[];
  comments: string[];
  waitForEvent: (
    predicate: (e: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ParsedSseEvent>;
  waitForComment: (timeoutMs?: number) => Promise<string>;
  waitForEnd: (timeoutMs?: number) => Promise<void>;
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
      const comments: string[] = [];
      const waiters: Array<() => void> = [];
      const commentWaiters: Array<() => void> = [];
      const endWaiters: Array<() => void> = [];
      let ended = false;
      let buffer = '';

      const notify = () => {
        const current = waiters.splice(0, waiters.length);
        for (const fn of current) fn();
      };
      const notifyComments = () => {
        const current = commentWaiters.splice(0, commentWaiters.length);
        for (const fn of current) fn();
      };

      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const rawBlock = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (!rawBlock.trim()) continue;

          if (rawBlock.startsWith(':')) {
            comments.push(rawBlock);
            notifyComments();
            continue;
          }

          let id: string | undefined;
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of rawBlock.split('\n')) {
            if (line.startsWith('id:')) {
              id = line.slice(3).trim();
            } else if (line.startsWith('event:')) {
              event = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          const dataRaw = dataLines.join('\n');
          const data = dataRaw ? (JSON.parse(dataRaw) as Record<string, unknown>) : {};
          events.push({ id, event, data });
          notify();
        }
      });

      res.on('end', () => {
        ended = true;
        while (endWaiters.length > 0) endWaiters.shift()!();
      });

      resolve({
        statusCode: res.statusCode ?? 0,
        headers: res.headers,
        events,
        comments,
        waitForEvent: (predicate, timeoutMs = 4000) => {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              rejWait(
                new Error(
                  `Timed out waiting for SSE event. Received: ${JSON.stringify(
                    events.map((e) => ({ event: e.event, status: e.data.status })),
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
        waitForComment: (timeoutMs = 2000) => {
          if (comments.length > 0) return Promise.resolve(comments[0]);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(
              () => rejWait(new Error('Timed out waiting for SSE heartbeat comment')),
              timeoutMs,
            );
            commentWaiters.push(() => {
              clearTimeout(timer);
              resWait(comments[0]);
            });
          });
        },
        waitForEnd: (timeoutMs = 3000) => {
          if (ended) return Promise.resolve();
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(
              () => rejWait(new Error('Timed out waiting for SSE stream end')),
              timeoutMs,
            );
            endWaiters.push(() => {
              clearTimeout(timer);
              resWait();
            });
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

async function startTestServer(hub: TrackingHub) {
  const app = createApp({ trackingHub: hub });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await hub.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Phase 5 SSE real-time tracking (real PostgreSQL + Redis Cloud Pub/Sub)', () => {
  const hub1 = new TrackingHub({ name: 'test-hub-1', heartbeatIntervalMs: 120 });
  const hub2 = new TrackingHub({ name: 'test-hub-2', heartbeatIntervalMs: 120 });
  let srv1: Awaited<ReturnType<typeof startTestServer>>;
  let srv2: Awaited<ReturnType<typeof startTestServer>>;

  before(async () => {
    await ensureRedisConnected(redis);
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();
    srv1 = await startTestServer(hub1);
    srv2 = await startTestServer(hub2);
  });

  after(async () => {
    await srv1.close();
    await srv2.close();
    await cleanupPrefixedRedisKeys();
    await pool.end();
    redis.disconnect();
  });

  it('enforces auth, ownership, no-query-token rule, and invalid UUID handling', async () => {
    const actors = await request(srv1.app)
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

    const orderRes = await request(srv1.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ restaurant_id: rest.id, total: 500, delivery_lat: 16.52, delivery_lng: 80.62 });
    assert.equal(orderRes.status, 201);
    const orderId: string = orderRes.body.id;

    // Unauthenticated rejected
    const noAuth = await request(srv1.app).get(`/api/orders/${orderId}/track`);
    assert.equal(noAuth.status, 401);

    // Token in query string forbidden
    const qToken = await request(srv1.app).get(
      `/api/orders/${orderId}/track?token=${cust1.token}`,
    );
    assert.equal(qToken.status, 400);
    assert.equal(qToken.body.error.code, 'TOKEN_IN_QUERY_FORBIDDEN');

    // Invalid UUID handled safely
    const badId = await request(srv1.app)
      .get('/api/orders/not-a-uuid/track')
      .set('Authorization', `Bearer ${cust1.token}`);
    assert.equal(badId.status, 400);
    assert.equal(badId.body.error.code, 'INVALID_ID');

    // Other customer forbidden
    const otherCust = await request(srv1.app)
      .get(`/api/orders/${orderId}/track`)
      .set('Authorization', `Bearer ${cust2.token}`);
    assert.equal(otherCust.status, 403);

    // Admin allowed
    const adminToken = signAccessToken({
      sub: '00000000-0000-0000-0000-000000000099',
      role: 'ADMIN',
      actor_id: '00000000-0000-0000-0000-000000000099',
    });
    const adminStream = await openSseStream(srv1.baseUrl, `/api/orders/${orderId}/track`, {
      Authorization: `Bearer ${adminToken}`,
    });
    assert.equal(adminStream.statusCode, 200);
    const conn = await adminStream.waitForEvent((e) => e.event === 'connected');
    assert.equal(conn.data.order_id, orderId);
    adminStream.close();
  });

  it('streams snapshot, heartbeats, status updates, rider location, ETA, completion, multi-instance fan-out, and isolates unrelated customers', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(srv1.app)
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

    const order1Res = await request(srv1.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ restaurant_id: rest.id, total: 500, delivery_lat: 16.53, delivery_lng: 80.63 });
    const order2Res = await request(srv1.app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ restaurant_id: rest.id, total: 400, delivery_lat: 16.54, delivery_lng: 80.64 });
    const order1Id: string = order1Res.body.id;
    const order2Id: string = order2Res.body.id;
    clearEtaThrottle(order1Id);

    // Connect two subscribers to order1 across TWO DIFFERENT API server instances (srv1 & srv2)
    // and one unrelated subscriber to order2 on srv1
    const c1Srv1 = await openSseStream(srv1.baseUrl, `/api/orders/${order1Id}/track`, {
      Authorization: `Bearer ${cust1.token}`,
    });
    const c1Srv2 = await openSseStream(srv2.baseUrl, `/api/orders/${order1Id}/track`, {
      Authorization: `Bearer ${cust1.token}`,
    });
    const c2Srv1 = await openSseStream(srv1.baseUrl, `/api/orders/${order2Id}/track`, {
      Authorization: `Bearer ${cust2.token}`,
    });

    // Verify required SSE headers
    assert.ok(c1Srv1.headers['content-type']?.includes('text/event-stream'));
    assert.ok(c1Srv1.headers['cache-control']?.includes('no-cache'));
    assert.equal(c1Srv1.headers['x-accel-buffering'], 'no');

    // Verify initial connected + authoritative status snapshots
    await c1Srv1.waitForEvent((e) => e.event === 'connected');
    const snap1 = await c1Srv1.waitForEvent(
      (e) => e.event === 'order_status' && e.data.status === 'PLACED',
    );
    assert.equal(snap1.data.order_id, order1Id);
    await c1Srv2.waitForEvent(
      (e) => e.event === 'order_status' && e.data.status === 'PLACED',
    );

    // Verify heartbeat comment is sent
    const hb = await c1Srv1.waitForComment(1500);
    assert.ok(hb.startsWith(': heartbeat'));

    // Pay, accept, mark READY -> order1 subscribers on BOTH instances receive order_status
    const hook = signedWebhook({
      id: 'evt_p5_1',
      type: 'payment.succeeded',
      data: { order_id: order1Id, amount: 500 },
    });
    await request(srv1.app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', hook.header)
      .send(hook.raw);

    await request(srv1.app)
      .post(`/api/orders/${order1Id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(srv1.app)
      .post(`/api/orders/${order1Id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    await c1Srv1.waitForEvent(
      (e) => e.event === 'order_status' && e.data.status === 'READY',
    );
    await c1Srv2.waitForEvent(
      (e) => e.event === 'order_status' && e.data.status === 'READY',
    );

    // Dispatch and rider accept -> assigns rider to order1 only
    const offer = await processDispatchJob({ order_id: order1Id, dispatch_round: 1 });
    assert.equal(offer.action, 'OFFER_CREATED');
    const acc = await request(srv1.app)
      .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    assert.equal(acc.status, 200);

    // Rider sends GPS update -> order1 gets rider_location + eta_update on BOTH servers
    const locRes = await request(srv1.app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.515, lng: 80.615 });
    assert.equal(locRes.status, 200);

    const loc1 = await c1Srv1.waitForEvent(
      (e) => e.event === 'rider_location' && e.data.lat === 16.515,
    );
    assert.equal(loc1.data.rider_id, rider.id);
    await c1Srv2.waitForEvent(
      (e) => e.event === 'rider_location' && e.data.lat === 16.515,
    );
    const eta1 = await c1Srv1.waitForEvent((e) => e.event === 'eta_update');
    assert.equal(eta1.data.method, 'haversine_straight_line_two_leg');
    assert.ok(typeof eta1.data.eta_seconds === 'number');

    // Unrelated customer (order2) MUST NOT receive rider location updates from order1's rider
    await new Promise((r) => setTimeout(r, 150));
    const leaked = c2Srv1.events.filter((e) => e.event === 'rider_location');
    assert.equal(leaked.length, 0);

    // Rider picks up and delivers -> order_completed event emitted and stream closes cleanly
    await request(srv1.app)
      .post(`/api/orders/${order1Id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    await request(srv1.app)
      .post(`/api/orders/${order1Id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });

    const done1 = await c1Srv1.waitForEvent((e) => e.event === 'order_completed');
    assert.equal(done1.data.status, 'DELIVERED');
    await c1Srv1.waitForEnd();
    await c1Srv2.waitForEvent((e) => e.event === 'order_completed');
    await c1Srv2.waitForEnd();

    // Disconnect cleanup on unrelated client
    c2Srv1.close();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hub1.getStats().activeClients, 0);
    assert.equal(hub2.getStats().activeClients, 0);
  });

  it('re-subscribes active channels automatically after Redis subscriber reconnects and shuts down gracefully', async () => {
    const tempHub = new TrackingHub({ name: 'reconnect-hub', heartbeatIntervalMs: 5000 });
    const tempSrv = await startTestServer(tempHub);
    let stream: SseClientHandle | null = null;

    try {
      const actors = await request(tempSrv.app)
        .post('/api/eval/actors')
        .send({
          riders: 0,
          restaurants: 1,
          customers: 1,
          near: { lat: 16.5, lng: 80.6 },
        });
      const rest = actors.body.restaurants[0];
      const cust = actors.body.customers[0];

      const orderRes = await request(tempSrv.app)
        .post('/api/orders')
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ restaurant_id: rest.id, total: 300 });
      const orderId: string = orderRes.body.id;

      stream = await openSseStream(tempSrv.baseUrl, `/api/orders/${orderId}/track`, {
        Authorization: `Bearer ${cust.token}`,
      });
      await stream.waitForEvent((e) => e.event === 'connected');

      // Simulate transient Redis subscriber disconnect -> ioredis reconnects and TrackingHub re-subscribes
      const sub = tempHub.getSubscriberClient();
      assert.ok(sub);
      const reconnected = new Promise<void>((resolve) => sub.once('ready', () => resolve()));
      sub.disconnect(true);
      await reconnected;
      // Deterministically wait for the post-reconnect SUBSCRIBE round-trip to complete
      await tempHub.waitForResubscribe();

      // Trigger a status event and confirm stream still receives it after reconnect
      await request(tempSrv.app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${cust.token}`)
        .send({ status: 'CANCELLED' });

      const comp = await stream.waitForEvent((e) => e.event === 'order_completed');
      assert.equal(comp.data.status, 'CANCELLED');
    } finally {
      stream?.close();
      await tempSrv.close().catch(() => undefined);
    }
  });
});
