import './setupEnv';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { getRiderReliabilityScores } from '../../src/modules/dispatch/riderReliability';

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

describe('Phase 8.2 rider reliability batched DB aggregation', () => {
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

  it('aggregates multiple riders in one query, deduplicates offer rows per order, and excludes customer/restaurant cancellations', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const [c1, c2] = actors.body.customers;
    const [rNew, rGood, rPoor] = actors.body.riders;

    // Helper to create raw order rows directly for deterministic aggregation testing
    const insertOrder = async (
      customerId: string,
      status: string,
      riderId: string | null,
      assignedInterval?: string,
    ) => {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO orders (
           customer_id, restaurant_id, assigned_rider_id, status, payment_status, total,
           assigned_at, delivered_at, cancelled_at
         )
         VALUES (
           $1, $2, $3, $4, 'PAID', 500,
           CASE WHEN $3::uuid IS NOT NULL THEN clock_timestamp() - COALESCE($5::interval, interval '10 minutes') ELSE NULL END,
           CASE WHEN $4 = 'DELIVERED' THEN clock_timestamp() ELSE NULL END,
           CASE WHEN $4 = 'CANCELLED' THEN clock_timestamp() ELSE NULL END
         )
         RETURNING id`,
        [customerId, rest.id, riderId, status, assignedInterval ?? null],
      );
      return res.rows[0].id;
    };

    // rGood: 3 delivered orders, 3 accepted offers, plus 1 customer-cancelled and 1 restaurant-cancelled order
    const goodOrd1 = await insertOrder(c1.id, 'DELIVERED', rGood.id);
    const goodOrd2 = await insertOrder(c1.id, 'DELIVERED', rGood.id);
    const goodOrd3 = await insertOrder(c2.id, 'DELIVERED', rGood.id);
    const custCancelled = await insertOrder(c1.id, 'CANCELLED', rGood.id);
    const restCancelled = await insertOrder(c2.id, 'CANCELLED', rGood.id);

    for (const oid of [goodOrd1, goodOrd2, goodOrd3]) {
      await pool.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
         VALUES ($1, $2, 'ACCEPTED', 1, clock_timestamp() + interval '30 seconds', clock_timestamp())`,
        [oid, rGood.id],
      );
    }
    // Add CANCELLED offers (must be excluded completely)
    for (const oid of [custCancelled, restCancelled]) {
      await pool.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
         VALUES ($1, $2, 'CANCELLED', 1, clock_timestamp() + interval '30 seconds', clock_timestamp())`,
        [oid, rGood.id],
      );
    }

    // rPoor: duplicate REJECTED rows on the SAME order (must count ONCE, not twice!)
    // plus 1 EXPIRED offer on another order
    const poorOrd1 = await insertOrder(c1.id, 'READY', null);
    const poorOrd2 = await insertOrder(c2.id, 'READY', null);
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
       VALUES
         ($1, $3, 'REJECTED', 1, clock_timestamp() + interval '30 seconds', clock_timestamp()),
         ($1, $3, 'REJECTED', 2, clock_timestamp() + interval '30 seconds', clock_timestamp()),
         ($2, $3, 'EXPIRED',  1, clock_timestamp() - interval '10 seconds', clock_timestamp())`,
      [poorOrd1, poorOrd2, rPoor.id],
    );

    // Fetch all 3 scores (including duplicate ID in input list) in ONE batched query
    const nowMs = Date.now();
    const scores = await getRiderReliabilityScores(
      [rNew.id, rGood.id, rPoor.id, rGood.id],
      { nowMs },
    );

    assert.equal(scores.size, 3);

    const newScore = scores.get(rNew.id)!;
    assert.equal(newScore.sample_size, 0);
    assert.equal(newScore.confidence_level, 'LOW');
    assert.equal(newScore.breakdown.acceptance.smoothed_rate, 0.8);

    const goodScore = scores.get(rGood.id)!;
    assert.equal(goodScore.breakdown.acceptance.accepted, 3);
    assert.equal(goodScore.breakdown.acceptance.rejected, 0);
    assert.equal(goodScore.breakdown.acceptance.expired, 0);
    assert.equal(goodScore.breakdown.completion.delivered, 3);
    assert.equal(goodScore.breakdown.completion.excluded_cancelled, 2);
    assert.equal(goodScore.breakdown.completion.stale_unfinished, 0);

    const poorScore = scores.get(rPoor.id)!;
    // Duplicate REJECTED rows on poorOrd1 must count ONCE!
    assert.equal(poorScore.breakdown.acceptance.rejected, 1);
    assert.equal(poorScore.breakdown.acceptance.expired, 1);
    assert.equal(poorScore.sample_size, 2);
    assert.ok(goodScore.reliability_score > newScore.reliability_score);
    assert.ok(newScore.reliability_score > poorScore.reliability_score);

    // Empty input returns empty Map safely
    const empty = await getRiderReliabilityScores([]);
    assert.equal(empty.size, 0);
  });
});
