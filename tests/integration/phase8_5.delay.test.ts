import './setupEnv';
import { before, beforeEach, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { signAccessToken } from '../../src/common/middleware/auth';
import { getCustomerOrderDelayIntelligence } from '../../src/modules/intelligence/delayIntelligence';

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

function makeAdminToken(): string {
  return signAccessToken({
    sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    role: 'ADMIN',
    actor_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
}

describe('Phase 8.5 smart delivery delay intelligence integration', () => {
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

  it('classifies all delay reasons accurately, aligns SQL aggregates with TS classifier, and guards customer privacy', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 4,
      });
    const rest = actors.body.restaurants[0];
    const [cust1, cust2] = actors.body.customers;
    const [rFresh, rStale] = actors.body.riders;
    const adminToken = makeAdminToken();

    await pool.query(`UPDATE restaurants SET lat = 16.52, lng = 80.62 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.50, last_lng = 80.60, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFresh.id],
    );
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.51, last_lng = 80.61, last_location_at = clock_timestamp() - interval '300 seconds' WHERE id = $1`,
      [rStale.id],
    );

    const insertOrder = async (sqlValues: {
      customerId: string;
      status: string;
      paymentStatus: string;
      dispatchStatus: string;
      retryCount?: number;
      nextRetry?: string | null;
      riderId?: string | null;
      placedMinAgo: number;
      acceptedMinAgo?: number | null;
      readyMinAgo?: number | null;
      assignedMinAgo?: number | null;
      pickedUpMinAgo?: number | null;
      deliveredMinAgo?: number | null;
    }): Promise<string> => {
      const r = await pool.query<{ id: string }>(
        `INSERT INTO orders (
           customer_id, restaurant_id, assigned_rider_id, status, payment_status, total,
           delivery_lat, delivery_lng, dispatch_status, dispatch_round,
           exhausted_retry_count, next_retry_at,
           placed_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at
         ) VALUES (
           $1, $2, $3, $4, $5, 500,
           16.54, 80.64, $6, 1,
           $7, ${sqlValues.nextRetry ? `clock_timestamp() + interval '${sqlValues.nextRetry}'` : 'NULL'},
           clock_timestamp() - make_interval(mins => $8),
           CASE WHEN $9::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $9::int) END,
           CASE WHEN $10::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $10::int) END,
           CASE WHEN $11::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $11::int) END,
           CASE WHEN $12::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $12::int) END,
           CASE WHEN $13::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(mins => $13::int) END
         ) RETURNING id`,
        [
          sqlValues.customerId,
          rest.id,
          sqlValues.riderId ?? null,
          sqlValues.status,
          sqlValues.paymentStatus,
          sqlValues.dispatchStatus,
          sqlValues.retryCount ?? 0,
          sqlValues.placedMinAgo,
          sqlValues.acceptedMinAgo ?? null,
          sqlValues.readyMinAgo ?? null,
          sqlValues.assignedMinAgo ?? null,
          sqlValues.pickedUpMinAgo ?? null,
          sqlValues.deliveredMinAgo ?? null,
        ],
      );
      return r.rows[0].id;
    };

    const ordPayment = await insertOrder({
      customerId: cust1.id,
      status: 'PLACED',
      paymentStatus: 'PENDING',
      dispatchStatus: 'NOT_STARTED',
      placedMinAgo: 15,
    });
    const ordPrep = await insertOrder({
      customerId: cust1.id,
      status: 'ACCEPTED',
      paymentStatus: 'PAID',
      dispatchStatus: 'NOT_STARTED',
      placedMinAgo: 35,
      acceptedMinAgo: 30,
    });
    const ordNoRider = await insertOrder({
      customerId: cust1.id,
      status: 'READY',
      paymentStatus: 'PAID',
      dispatchStatus: 'EXHAUSTED',
      retryCount: 0,
      placedMinAgo: 20,
      acceptedMinAgo: 15,
      readyMinAgo: 10,
    });
    await pool.query(
      `INSERT INTO dispatch_decisions (
         order_id, dispatch_round, algorithm, algorithm_version, decision_reason
       ) VALUES ($1, 1, 'weighted', 'weighted-v1', 'ALL_CANDIDATES_EXCLUDED')`,
      [ordNoRider],
    );

    const ordRetry = await insertOrder({
      customerId: cust1.id,
      status: 'READY',
      paymentStatus: 'PAID',
      dispatchStatus: 'EXHAUSTED',
      retryCount: 2,
      nextRetry: '30 seconds',
      placedMinAgo: 25,
      acceptedMinAgo: 20,
      readyMinAgo: 12,
    });
    const ordPickupStale = await insertOrder({
      customerId: cust1.id,
      status: 'READY',
      paymentStatus: 'PAID',
      dispatchStatus: 'ASSIGNED',
      riderId: rStale.id,
      placedMinAgo: 30,
      acceptedMinAgo: 25,
      readyMinAgo: 20,
      assignedMinAgo: 14,
    });
    const ordTravelFresh = await insertOrder({
      customerId: cust1.id,
      status: 'PICKED_UP',
      paymentStatus: 'PAID',
      dispatchStatus: 'ASSIGNED',
      riderId: rFresh.id,
      placedMinAgo: 55,
      acceptedMinAgo: 50,
      readyMinAgo: 45,
      assignedMinAgo: 42,
      pickedUpMinAgo: 35,
    });
    // Completed order for stage averages (plus one with inverted timestamps that MUST be excluded)
    await insertOrder({
      customerId: cust1.id,
      status: 'DELIVERED',
      paymentStatus: 'PAID',
      dispatchStatus: 'ASSIGNED',
      riderId: rFresh.id,
      placedMinAgo: 40,
      acceptedMinAgo: 35,
      readyMinAgo: 25,
      assignedMinAgo: 20,
      pickedUpMinAgo: 15,
      deliveredMinAgo: 5,
    });
    // Corrupt inverted timestamps on delivered order (accepted_at before placed_at)
    await pool.query(
      `INSERT INTO orders (
         customer_id, restaurant_id, assigned_rider_id, status, payment_status, total,
         placed_at, accepted_at, delivered_at
       ) VALUES ($1, $2, $3, 'DELIVERED', 'PAID', 500, clock_timestamp() - interval '10 minutes', clock_timestamp() - interval '30 minutes', clock_timestamp())`,
      [cust1.id, rest.id, rFresh.id],
    );

    // Per-order TypeScript classifications
    const expectedIds: Array<[string, string, string]> = [
      [ordPayment, 'PAYMENT_CONFIRMATION_DELAY', 'HIGH'],
      [ordPrep, 'RESTAURANT_PREPARATION_DELAY', 'HIGH'],
      [ordNoRider, 'NO_RIDER_AVAILABLE', 'HIGH'],
      [ordRetry, 'DISPATCH_RETRY_DELAY', 'HIGH'],
      [ordPickupStale, 'RIDER_PICKUP_DELAY', 'HIGH'],
      [ordTravelFresh, 'RIDER_TRAVEL_DELAY', 'MEDIUM'],
    ];

    const tsCounts = new Map<string, number>();
    for (const [id, reason, conf] of expectedIds) {
      const info = await getCustomerOrderDelayIntelligence(cust1.id, id);
      assert.ok(info);
      assert.equal(info.reason, reason);
      assert.equal(info.confidence, conf);
      const key = `${reason}:${conf}`;
      tsCounts.set(key, (tsCounts.get(key) ?? 0) + 1);
    }

    // Customer support: retry order hides internal retry counts & decision reason
    const retryAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ message: `Why is order ${ordRetry} delayed?` });
    assert.equal(retryAsk.status, 200);
    assert.equal(retryAsk.body.delay_reason, 'DISPATCH_RETRY_DELAY');
    assert.ok(!retryAsk.body.answer.includes('exhausted_retry_count'));
    assert.ok(!retryAsk.body.answer.includes('next_retry_at'));
    assert.ok(!retryAsk.body.answer.includes('ALL_CANDIDATES_EXCLUDED'));

    // Customer support: stale GPS on READY assigned order reports LOCATION_STALE ETA (no fake fresh ETA)
    const staleEtaAsk = await request(app)
      .post('/api/support/chat')
      .set('Authorization', `Bearer ${cust1.token}`)
      .send({ message: `What is the ETA for order ${ordPickupStale}?` });
    assert.equal(staleEtaAsk.status, 200);
    assert.equal(staleEtaAsk.body.eta.available, false);
    assert.equal(staleEtaAsk.body.eta.reason, 'LOCATION_STALE');
    assert.ok(staleEtaAsk.body.eta.location_age_seconds >= 290);
    assert.ok(staleEtaAsk.body.answer.toLowerCase().includes('stale'));

    // Customer isolation: cust2 cannot see cust1's order delay details
    const otherCustAsk = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust2.token}`)
      .send({ message: `Why is order ${ordNoRider} late?` });
    assert.equal(otherCustAsk.status, 200);
    assert.equal(otherCustAsk.body.order_id, null);
    assert.equal(otherCustAsk.body.delay_reason, null);

    // Admin endpoint auth checks
    assert.equal((await request(app).get('/api/admin/intelligence/delays')).status, 401);
    for (const tok of [cust1.token, rest.token, rFresh.token]) {
      assert.equal(
        (
          await request(app)
            .get('/api/admin/intelligence/delays')
            .set('Authorization', `Bearer ${tok}`)
        ).status,
        403,
      );
    }
    assert.equal(
      (
        await request(app)
          .get('/api/admin/intelligence/delays?window_hours=500')
          .set('Authorization', `Bearer ${adminToken}`)
      ).status,
      400,
    );

    // Admin endpoint aggregates match TypeScript classifier counts 100%
    const adminRes = await request(app)
      .get('/api/admin/intelligence/delays?window_hours=24')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminRes.status, 200);
    const body = adminRes.body;

    const sqlCounts = new Map<string, number>();
    for (const row of body.active_by_reason as Array<{ reason: string; confidence: string; count: number }>) {
      sqlCounts.set(`${row.reason}:${row.confidence}`, row.count);
    }
    assert.deepEqual(sqlCounts, tsCounts);

    assert.equal(body.awaiting_rider_assignment.count, 2);
    assert.equal(body.dispatch_exhaustion.active_exhausted_count, 2);
    assert.equal(body.dispatch_exhaustion.repeated_retry_count, 1);
    assert.equal(body.dispatch_exhaustion.terminal_exhausted_count, 1);
    assert.equal(body.stale_rider_location.assigned_active_orders, 2);
    assert.equal(body.stale_rider_location.stale_count, 1);
    assert.equal(body.stale_rider_location.stale_rate, 0.5);

    // Stage averages exclude inverted timestamp row (placed_to_accepted = ~5 min, not negative)
    assert.ok(
      body.stage_averages_minutes.placed_to_accepted >= 4.5 &&
        body.stage_averages_minutes.placed_to_accepted <= 5.5,
    );
  });
});
