import '../integration/setupEnv';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool, withTransaction } from '../../src/config/db';
import { env } from '../../src/config/env';
import {
  createRedisClient,
  ensureRedisConnected,
  redis,
} from '../../src/config/redis';
import { computeWebhookSignature } from '../../src/common/utils/crypto';
import {
  dispatchConsumerGroup,
  dispatchStreamKey,
  expireOverdueOffers,
  processDispatchJob,
  relayPendingOutboxJobs,
} from '../../src/modules/dispatch/dispatch.service';
import {
  ensureConsumerGroup,
  handleStreamMessage,
  reclaimStuckMessages,
  startDispatchWorker,
} from '../../src/modules/dispatch/dispatch.worker';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signedWebhook(payload: object) {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature(WEBHOOK_SECRET, ts, raw);
  return { raw, header: `t=${ts},v1=${sig}` };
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

async function createPaidReadyOrder(
  app: ReturnType<typeof createApp>,
  custToken: string,
  restId: string,
  restToken: string,
  idx: number,
) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${custToken}`)
    .send({ restaurant_id: restId, total: 500 });
  assert.equal(orderRes.status, 201);
  const orderId: string = orderRes.body.id;

  const hook = signedWebhook({
    id: `evt_p7_${idx}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 500 },
  });
  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', hook.header)
    .send(hook.raw);
  assert.equal(payRes.status, 200);

  await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'ACCEPTED' });
  const readyRes = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restToken}`)
    .send({ status: 'READY' });
  assert.equal(readyRes.status, 200);
  return { orderId, dispatchRound: readyRes.body.dispatch_round as number };
}

describe('Phase 7 concurrency, race-condition, and recovery suite', () => {
  const app = createApp();

  before(async () => {
    await ensureRedisConnected(redis);
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();
  });

  after(async () => {
    await cleanupPrefixedRedisKeys();
    await pool.end();
    redis.disconnect();
  });

  it('prevents duplicate assignments under 10 concurrent dispatch attempts for one order', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 5,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    const { orderId, dispatchRound } = await createPaidReadyOrder(
      app,
      cust.token,
      rest.id,
      rest.token,
      1,
    );

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        processDispatchJob({ order_id: orderId, dispatch_round: dispatchRound }),
      ),
    );
    const created = results.filter((r) => r.action === 'OFFER_CREATED');
    assert.equal(created.length, 1);

    const active = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')`,
      [orderId],
    );
    assert.equal(Number(active.rows[0].cnt), 1);
  });

  it('enforces rider capacity under 6 simultaneous offer acceptances for one rider (capacity=2)', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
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

    const offerIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, i);
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at)
         VALUES ($1, $2, 'PENDING', $3, clock_timestamp() + interval '30 seconds')
         RETURNING id`,
        [ord.orderId, rider.id, ord.dispatchRound],
      );
      offerIds.push(ins.rows[0].id);
    }

    const responses = await Promise.all(
      offerIds.map((offerId) =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const okCount = responses.filter((r) => r.status === 200).length;
    const conflictCount = responses.filter((r) => r.status === 409).length;
    assert.equal(okCount, 2);
    assert.equal(conflictCount, 4);

    const rRow = await pool.query<{ active_orders_count: number; capacity: number }>(
      `SELECT active_orders_count, capacity FROM riders WHERE id = $1`,
      [rider.id],
    );
    assert.equal(rRow.rows[0].active_orders_count, 2);
    assert.ok(rRow.rows[0].active_orders_count <= rRow.rows[0].capacity);
  });

  it('handles simultaneous duplicate accepts of the same offer without double-incrementing capacity', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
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

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 99);
    const offer = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(offer.action, 'OFFER_CREATED');

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    for (const r of responses) {
      assert.equal(r.status, 200);
      assert.equal(r.body.status, 'ACCEPTED');
    }

    const rRow = await pool.query<{ active_orders_count: number }>(
      `SELECT active_orders_count FROM riders WHERE id = $1`,
      [rider.id],
    );
    // Idempotent duplicate accepts MUST increment capacity only ONCE
    assert.equal(rRow.rows[0].active_orders_count, 1);
  });

  it('prevents assignment during race between offer expiry sweeper and rider acceptance', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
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

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 101);
    const offer = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(offer.action, 'OFFER_CREATED');

    // Expire offer past clock_timestamp()
    await pool.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [offer.offer_id],
    );

    const [, acceptRes] = await Promise.all([
      expireOverdueOffers(50),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    assert.equal(acceptRes.status, 409);
    assert.equal(acceptRes.body.error.code, 'OFFER_EXPIRED');

    const ordAfter = await pool.query<{ assigned_rider_id: string | null }>(
      `SELECT assigned_rider_id FROM orders WHERE id = $1`,
      [ord.orderId],
    );
    assert.equal(ordAfter.rows[0].assigned_rider_id, null);

    const offAfter = await pool.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1`,
      [offer.offer_id],
    );
    assert.equal(offAfter.rows[0].status, 'EXPIRED');
  });

  it('runs multiple workers concurrently without duplicate assignments and recovers pending messages after restart', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 10,
        restaurants: 2,
        customers: 5,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rests = actors.body.restaurants;
    const custs = actors.body.customers;

    const createdIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const ord = await createPaidReadyOrder(
        app,
        custs[i % custs.length].token,
        rests[i % rests.length].id,
        rests[i % rests.length].token,
        200 + i,
      );
      createdIds.push(ord.orderId);
    }

    // Start TWO concurrent dispatch workers
    const w1 = await startDispatchWorker({
      consumerName: 'p7-worker-1',
      pollIntervalMs: 250,
      sweepIntervalMs: 1000,
      streamBlockMs: 300,
      reclaimIdleMs: 5000,
    });
    const w2 = await startDispatchWorker({
      consumerName: 'p7-worker-2',
      pollIntervalMs: 250,
      sweepIntervalMs: 1000,
      streamBlockMs: 300,
      reclaimIdleMs: 5000,
    });

    try {
      let offerCount = 0;
      for (let i = 0; i < 40; i++) {
        const res = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING'`,
        );
        offerCount = Number(res.rows[0].cnt);
        if (offerCount === createdIds.length) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(offerCount, createdIds.length);

      const dupCheck = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM dispatch_offers
           WHERE status IN ('PENDING','ACCEPTED')
           GROUP BY order_id
           HAVING COUNT(*) > 1
         ) d`,
      );
      assert.equal(Number(dupCheck.rows[0].cnt), 0);
    } finally {
      await Promise.all([w1.stop(), w2.stop()]);
    }

    // Simulate worker crash + recovery via XAUTOCLAIM + duplicate message replay
    const extraOrd = await createPaidReadyOrder(
      app,
      custs[0].token,
      rests[0].id,
      rests[0].token,
      300,
    );
    await relayPendingOutboxJobs();
    const stream = dispatchStreamKey();
    const group = dispatchConsumerGroup();
    const cCrash = createRedisClient('p7-crash', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });
    const cRecover = createRedisClient('p7-recover', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });

    try {
      await ensureConsumerGroup(cCrash, stream, group);
      await ensureConsumerGroup(cRecover, stream, group);

      const claimed = (await cCrash.xreadgroup(
        'GROUP',
        group,
        'crashed-p7',
        'COUNT',
        5,
        'STREAMS',
        stream,
        '>',
      )) as Array<[string, Array<[string, string[]]>]> | null;
      assert.ok(claimed && claimed[0][1].length >= 1);

      await new Promise((r) => setTimeout(r, 40));
      const reclaimed = await reclaimStuckMessages(cRecover, 'recovered-p7', 10);
      assert.ok(reclaimed >= 1);

      // Replay duplicate delivery -> still exactly 1 offer
      const [msgId, fields] = claimed[0][1][0];
      await handleStreamMessage(cRecover, stream, group, msgId, fields);
      const cntRes = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1`,
        [extraOrd.orderId],
      );
      assert.equal(Number(cntRes.rows[0].cnt), 1);
    } finally {
      cCrash.disconnect();
      cRecover.disconnect();
    }
  });

  it('rolls back PostgreSQL transactions cleanly on error without leaving partial state', async () => {
    const beforeCount = Number(
      (await pool.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM order_events`)).rows[0]
        .cnt,
    );

    const anyOrder = await pool.query<{ id: string }>(`SELECT id FROM orders LIMIT 1`);
    assert.ok(anyOrder.rowCount && anyOrder.rowCount > 0);
    const orderId = anyOrder.rows[0].id;

    await assert.rejects(async () => {
      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO order_events (order_id, from_status, to_status, reason)
           VALUES ($1, 'READY', 'DELIVERED', 'should_rollback')`,
          [orderId],
        );
        throw new Error('Simulated crash mid-transaction');
      });
    });

    const afterCount = Number(
      (await pool.query<{ cnt: string }>(`SELECT COUNT(*) AS cnt FROM order_events`)).rows[0]
        .cnt,
    );
    assert.equal(afterCount, beforeCount);
  });
});
