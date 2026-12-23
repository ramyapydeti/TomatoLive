import './setupEnv';
import { before, beforeEach, after, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { computeWebhookSignature } from '../../src/common/utils/crypto';
import { signAccessToken } from '../../src/common/middleware/auth';
import { processDispatchJob } from '../../src/modules/dispatch/dispatch.service';
import { pruneExpiredDispatchDecisions } from '../../src/modules/dispatch/dispatchDecisions';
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
    id: `evt_p84_${idx}_${Date.now()}_${Math.random().toString(36).slice(2)}`,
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

function makeAdminToken(): string {
  return signAccessToken({
    sub: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    role: 'ADMIN',
    actor_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
}

describe('Phase 8.4 explainable dispatch decisions & admin audit API', () => {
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

  it('persists weighted decision with scores, weights snapshot, exact offer reference, and exclusion precedence', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 6,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const [rPrevAndOffline, rOfflineNoLoc, rStale, rFull, rElig1, rElig2] =
      actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [
      rest.id,
    ]);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 1);

    // 1. Both already-offered AND offline -> precedence must pick EXCLUDED_ALREADY_OFFERED
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at, responded_at)
       VALUES ($1, $2, 'REJECTED', 0, clock_timestamp() + interval '30 seconds', clock_timestamp())`,
      [ord.orderId, rPrevAndOffline.id],
    );
    await pool.query(
      `UPDATE riders SET status = 'OFFLINE', last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rPrevAndOffline.id],
    );
    await seedRiderLocationInRedis(rPrevAndOffline.id, 16.501, 80.6);

    // 2. Both offline AND no location -> precedence must pick EXCLUDED_OFFLINE
    await pool.query(
      `UPDATE riders SET status = 'OFFLINE', last_lat = NULL, last_lng = NULL, last_location_at = NULL WHERE id = $1`,
      [rOfflineNoLoc.id],
    );
    await seedRiderLocationInRedis(rOfflineNoLoc.id, 16.5015, 80.6);

    // 3. Stale GPS
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.502, last_lng = 80.6, last_location_at = clock_timestamp() - interval '90 seconds' WHERE id = $1`,
      [rStale.id],
    );
    await seedRiderLocationInRedis(rStale.id, 16.502, 80.6);

    // 4. Full capacity
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 2, capacity = 2, last_lat = 16.5025, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFull.id],
    );
    await seedRiderLocationInRedis(rFull.id, 16.5025, 80.6);

    // 5 & 6. Two eligible riders
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.503, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rElig1.id],
    );
    await seedRiderLocationInRedis(rElig1.id, 16.503, 80.6);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.505, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rElig2.id],
    );
    await seedRiderLocationInRedis(rElig2.id, 16.505, 80.6);

    const res = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(res.action, 'OFFER_CREATED');

    const dbDec = await pool.query(
      `SELECT * FROM dispatch_decisions WHERE order_id = $1 AND dispatch_round = $2`,
      [ord.orderId, ord.dispatchRound],
    );
    assert.equal(dbDec.rowCount, 1);
    const dec = dbDec.rows[0];
    assert.equal(dec.selected_rider_id, res.rider_id);
    assert.equal(dec.offer_id, res.offer_id);
    assert.equal(dec.algorithm, 'weighted');
    assert.equal(dec.algorithm_version, 'weighted-v1');
    assert.equal(dec.search_radius_km, 3);
    assert.equal(dec.scoring_skipped, false);
    assert.equal(dec.decision_reason, 'SELECTED_WEIGHTED_TOP_RANK');
    assert.equal(dec.eligible_count, 2);
    assert.equal(dec.excluded_count, 4);
    assert.equal(dec.candidate_count, 6);
    assert.ok(dec.weights && Math.abs(dec.weights.distance - 0.35) < 1e-6);

    const byId = new Map<string, { outcome: string; reason: string; overall_score: number | null }>(
      dec.candidates.map((c: { rider_id: string; outcome: string; reason: string; overall_score: number | null }) => [c.rider_id, c]),
    );
    assert.equal(byId.get(rPrevAndOffline.id)?.reason, 'EXCLUDED_ALREADY_OFFERED');
    assert.equal(byId.get(rOfflineNoLoc.id)?.reason, 'EXCLUDED_OFFLINE');
    assert.equal(byId.get(rStale.id)?.reason, 'EXCLUDED_STALE_GPS');
    assert.equal(byId.get(rFull.id)?.reason, 'EXCLUDED_CAPACITY_FULL');
    assert.equal(byId.get(res.rider_id!)?.outcome, 'SELECTED');
    assert.ok(byId.get(res.rider_id!)!.overall_score! >= 0 && byId.get(res.rider_id!)!.overall_score! <= 1);

    // Duplicate replay MUST exit SKIPPED without creating a second row or altering existing
    const replay = await processDispatchJob({
      order_id: ord.orderId,
      dispatch_round: ord.dispatchRound,
    });
    assert.equal(replay.action, 'SKIPPED');
    const afterCount = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_decisions WHERE order_id = $1`,
      [ord.orderId],
    );
    assert.equal(afterCount.rows[0].cnt, 1);

    // FK ON DELETE RESTRICT must protect audit history from accidental deletion
    await assert.rejects(
      () => pool.query(`DELETE FROM orders WHERE id = $1`, [ord.orderId]),
      (err: unknown) => (err as { code?: string })?.code === '23503',
    );
  });

  it('persists distance-mode decisions and single-candidate skipped scoring with null scores', async () => {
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
    const [r1, r2] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [r1.id],
    );
    await seedRiderLocationInRedis(r1.id, 16.501, 80.6);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.504, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [r2.id],
    );
    await seedRiderLocationInRedis(r2.id, 16.504, 80.6);

    // Distance mode with 2 riders
    const ord1 = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 10);
    const prevAlgo = env.DISPATCH_ALGORITHM;
    try {
      (env as { DISPATCH_ALGORITHM: 'distance' | 'weighted' }).DISPATCH_ALGORITHM = 'distance';
      const distRes = await processDispatchJob({
        order_id: ord1.orderId,
        dispatch_round: ord1.dispatchRound,
      });
      assert.equal(distRes.action, 'OFFER_CREATED');
      assert.equal(distRes.rider_id, r1.id);
    } finally {
      (env as { DISPATCH_ALGORITHM: 'distance' | 'weighted' }).DISPATCH_ALGORITHM = prevAlgo;
    }

    const d1 = (
      await pool.query(`SELECT * FROM dispatch_decisions WHERE order_id = $1`, [ord1.orderId])
    ).rows[0];
    assert.equal(d1.algorithm, 'distance');
    assert.equal(d1.algorithm_version, 'distance-v1');
    assert.equal(d1.weights, null);
    assert.equal(d1.scoring_skipped, true);
    assert.equal(d1.decision_reason, 'SELECTED_NEAREST_ELIGIBLE');
    assert.equal(d1.candidates[0].overall_score, null);

    // Weighted mode with only 1 eligible rider (r2 offline) -> scoring_skipped = true
    await pool.query(`UPDATE riders SET status = 'OFFLINE' WHERE id = $1`, [r2.id]);
    await redis.del(riderHeartbeatKey(r2.id));
    const ord2 = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 11);
    const singleRes = await processDispatchJob({
      order_id: ord2.orderId,
      dispatch_round: ord2.dispatchRound,
    });
    assert.equal(singleRes.action, 'OFFER_CREATED');

    const d2 = (
      await pool.query(`SELECT * FROM dispatch_decisions WHERE order_id = $1`, [ord2.orderId])
    ).rows[0];
    assert.equal(d2.algorithm, 'weighted');
    assert.equal(d2.scoring_skipped, true);
    assert.equal(d2.weights, null);
    assert.equal(d2.decision_reason, 'SELECTED_SINGLE_ELIGIBLE_CANDIDATE');
    assert.equal(d2.candidates[0].overall_score, null);
  });

  it('persists EXHAUSTED decisions for no riders, all excluded, retry rounds, and restaurant not found', async () => {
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
    const [r1] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);

    // Case A: zero riders in Redis GEO
    await cleanupPrefixedRedisKeys();
    const ordA = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 20);
    const resA = await processDispatchJob({
      order_id: ordA.orderId,
      dispatch_round: ordA.dispatchRound,
    });
    assert.equal(resA.action, 'EXHAUSTED');

    const decA0 = (
      await pool.query(
        `SELECT * FROM dispatch_decisions WHERE order_id = $1 AND dispatch_round = $2`,
        [ordA.orderId, ordA.dispatchRound],
      )
    ).rows[0];
    assert.equal(decA0.selected_rider_id, null);
    assert.equal(decA0.offer_id, null);
    assert.equal(decA0.search_radius_km, null);
    assert.equal(decA0.decision_reason, 'NO_RIDERS_IN_RADIUS');

    // Retry round on same order with rider now ONLINE -> BOTH rounds persist
    const nextRound = ordA.dispatchRound + 1;
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [r1.id],
    );
    await seedRiderLocationInRedis(r1.id, 16.501, 80.6);
    await pool.query(
      `UPDATE orders SET dispatch_round = $2, dispatch_status = 'QUEUED' WHERE id = $1`,
      [ordA.orderId, nextRound],
    );
    const resA1 = await processDispatchJob({ order_id: ordA.orderId, dispatch_round: nextRound });
    assert.equal(resA1.action, 'OFFER_CREATED');

    const rounds = await pool.query<{ dispatch_round: number; offer_id: string | null }>(
      `SELECT dispatch_round, offer_id FROM dispatch_decisions WHERE order_id = $1 ORDER BY dispatch_round ASC`,
      [ordA.orderId],
    );
    assert.equal(rounds.rowCount, 2);
    assert.equal(rounds.rows[0].dispatch_round, ordA.dispatchRound);
    assert.equal(rounds.rows[0].offer_id, null);
    assert.equal(rounds.rows[1].dispatch_round, nextRound);
    assert.equal(rounds.rows[1].offer_id, resA1.offer_id);

    // Case B: rider returned by GEO but excluded (OFFLINE)
    await pool.query(`UPDATE riders SET status = 'OFFLINE' WHERE id = $1`, [r1.id]);
    const ordB = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 21);
    const resB = await processDispatchJob({
      order_id: ordB.orderId,
      dispatch_round: ordB.dispatchRound,
    });
    assert.equal(resB.action, 'EXHAUSTED');
    const decB = (
      await pool.query(`SELECT * FROM dispatch_decisions WHERE order_id = $1`, [ordB.orderId])
    ).rows[0];
    assert.equal(decB.decision_reason, 'ALL_CANDIDATES_EXCLUDED');
    assert.equal(decB.search_radius_km, 12); // widest ring where Redis returned excluded rider
    assert.equal(decB.candidates[0].reason, 'EXCLUDED_OFFLINE');

    // Case C: RESTAURANT_NOT_FOUND path
    const ordC = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 22);
    const origQuery = pool.query.bind(pool);
    const spy = mock.method(
      pool,
      'query',
      (...args: Parameters<typeof pool.query>) => {
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
        if (text.includes('LEFT JOIN restaurants rt')) {
          return Promise.resolve({
            rowCount: 1,
            rows: [
              {
                id: ordC.orderId,
                restaurant_id: rest.id,
                status: 'READY',
                assigned_rider_id: null,
                dispatch_round: ordC.dispatchRound,
                lat: null,
                lng: null,
              },
            ],
          });
        }
        return origQuery(...args);
      },
    );
    try {
      const resC = await processDispatchJob({
        order_id: ordC.orderId,
        dispatch_round: ordC.dispatchRound,
      });
      assert.equal(resC.action, 'EXHAUSTED');
      assert.equal(resC.reason, 'RESTAURANT_NOT_FOUND');
    } finally {
      spy.mock.restore();
    }
    const decC = (
      await pool.query(`SELECT * FROM dispatch_decisions WHERE order_id = $1`, [ordC.orderId])
    ).rows[0];
    assert.equal(decC.decision_reason, 'RESTAURANT_NOT_FOUND');
  });

  it('records revalidation failure when top candidate turns OFFLINE before FOR UPDATE and falls back to #2', async () => {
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
    const [rCloser, rFallback] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rCloser.id],
    );
    await seedRiderLocationInRedis(rCloser.id, 16.501, 80.6);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.504, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFallback.id],
    );
    await seedRiderLocationInRedis(rFallback.id, 16.504, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 30);

    // Flip rCloser OFFLINE right after unlocked discovery, before FOR UPDATE revalidation
    const origQuery = pool.query.bind(pool);
    let flipped = false;
    const spy = mock.method(
      pool,
      'query',
      async (...args: Parameters<typeof pool.query>) => {
        const result = await origQuery(...args);
        const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
        if (!flipped && text.includes('WITH dedup_offers')) {
          flipped = true;
          await origQuery(`UPDATE riders SET status = 'OFFLINE' WHERE id = $1`, [rCloser.id]);
        }
        return result;
      },
    );
    try {
      const res = await processDispatchJob({
        order_id: ord.orderId,
        dispatch_round: ord.dispatchRound,
      });
      assert.equal(res.action, 'OFFER_CREATED');
      assert.equal(res.rider_id, rFallback.id);
    } finally {
      spy.mock.restore();
    }

    const dec = (
      await pool.query(`SELECT * FROM dispatch_decisions WHERE order_id = $1`, [ord.orderId])
    ).rows[0];
    assert.equal(dec.decision_reason, 'SELECTED_AFTER_REVALIDATION_SKIP');
    assert.equal(dec.selected_rider_id, rFallback.id);
    const failed = dec.candidates.find((c: { rider_id: string }) => c.rider_id === rCloser.id);
    assert.equal(failed.outcome, 'REVALIDATION_FAILED');
    assert.equal(failed.reason, 'REVALIDATION_OFFLINE');
  });

  it('rolls back offer and order status if decision insert fails (atomicity)', async () => {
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
    const [r1] = actors.body.riders;

    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [r1.id],
    );
    await seedRiderLocationInRedis(r1.id, 16.501, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 40);

    await pool.query(`
      CREATE OR REPLACE FUNCTION fail_decision_insert_test() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'Simulated audit insert failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_decision_insert_test
        BEFORE INSERT ON dispatch_decisions
        FOR EACH ROW EXECUTE FUNCTION fail_decision_insert_test();
    `);

    try {
      await assert.rejects(
        () => processDispatchJob({ order_id: ord.orderId, dispatch_round: ord.dispatchRound }),
        /Simulated audit insert failure/,
      );
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_fail_decision_insert_test ON dispatch_decisions;
        DROP FUNCTION IF EXISTS fail_decision_insert_test();
      `);
    }

    const offers = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1`,
      [ord.orderId],
    );
    const decisions = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_decisions WHERE order_id = $1`,
      [ord.orderId],
    );
    const orderState = await pool.query<{ dispatch_status: string }>(
      `SELECT dispatch_status FROM orders WHERE id = $1`,
      [ord.orderId],
    );
    assert.equal(offers.rows[0].cnt, 0);
    assert.equal(decisions.rows[0].cnt, 0);
    assert.equal(orderState.rows[0].dispatch_status, 'QUEUED');
  });

  it('creates exactly one offer and one decision under 10 concurrent dispatch attempts', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 3,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    for (let i = 0; i < actors.body.riders.length; i++) {
      const r = actors.body.riders[i];
      const lat = 16.501 + i * 0.001;
      await pool.query(
        `UPDATE riders SET status = 'ONLINE', last_lat = $2, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
        [r.id, lat],
      );
      await seedRiderLocationInRedis(r.id, lat, 80.6);
    }

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 50);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        processDispatchJob({ order_id: ord.orderId, dispatch_round: ord.dispatchRound }),
      ),
    );
    assert.equal(results.filter((r) => r.action === 'OFFER_CREATED').length, 1);

    const offers = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_offers WHERE order_id = $1`,
      [ord.orderId],
    );
    const decisions = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_decisions WHERE order_id = $1`,
      [ord.orderId],
    );
    assert.equal(offers.rows[0].cnt, 1);
    assert.equal(decisions.rows[0].cnt, 1);
  });

  it('skips decision inserts when DISPATCH_DECISIONS_ENABLED=false', async () => {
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
    const [r1] = actors.body.riders;
    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [rest.id]);
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = 16.501, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [r1.id],
    );
    await seedRiderLocationInRedis(r1.id, 16.501, 80.6);

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 60);
    const prev = env.DISPATCH_DECISIONS_ENABLED;
    try {
      (env as { DISPATCH_DECISIONS_ENABLED: boolean }).DISPATCH_DECISIONS_ENABLED = false;
      const res = await processDispatchJob({
        order_id: ord.orderId,
        dispatch_round: ord.dispatchRound,
      });
      assert.equal(res.action, 'OFFER_CREATED');
    } finally {
      (env as { DISPATCH_DECISIONS_ENABLED: boolean }).DISPATCH_DECISIONS_ENABLED = prev;
    }

    const cnt = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM dispatch_decisions WHERE order_id = $1`,
      [ord.orderId],
    );
    assert.equal(cnt.rows[0].cnt, 0);
  });

  it('enforces ADMIN-only API auth, validation, empty history, cursor pagination, and bounded retention', async () => {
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
    const [r1] = actors.body.riders;
    const adminToken = makeAdminToken();

    const ord = await createPaidReadyOrder(app, cust.token, rest.id, rest.token, 70);

    // 401 unauthenticated
    assert.equal(
      (await request(app).get(`/api/admin/orders/${ord.orderId}/dispatch-decisions`)).status,
      401,
    );
    // 403 for CUSTOMER, RESTAURANT, RIDER
    for (const tok of [cust.token, rest.token, r1.token]) {
      const r = await request(app)
        .get(`/api/admin/orders/${ord.orderId}/dispatch-decisions`)
        .set('Authorization', `Bearer ${tok}`);
      assert.equal(r.status, 403);
    }
    // 400 invalid UUID
    assert.equal(
      (
        await request(app)
          .get('/api/admin/orders/not-a-uuid/dispatch-decisions')
          .set('Authorization', `Bearer ${adminToken}`)
      ).status,
      400,
    );
    // 404 missing order
    assert.equal(
      (
        await request(app)
          .get('/api/admin/orders/00000000-0000-4000-8000-000000000999/dispatch-decisions')
          .set('Authorization', `Bearer ${adminToken}`)
      ).status,
      404,
    );
    // 200 empty history for existing order
    const emptyRes = await request(app)
      .get(`/api/admin/orders/${ord.orderId}/dispatch-decisions`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(emptyRes.body.decisions, []);
    assert.equal(emptyRes.body.pagination.has_more, false);
    assert.equal(emptyRes.body.pagination.next_before_round, null);

    // Insert 4 rounds (3 expired > 30 days, 1 recent) to test pagination + bounded retention
    for (const round of [0, 1, 2, 3]) {
      const ageInterval = round < 3 ? `interval '45 days'` : `interval '1 hour'`;
      await pool.query(
        `INSERT INTO dispatch_decisions (
           order_id, dispatch_round, algorithm, algorithm_version, decision_reason, created_at
         ) VALUES ($1, $2, 'weighted', 'weighted-v1', 'NO_RIDERS_IN_RADIUS', clock_timestamp() - ${ageInterval})`,
        [ord.orderId, round],
      );
    }

    // Cursor pagination descending: limit=2 -> [3, 2], then before_round=2 -> [1, 0]
    const page1 = await request(app)
      .get(`/api/admin/orders/${ord.orderId}/dispatch-decisions?limit=2`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(page1.status, 200);
    assert.deepEqual(
      page1.body.decisions.map((d: { dispatch_round: number }) => d.dispatch_round),
      [3, 2],
    );
    assert.equal(page1.body.pagination.has_more, true);
    assert.equal(page1.body.pagination.next_before_round, 2);

    const page2 = await request(app)
      .get(`/api/admin/orders/${ord.orderId}/dispatch-decisions?limit=2&before_round=2`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(page2.status, 200);
    assert.deepEqual(
      page2.body.decisions.map((d: { dispatch_round: number }) => d.dispatch_round),
      [1, 0],
    );
    assert.equal(page2.body.pagination.has_more, false);
    assert.equal(page2.body.pagination.next_before_round, null);

    // Bounded retention: batchSize=2 deletes only 2 of the 3 expired rows
    const deleted1 = await pruneExpiredDispatchDecisions({ retentionDays: 30, batchSize: 2 });
    assert.equal(deleted1, 2);
    const deleted2 = await pruneExpiredDispatchDecisions({ retentionDays: 30, batchSize: 2 });
    assert.equal(deleted2, 1);
    const deleted3 = await pruneExpiredDispatchDecisions({ retentionDays: 30, batchSize: 2 });
    assert.equal(deleted3, 0);

    const remaining = await pool.query<{ dispatch_round: number }>(
      `SELECT dispatch_round FROM dispatch_decisions WHERE order_id = $1`,
      [ord.orderId],
    );
    assert.deepEqual(
      remaining.rows.map((r) => r.dispatch_round),
      [3],
    );
  });
});
