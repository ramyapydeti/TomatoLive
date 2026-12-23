import './setupEnv';
import { before, beforeEach, after, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool, withTransaction } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { computeWebhookSignature } from '../../src/common/utils/crypto';
import { processDispatchJob } from '../../src/modules/dispatch/dispatch.service';
import { getRiderReliabilityScores } from '../../src/modules/dispatch/riderReliability';
import {
  riderHeartbeatKey,
  seedRiderLocationInRedis,
} from '../../src/modules/locations/locations.service';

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
    id: `evt_p83_${idx}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 500 },
  });
  await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', hook.header)
    .send(hook.raw);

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

describe('Phase 8.3 weighted dispatch engine integration', () => {
  const app = createApp();

  before(async () => {
    await ensureRedisConnected(redis);
  });

  beforeEach(async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();
  });

  after(async () => {
    await cleanupPrefixedRedisKeys();
    await pool.end();
    redis.disconnect();
  });

  it('selects a more reliable rider over a slightly closer unreliable rider while preserving hard eligibility', async () => {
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
    const [rOffline, rStale, rFull, rCloseBad, rFarGood] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [
      rest.id,
    ]);

    // Helper to seed historical orders for reliability scoring
    const seedOfferHistory = async (
      riderId: string,
      status: string,
      count: number,
    ) => {
      for (let i = 0; i < count; i++) {
        const ord = await pool.query<{ id: string }>(
          `INSERT INTO orders (customer_id, restaurant_id, assigned_rider_id, status, payment_status, total, delivered_at)
           VALUES ($1, $2, $3, $4, 'PAID', 100, CASE WHEN $4 = 'DELIVERED' THEN clock_timestamp() ELSE NULL END)
           RETURNING id`,
          [
            cust.id,
            rest.id,
            status === 'ACCEPTED' ? riderId : null,
            status === 'ACCEPTED' ? 'DELIVERED' : 'CANCELLED',
          ],
        );
        await pool.query(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
           VALUES ($1, $2, $3, 1, clock_timestamp() + interval '30 seconds', clock_timestamp())`,
          [ord.rows[0].id, riderId, status],
        );
      }
    };

    // High-reliability riders that MUST STILL BE EXCLUDED by hard constraints
    await seedOfferHistory(rOffline.id, 'ACCEPTED', 20);
    await pool.query(
      `UPDATE riders SET status = 'OFFLINE', last_lat = 16.5001, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rOffline.id],
    );
    await redis.del(riderHeartbeatKey(rOffline.id));

    await seedOfferHistory(rStale.id, 'ACCEPTED', 20);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.5002, last_lng = 80.6, last_location_at = clock_timestamp() - interval '90 seconds' WHERE id = $1`,
      [rStale.id],
    );
    await seedRiderLocationInRedis(rStale.id, 16.5002, 80.6);

    await seedOfferHistory(rFull.id, 'ACCEPTED', 20);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 2, capacity = 2, last_lat = 16.5003, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFull.id],
    );
    await seedRiderLocationInRedis(rFull.id, 16.5003, 80.6);

    // Eligible rider closer (~330m) but with poor acceptance history (20 rejected/expired)
    await seedOfferHistory(rCloseBad.id, 'REJECTED', 20);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.503, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rCloseBad.id],
    );
    await seedRiderLocationInRedis(rCloseBad.id, 16.503, 80.6);

    // Eligible rider slightly farther (~550m) but with strong history (20 accepted/delivered)
    await seedOfferHistory(rFarGood.id, 'ACCEPTED', 20);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.505, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFarGood.id],
    );
    await seedRiderLocationInRedis(rFarGood.id, 16.505, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 1);

    // Under DISPATCH_ALGORITHM=weighted -> rFarGood outranks rCloseBad, and offline/stale/full are never selected
    assert.equal(env.DISPATCH_ALGORITHM, 'weighted');
    const weightedRes = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(weightedRes.action, 'OFFER_CREATED');
    assert.equal(weightedRes.rider_id, rFarGood.id);

    // Under rollback flag DISPATCH_ALGORITHM=distance -> closer eligible rCloseBad wins
    // AND weighted scoring SQL (dedup_offers) is completely skipped.
    const ord2 = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 2);
    const prevAlgo = env.DISPATCH_ALGORITHM;
    let scoringQueryCalls = 0;
    const origQuery = pool.query.bind(pool);
    const querySpy = mock.method(
      pool,
      'query',
      (...args: Parameters<typeof pool.query>) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
        if (text.includes('dedup_offers')) {
          scoringQueryCalls += 1;
        }
        return origQuery(...args);
      },
    );
    try {
      (env as { DISPATCH_ALGORITHM: 'distance' | 'weighted' }).DISPATCH_ALGORITHM = 'distance';
      const distanceRes = await processDispatchJob({
        order_id: ord2.orderId,
        dispatch_round: ord2.dispatchRound,
      });
      assert.equal(distanceRes.action, 'OFFER_CREATED');
      assert.equal(distanceRes.rider_id, rCloseBad.id);
      assert.equal(scoringQueryCalls, 0);
    } finally {
      querySpy.mock.restore();
      (env as { DISPATCH_ALGORITHM: 'distance' | 'weighted' }).DISPATCH_ALGORITHM = prevAlgo;
    }
  });

  it('excludes riders previously offered the order even under weighted mode (L4)', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const [rPrevOffered, rFresh] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rPrevOffered.id],
    );
    await seedRiderLocationInRedis(rPrevOffered.id, 16.501, 80.6);

    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.504, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFresh.id],
    );
    await seedRiderLocationInRedis(rFresh.id, 16.504, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 10);
    // Record a prior REJECTED offer for the closer rider on this exact order.
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
       VALUES ($1, $2, 'REJECTED', 0, clock_timestamp() + interval '30 seconds', clock_timestamp())`,
      [ord.orderId, rPrevOffered.id],
    );

    const res = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(res.action, 'OFFER_CREATED');
    assert.equal(res.rider_id, rFresh.id);
  });

  it('penalizes live pending offers in workload scoring under weighted mode (L4)', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const [rPending, rIdle] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    // Both riders equidistant and identical except rPending holds 1 active PENDING offer.
    for (const r of [rPending, rIdle]) {
      await pool.query(
        `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.503, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
        [r.id],
      );
      await seedRiderLocationInRedis(r.id, 16.503, 80.6);
    }

    const otherOrder = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 20);
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at)
       VALUES ($1, $2, 'PENDING', 1, clock_timestamp() + interval '30 seconds')`,
      [otherOrder.orderId, rPending.id],
    );

    const targetOrder = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 21);
    const res = await processDispatchJob({
      order_id: targetOrder.orderId,
      dispatch_round: targetOrder.dispatchRound,
    });
    assert.equal(res.action, 'OFFER_CREATED');
    assert.equal(res.rider_id, rIdle.id);
  });

  it('favors idle riders over recently assigned riders and excludes CANCELLED orders from fairness (M2/L4)', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const [rDelivered, rCancelledOnly] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    for (const r of [rDelivered, rCancelledOnly]) {
      await pool.query(
        `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.503, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
        [r.id],
      );
      await seedRiderLocationInRedis(r.id, 16.503, 80.6);
    }

    // rDelivered: 3 recent DELIVERED orders -> higher recent_assigned_count -> lower fairness
    for (let i = 0; i < 3; i++) {
      await pool.query(
        `INSERT INTO orders (customer_id, restaurant_id, assigned_rider_id, assigned_at, status, payment_status, total, delivered_at)
         VALUES ($1, $2, $3, clock_timestamp() - interval '10 minutes', 'DELIVERED', 'PAID', 100, clock_timestamp())`,
        [cust.id, rest.id, rDelivered.id],
      );
    }
    // rCancelledOnly: 5 recent CANCELLED orders -> MUST NOT be counted in fairness
    for (let i = 0; i < 5; i++) {
      await pool.query(
        `INSERT INTO orders (customer_id, restaurant_id, assigned_rider_id, assigned_at, status, payment_status, total)
         VALUES ($1, $2, $3, clock_timestamp() - interval '10 minutes', 'CANCELLED', 'PAID', 100)`,
        [cust.id, rest.id, rCancelledOnly.id],
      );
    }

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 30);
    const res = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(res.action, 'OFFER_CREATED');
    assert.equal(res.rider_id, rCancelledOnly.id);
  });

  it('skips weighted scoring query when only a single eligible candidate exists (L4)', async () => {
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
    const [onlyRider] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.502, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [onlyRider.id],
    );
    await seedRiderLocationInRedis(onlyRider.id, 16.502, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 40);
    let scoringQueryCalls = 0;
    const origQuery = pool.query.bind(pool);
    const querySpy = mock.method(
      pool,
      'query',
      (...args: Parameters<typeof pool.query>) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
        if (text.includes('dedup_offers')) {
          scoringQueryCalls += 1;
        }
        return origQuery(...args);
      },
    );
    try {
      const res = await processDispatchJob({
        order_id: ord.orderId,
        dispatch_round: ord.dispatchRound,
      });
      assert.equal(res.action, 'OFFER_CREATED');
      assert.equal(res.rider_id, onlyRider.id);
      assert.equal(scoringQueryCalls, 0);
    } finally {
      querySpy.mock.restore();
    }
  });

  it('reuses a supplied PoolClient without checking out a second pool connection (H1)', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const ids: string[] = actors.body.riders.map((r: { id: string }) => r.id);

    await withTransaction(async (client) => {
      let poolQueryCalls = 0;
      const origQuery = pool.query.bind(pool);
      const querySpy = mock.method(
        pool,
        'query',
        (...args: Parameters<typeof pool.query>) => {
          poolQueryCalls += 1;
          return origQuery(...args);
        },
      );
      try {
        const scores = await getRiderReliabilityScores(ids, { client });
        assert.equal(scores.size, 2);
        assert.equal(poolQueryCalls, 0);
      } finally {
        querySpy.mock.restore();
      }
    });
  });
});
