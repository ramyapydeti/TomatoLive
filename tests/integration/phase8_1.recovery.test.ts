import './setupEnv';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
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
  processDispatchJob,
  relayPendingOutboxJobs,
  retryExhaustedOrders,
} from '../../src/modules/dispatch/dispatch.service';
import {
  ensureConsumerGroup,
  handleStreamMessage,
  reclaimStuckMessages,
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
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${custToken}`)
    .send({ restaurant_id: restId, total: 500 });
  assert.equal(createRes.status, 201);
  const orderId: string = createRes.body.id;

  const hook = signedWebhook({
    id: `evt_p81_${idx}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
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

describe('Phase 8.1 automatic failed dispatch recovery integration', () => {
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

  it('preserves exponential backoff under repeated DELIVERED/CANCELLED capacity releases and retries only when due', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 3,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 1,
      });
    const rest = actors.body.restaurants[0];
    const [c1, c2, c3] = actors.body.customers;
    const rider = actors.body.riders[0];

    const ord1 = await createPaidReadyOrder(app, c1.token, rest.id, rest.token, 1);
    const ord2 = await createPaidReadyOrder(app, c2.token, rest.id, rest.token, 2);

    // ord1 takes the only rider (capacity 1)
    const offer1 = await processDispatchJob({
      order_id: ord1.orderId,
      dispatch_round: ord1.dispatchRound,
    });
    assert.equal(offer1.action, 'OFFER_CREATED');
    const acc1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    assert.equal(acc1.status, 200);

    // ord2 has no eligible rider -> becomes EXHAUSTED with next_retry_at in the future
    const ex2 = await processDispatchJob({
      order_id: ord2.orderId,
      dispatch_round: ord2.dispatchRound,
    });
    assert.equal(ex2.action, 'EXHAUSTED');

    const beforeRelease = await pool.query<{
      dispatch_status: string;
      exhausted_retry_count: number;
      next_retry_at: Date;
    }>(
      `SELECT dispatch_status, exhausted_retry_count, next_retry_at FROM orders WHERE id = $1`,
      [ord2.orderId],
    );
    assert.equal(beforeRelease.rows[0].dispatch_status, 'EXHAUSTED');
    assert.equal(beforeRelease.rows[0].exhausted_retry_count, 0);
    const originalNextRetryMs = beforeRelease.rows[0].next_retry_at.getTime();
    assert.ok(originalNextRetryMs > Date.now());

    // Repeated DELIVERED capacity release MUST NOT reset next_retry_at or burn retry count
    await request(app)
      .post(`/api/orders/${ord1.orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    await request(app)
      .post(`/api/orders/${ord1.orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });

    const afterDeliver = await pool.query<{
      dispatch_status: string;
      exhausted_retry_count: number;
      next_retry_at: Date;
    }>(
      `SELECT dispatch_status, exhausted_retry_count, next_retry_at FROM orders WHERE id = $1`,
      [ord2.orderId],
    );
    assert.equal(afterDeliver.rows[0].dispatch_status, 'EXHAUSTED');
    assert.equal(afterDeliver.rows[0].exhausted_retry_count, 0);
    assert.equal(afterDeliver.rows[0].next_retry_at.getTime(), originalNextRetryMs);

    // Repeated CANCELLED assigned-order capacity release also respects cooldown
    const ord3 = await createPaidReadyOrder(app, c3.token, rest.id, rest.token, 3);
    const offer3 = await processDispatchJob({
      order_id: ord3.orderId,
      dispatch_round: ord3.dispatchRound,
    });
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer3.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(app)
      .post(`/api/orders/${ord3.orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'CANCELLED' });

    const afterCancel = await pool.query<{
      dispatch_status: string;
      exhausted_retry_count: number;
      next_retry_at: Date;
    }>(
      `SELECT dispatch_status, exhausted_retry_count, next_retry_at FROM orders WHERE id = $1`,
      [ord2.orderId],
    );
    assert.equal(afterCancel.rows[0].dispatch_status, 'EXHAUSTED');
    assert.equal(afterCancel.rows[0].exhausted_retry_count, 0);
    assert.equal(afterCancel.rows[0].next_retry_at.getTime(), originalNextRetryMs);

    // Once ord2's scheduled backoff expires, multiple recovery workers enqueue it EXACTLY ONCE
    await pool.query(
      `UPDATE orders SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [ord2.orderId],
    );
    const retryCounts = await Promise.all([
      retryExhaustedOrders(),
      retryExhaustedOrders(),
      retryExhaustedOrders(),
    ]);
    assert.equal(retryCounts.reduce((a, b) => a + b, 0), 1);

    const ord2AfterRetry = await pool.query<{
      dispatch_status: string;
      dispatch_round: number;
      exhausted_retry_count: number;
      next_retry_at: Date | null;
    }>(
      `SELECT dispatch_status, dispatch_round, exhausted_retry_count, next_retry_at FROM orders WHERE id = $1`,
      [ord2.orderId],
    );
    assert.equal(ord2AfterRetry.rows[0].dispatch_status, 'QUEUED');
    assert.equal(ord2AfterRetry.rows[0].dispatch_round, ord2.dispatchRound + 1);
    assert.equal(ord2AfterRetry.rows[0].exhausted_retry_count, 1);
    assert.equal(ord2AfterRetry.rows[0].next_retry_at, null);

    // M1 check: obsolete prior-round PENDING outbox row is marked FAILED (history preserved)
    // while new round row is PENDING
    const outboxRows = await pool.query<{
      dispatch_round: number;
      status: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT dispatch_round, status, payload FROM dispatch_outbox WHERE order_id = $1 ORDER BY dispatch_round ASC`,
      [ord2.orderId],
    );
    assert.equal(outboxRows.rowCount, 2);
    assert.equal(outboxRows.rows[0].dispatch_round, ord2.dispatchRound);
    assert.equal(outboxRows.rows[0].status, 'FAILED');
    assert.equal(outboxRows.rows[0].payload.superseded_by_round, ord2.dispatchRound + 1);
    assert.equal(outboxRows.rows[1].dispatch_round, ord2.dispatchRound + 1);
    assert.equal(outboxRows.rows[1].status, 'PENDING');

    // Process retry job -> rider now free and receives offer for ord2
    const retryOffer = await processDispatchJob({
      order_id: ord2.orderId,
      dispatch_round: ord2.dispatchRound + 1,
    });
    assert.equal(retryOffer.action, 'OFFER_CREATED');
    assert.equal(retryOffer.rider_id, rider.id);

    const acc2 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${retryOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    assert.equal(acc2.status, 200);

    const riderAfter = await pool.query<{ active_orders_count: number; capacity: number }>(
      `SELECT active_orders_count, capacity FROM riders WHERE id = $1`,
      [rider.id],
    );
    assert.equal(riderAfter.rows[0].active_orders_count, 1);
    assert.ok(riderAfter.rows[0].active_orders_count <= riderAfter.rows[0].capacity);
  });

  it('triggers due EXHAUSTED retry automatically when a CANCELLED assigned order releases rider capacity', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 1,
      });
    const rest = actors.body.restaurants[0];
    const [c1, c2] = actors.body.customers;
    const rider = actors.body.riders[0];

    const ord1 = await createPaidReadyOrder(app, c1.token, rest.id, rest.token, 4);
    const ord2 = await createPaidReadyOrder(app, c2.token, rest.id, rest.token, 5);

    const offer1 = await processDispatchJob({
      order_id: ord1.orderId,
      dispatch_round: ord1.dispatchRound,
    });
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer1.offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    await processDispatchJob({
      order_id: ord2.orderId,
      dispatch_round: ord2.dispatchRound,
    });

    // Simulate ord2 backoff having already elapsed
    await pool.query(
      `UPDATE orders SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [ord2.orderId],
    );

    // Cancelling ord1 releases rider capacity AND runs bounded retry check for due ord2
    const cancelRes = await request(app)
      .post(`/api/orders/${ord1.orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'CANCELLED' });
    assert.equal(cancelRes.status, 200);

    const ord2After = await pool.query<{
      dispatch_status: string;
      dispatch_round: number;
      exhausted_retry_count: number;
    }>(
      `SELECT dispatch_status, dispatch_round, exhausted_retry_count FROM orders WHERE id = $1`,
      [ord2.orderId],
    );
    assert.equal(ord2After.rows[0].dispatch_status, 'QUEUED');
    assert.equal(ord2After.rows[0].dispatch_round, ord2.dispatchRound + 1);
    assert.equal(ord2After.rows[0].exhausted_retry_count, 1);
  });

  it('enforces maximum retry count and respects DISPATCH_EXHAUSTED_RETRY_ENABLED=false', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 10);

    await pool.query(
      `UPDATE orders SET exhausted_retry_count = $2 WHERE id = $1`,
      [ord.orderId, env.DISPATCH_EXHAUSTED_MAX_RETRIES - 1],
    );
    const ex = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(ex.action, 'EXHAUSTED');

    await pool.query(
      `UPDATE orders SET next_retry_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [ord.orderId],
    );

    // Feature flag disabled -> skips retry completely
    const prevFlag = env.DISPATCH_EXHAUSTED_RETRY_ENABLED;
    try {
      (env as { DISPATCH_EXHAUSTED_RETRY_ENABLED: boolean }).DISPATCH_EXHAUSTED_RETRY_ENABLED =
        false;
      assert.equal(await retryExhaustedOrders(), 0);
    } finally {
      (env as { DISPATCH_EXHAUSTED_RETRY_ENABLED: boolean }).DISPATCH_EXHAUSTED_RETRY_ENABLED =
        prevFlag;
    }

    // Re-enabled -> runs final allowed retry
    assert.equal(await retryExhaustedOrders(), 1);

    const exFinal = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound + 1,
    });
    assert.equal(exFinal.action, 'EXHAUSTED');

    const finalState = await pool.query<{
      exhausted_retry_count: number;
      next_retry_at: Date | null;
    }>(
      `SELECT exhausted_retry_count, next_retry_at FROM orders WHERE id = $1`,
      [ord.orderId],
    );
    assert.equal(
      finalState.rows[0].exhausted_retry_count,
      env.DISPATCH_EXHAUSTED_MAX_RETRIES,
    );
    assert.equal(finalState.rows[0].next_retry_at, null);

    // Terminal order is never re-enqueued again
    assert.equal(await retryExhaustedOrders(), 0);
  });

  it('recovers retry outbox job after temporary Redis relay outage and simulated worker crash', async () => {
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

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 20);
    await pool.query(
      `UPDATE orders
       SET dispatch_status = 'EXHAUSTED',
           exhausted_retry_count = 0,
           next_retry_at = clock_timestamp() - interval '1 second'
       WHERE id = $1`,
      [ord.orderId],
    );

    const enqueued = await retryExhaustedOrders();
    assert.equal(enqueued, 1);

    // Simulate temporary Redis XADD outage -> outbox row stays PENDING (never lost)
    const origXadd = redis.xadd.bind(redis);
    (redis as unknown as { xadd: typeof redis.xadd }).xadd = (async () => {
      throw new Error('Simulated transient Redis outage');
    }) as typeof redis.xadd;
    try {
      const failedRelay = await relayPendingOutboxJobs();
      assert.equal(failedRelay, 0);
    } finally {
      (redis as unknown as { xadd: typeof redis.xadd }).xadd = origXadd;
    }

    const stillPending = await pool.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM dispatch_outbox WHERE order_id = $1 AND dispatch_round = $2`,
      [ord.orderId, ord.dispatchRound + 1],
    );
    assert.equal(stillPending.rows[0].status, 'PENDING');
    assert.equal(stillPending.rows[0].attempts, 1);

    // Redis recovers -> relay succeeds cleanly
    const relayed = await relayPendingOutboxJobs();
    assert.equal(relayed, 1);

    const stream = dispatchStreamKey();
    const group = dispatchConsumerGroup();
    const crashed = createRedisClient('p81-crash', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });
    const recovered = createRedisClient('p81-recover', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });

    try {
      await ensureConsumerGroup(crashed, stream, group);
      await ensureConsumerGroup(recovered, stream, group);

      const claimed = (await crashed.xreadgroup(
        'GROUP',
        group,
        'p81-crashed-consumer',
        'COUNT',
        1,
        'STREAMS',
        stream,
        '>',
      )) as Array<[string, Array<[string, string[]]>]> | null;
      assert.ok(claimed && claimed[0][1].length === 1);

      await new Promise((r) => setTimeout(r, 40));
      const reclaimed = await reclaimStuckMessages(recovered, 'p81-recover-consumer', 10);
      assert.equal(reclaimed, 1);

      // Replay duplicate delivery -> still exactly 1 offer
      const [msgId, fields] = claimed[0][1][0];
      await handleStreamMessage(recovered, stream, group, msgId, fields);
      const offers = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1`,
        [ord.orderId],
      );
      assert.equal(Number(offers.rows[0].cnt), 1);
    } finally {
      crashed.disconnect();
      recovered.disconnect();
    }
  });
});
