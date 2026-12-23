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
  expireOverdueOffers,
  processDispatchJob,
  relayPendingOutboxJobs,
} from '../../src/modules/dispatch/dispatch.service';
import {
  ensureConsumerGroup,
  handleStreamMessage,
  reclaimStuckMessages,
} from '../../src/modules/dispatch/dispatch.worker';
import {
  markStaleRidersOffline,
  riderHeartbeatKey,
  ridersGeoKey,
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
  customerToken: string,
  restaurantId: string,
  restaurantToken: string,
  total = 500,
  eventId = `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`,
) {
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .send({ restaurant_id: restaurantId, total });
  assert.equal(createRes.status, 201);
  const orderId: string = createRes.body.id;

  const hook = signedWebhook({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: total },
  });
  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', hook.header)
    .send(hook.raw);
  assert.equal(payRes.status, 200);

  const accRes = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'ACCEPTED' });
  assert.equal(accRes.status, 200);

  const readyRes = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set('Authorization', `Bearer ${restaurantToken}`)
    .send({ status: 'READY' });
  assert.equal(readyRes.status, 200);
  assert.equal(readyRes.body.dispatch_status, 'QUEUED');

  return { orderId, dispatchRound: readyRes.body.dispatch_round as number };
}

describe('Phase 4 integration (real PostgreSQL test DB + isolated Redis prefix)', () => {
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

  it('validates GPS coordinates, rejects out-of-order updates, and detects offline after 60s', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    assert.equal(actors.status, 201);
    const rider = actors.body.riders[0];

    // Confirm eval seeding placed rider in Redis GEO with active heartbeat
    const hb = await redis.get(riderHeartbeatKey(rider.id));
    assert.ok(hb, 'eval rider should have an active Redis heartbeat');
    const pos = await redis.geopos(ridersGeoKey(), rider.id);
    assert.ok(pos && pos[0], 'eval rider should be seeded in Redis GEO');

    // Invalid coordinates rejected
    const badLat = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 95, lng: 80.6 });
    assert.equal(badLat.status, 400);

    const badLng = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.5, lng: 200 });
    assert.equal(badLng.status, 400);

    // Valid recent update applies
    const nowIso = new Date().toISOString();
    const okLoc = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.51, lng: 80.61, recorded_at: nowIso });
    assert.equal(okLoc.status, 200);
    assert.equal(okLoc.body.status, 'ONLINE');
    assert.equal(okLoc.body.ignored, false);

    // Older out-of-order GPS update is safely ignored
    const olderIso = new Date(Date.now() - 30_000).toISOString();
    const oldLoc = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 16.99, lng: 80.99, recorded_at: olderIso });
    assert.equal(oldLoc.status, 200);
    assert.equal(oldLoc.body.ignored, true);
    assert.equal(oldLoc.body.lat, 16.51);

    // Simulate 65 seconds with no GPS update -> sweeper marks OFFLINE and removes from Redis GEO
    await pool.query(
      `UPDATE riders SET last_location_at = clock_timestamp() - interval '65 seconds' WHERE id = $1`,
      [rider.id],
    );
    const offlined = await markStaleRidersOffline(60);
    assert.ok(offlined.includes(rider.id));

    const dbStatus = await pool.query<{ status: string }>(
      `SELECT status FROM riders WHERE id = $1`,
      [rider.id],
    );
    assert.equal(dbStatus.rows[0].status, 'OFFLINE');
    const hbAfter = await redis.get(riderHeartbeatKey(rider.id));
    assert.equal(hbAfter, null);
    const posAfter = await redis.geopos(ridersGeoKey(), rider.id);
    assert.equal(posAfter[0], null);
  });

  it('selects nearest eligible rider while excluding offline, no-location, and full-capacity riders', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 5,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 1,
      });
    const rest = actors.body.restaurants[0];
    const cust = actors.body.customers[0];
    const [rOffline, rNoLoc, rFull, rNear, rFar] = actors.body.riders;

    // Set exact restaurant coordinates
    await pool.query(`UPDATE restaurants SET lat = 16.5, lng = 80.6 WHERE id = $1`, [
      rest.id,
    ]);

    // rOffline: closest, but OFFLINE
    await pool.query(
      `UPDATE riders SET status = 'OFFLINE', last_lat = 16.5001, last_lng = 80.6001, last_location_at = clock_timestamp() - interval '90 seconds' WHERE id = $1`,
      [rOffline.id],
    );
    await redis.del(riderHeartbeatKey(rOffline.id));

    // rNoLoc: ONLINE flag, but no location
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', last_lat = NULL, last_lng = NULL, last_location_at = NULL WHERE id = $1`,
      [rNoLoc.id],
    );
    await redis.zrem(ridersGeoKey(), rNoLoc.id);
    await redis.del(riderHeartbeatKey(rNoLoc.id));

    // rFull: closest online rider, but capacity full (active_orders_count = 1, capacity = 1)
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 1, last_lat = 16.5002, last_lng = 80.6002, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFull.id],
    );
    await seedRiderLocationInRedis(rFull.id, 16.5002, 80.6002);

    // rNear: eligible, ~550m away
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.505, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rNear.id],
    );
    await seedRiderLocationInRedis(rNear.id, 16.505, 80.6);

    // rFar: eligible, ~2.2km away
    await pool.query(
      `UPDATE riders SET status = 'ONLINE', active_orders_count = 0, last_lat = 16.52, last_lng = 80.6, last_location_at = clock_timestamp() WHERE id = $1`,
      [rFar.id],
    );
    await seedRiderLocationInRedis(rFar.id, 16.52, 80.6);

    const { orderId, dispatchRound } = await createPaidReadyOrder(
      app,
      cust.token,
      rest.id,
      rest.token,
    );

    const jobResult = await processDispatchJob({
      order_id: orderId,
      dispatch_round: dispatchRound,
    });
    assert.equal(jobResult.action, 'OFFER_CREATED');
    assert.equal(jobResult.rider_id, rNear.id);

    // Verify exact required GET /api/riders/:id/offers response shape
    const offersRes = await request(app)
      .get(`/api/riders/${rNear.id}/offers`)
      .set('Authorization', `Bearer ${rNear.token}`);
    assert.equal(offersRes.status, 200);
    assert.equal(offersRes.body.offers.length, 1);
    assert.deepEqual(Object.keys(offersRes.body.offers[0]).sort(), [
      'offer_id',
      'order_id',
    ]);
    assert.equal(offersRes.body.offers[0].order_id, orderId);

    // Duplicate dispatch job processing is idempotent
    const dupResult = await processDispatchJob({
      order_id: orderId,
      dispatch_round: dispatchRound,
    });
    assert.equal(dupResult.action, 'SKIPPED');

    // Reject offer -> queues next dispatch round -> selects rFar (never repeats rNear)
    const rejectRes = await request(app)
      .post(`/api/riders/${rNear.id}/offers/${offersRes.body.offers[0].offer_id}/reject`)
      .set('Authorization', `Bearer ${rNear.token}`);
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.status, 'REJECTED');

    const nextResult = await processDispatchJob({
      order_id: orderId,
      dispatch_round: dispatchRound + 1,
    });
    assert.equal(nextResult.action, 'OFFER_CREATED');
    assert.equal(nextResult.rider_id, rFar.id);

    // rFar accepts successfully -> active_orders_count = 1 and order assigned
    const acceptRes = await request(app)
      .post(`/api/riders/${rFar.id}/offers/${nextResult.offer_id}/accept`)
      .set('Authorization', `Bearer ${rFar.token}`);
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.body.status, 'ACCEPTED');

    const orderAfter = await pool.query<{
      assigned_rider_id: string;
      dispatch_status: string;
    }>(`SELECT assigned_rider_id, dispatch_status FROM orders WHERE id = $1`, [
      orderId,
    ]);
    assert.equal(orderAfter.rows[0].assigned_rider_id, rFar.id);
    assert.equal(orderAfter.rows[0].dispatch_status, 'ASSIGNED');
  });

  it('expires overdue offers, rejects late acceptance with 409, commits EXPIRED, and dispatches next rider', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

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
    await pool.query(`UPDATE riders SET last_lat = 16.501, last_lng = 80.6 WHERE id = $1`, [r1.id]);
    await seedRiderLocationInRedis(r1.id, 16.501, 80.6);
    await pool.query(`UPDATE riders SET last_lat = 16.505, last_lng = 80.6 WHERE id = $1`, [r2.id]);
    await seedRiderLocationInRedis(r2.id, 16.505, 80.6);

    const { orderId, dispatchRound } = await createPaidReadyOrder(
      app,
      cust.token,
      rest.id,
      rest.token,
    );

    const firstOffer = await processDispatchJob({
      order_id: orderId,
      dispatch_round: dispatchRound,
    });
    assert.equal(firstOffer.action, 'OFFER_CREATED');
    assert.equal(firstOffer.rider_id, r1.id);

    // Force offer past its 30s expiration time (simulating wait beyond expiry)
    await pool.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [firstOffer.offer_id],
    );

    // Late acceptance must be rejected with 409 AND commit EXPIRED + next outbox row
    const lateAccept = await request(app)
      .post(`/api/riders/${r1.id}/offers/${firstOffer.offer_id}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.body.error.code, 'OFFER_EXPIRED');

    const offerRow = await pool.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1`,
      [firstOffer.offer_id],
    );
    assert.equal(offerRow.rows[0].status, 'EXPIRED');

    // Next dispatch round picks r2
    const nextOffer = await processDispatchJob({
      order_id: orderId,
      dispatch_round: dispatchRound + 1,
    });
    assert.equal(nextOffer.action, 'OFFER_CREATED');
    assert.equal(nextOffer.rider_id, r2.id);

    // Sweeper expiry also works automatically on overdue offers
    await pool.query(
      `UPDATE dispatch_offers SET expires_at = clock_timestamp() - interval '2 seconds' WHERE id = $1`,
      [nextOffer.offer_id],
    );
    const swept = await expireOverdueOffers();
    assert.equal(swept, 1);
    const sweptRow = await pool.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE id = $1`,
      [nextOffer.offer_id],
    );
    assert.equal(sweptRow.rows[0].status, 'EXPIRED');
  });

  it('prevents double dispatch, double accept, and capacity overflow under parallel concurrency', async () => {
    await cleanupPrefixedRedisKeys();
    await truncateTestDb();

    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 1,
      });
    const rest = actors.body.restaurants[0];
    const [c1, c2] = actors.body.customers;
    const [r1, r2] = actors.body.riders;

    const order1 = await createPaidReadyOrder(app, c1.token, rest.id, rest.token);
    const order2 = await createPaidReadyOrder(app, c2.token, rest.id, rest.token);

    // Two workers processing the same order concurrently -> at most ONE OFFER_CREATED
    const workerResults = await Promise.all([
      processDispatchJob({ order_id: order1.orderId, dispatch_round: order1.dispatchRound }),
      processDispatchJob({ order_id: order1.orderId, dispatch_round: order1.dispatchRound }),
      processDispatchJob({ order_id: order1.orderId, dispatch_round: order1.dispatchRound }),
    ]);
    const createdOffers = workerResults.filter((r) => r.action === 'OFFER_CREATED');
    assert.equal(createdOffers.length, 1);

    const activeOfferCount = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1 AND status IN ('PENDING','ACCEPTED')`,
      [order1.orderId],
    );
    assert.equal(Number(activeOfferCount.rows[0].cnt), 1);

    // Race test: simulate two pending offers on the same capacity-1 rider (r1)
    // and accept both simultaneously -> exactly ONE succeeds, ONE gets 409 RIDER_CAPACITY_FULL
    const offer1Id = createdOffers[0].offer_id!;
    const winnerRider = createdOffers[0].rider_id === r1.id ? r1 : r2;
    const synthOffer = await pool.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at)
       VALUES ($1, $2, 'PENDING', $3, clock_timestamp() + interval '30 seconds')
       RETURNING id`,
      [order2.orderId, winnerRider.id, order2.dispatchRound],
    );
    const offer2Id = synthOffer.rows[0].id;

    const [capRes1, capRes2] = await Promise.all([
      request(app)
        .post(`/api/riders/${winnerRider.id}/offers/${offer1Id}/accept`)
        .set('Authorization', `Bearer ${winnerRider.token}`),
      request(app)
        .post(`/api/riders/${winnerRider.id}/offers/${offer2Id}/accept`)
        .set('Authorization', `Bearer ${winnerRider.token}`),
    ]);

    const capStatuses = [capRes1.status, capRes2.status].sort();
    assert.deepEqual(capStatuses, [200, 409]);

    const offer1Won = capRes1.status === 200;
    const winningOrderId = offer1Won ? order1.orderId : order2.orderId;
    const winningOfferId = offer1Won ? offer1Id : offer2Id;
    const losingOrderId = offer1Won ? order2.orderId : order1.orderId;
    const losingOfferId = offer1Won ? offer2Id : offer1Id;
    const losingRes = offer1Won ? capRes2 : capRes1;

    assert.equal(losingRes.body.error.code, 'RIDER_CAPACITY_FULL');

    const [winOfferRow, loseOfferRow, winOrderRow, loseOrderRow] = await Promise.all([
      pool.query<{ status: string }>(`SELECT status FROM dispatch_offers WHERE id = $1`, [winningOfferId]),
      pool.query<{ status: string }>(`SELECT status FROM dispatch_offers WHERE id = $1`, [losingOfferId]),
      pool.query<{ assigned_rider_id: string | null }>(`SELECT assigned_rider_id FROM orders WHERE id = $1`, [winningOrderId]),
      pool.query<{ assigned_rider_id: string | null }>(`SELECT assigned_rider_id FROM orders WHERE id = $1`, [losingOrderId]),
    ]);
    assert.equal(winOfferRow.rows[0].status, 'ACCEPTED');
    assert.equal(loseOfferRow.rows[0].status, 'CANCELLED');
    assert.equal(winOrderRow.rows[0].assigned_rider_id, winnerRider.id);
    assert.equal(loseOrderRow.rows[0].assigned_rider_id, null);

    const riderAfterCap = await pool.query<{ active_orders_count: number; capacity: number }>(
      `SELECT active_orders_count, capacity FROM riders WHERE id = $1`,
      [winnerRider.id],
    );
    assert.equal(riderAfterCap.rows[0].active_orders_count, 1);
    assert.ok(riderAfterCap.rows[0].active_orders_count <= riderAfterCap.rows[0].capacity);

    // Race test: two different riders attempt to accept the winning offer concurrently
    // Only the rider who owns the accepted offer gets idempotent 200; the other gets 403.
    const otherRider = winnerRider.id === r1.id ? r2 : r1;
    const [race1, race2] = await Promise.all([
      request(app)
        .post(`/api/riders/${winnerRider.id}/offers/${winningOfferId}/accept`)
        .set('Authorization', `Bearer ${winnerRider.token}`),
      request(app)
        .post(`/api/riders/${otherRider.id}/offers/${winningOfferId}/accept`)
        .set('Authorization', `Bearer ${otherRider.token}`),
    ]);
    assert.equal(race2.status, 403);
    assert.equal(race1.status, 200);

    // Verify DB partial unique index forbids inserting a second active offer for the winning order
    await assert.rejects(
      async () => {
        await pool.query(
          `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at)
           VALUES ($1, $2, 'PENDING', 99, clock_timestamp() + interval '30 seconds')`,
          [winningOrderId, otherRider.id],
        );
      },
      (err: unknown) => (err as { code?: string })?.code === '23505',
    );
  });

  it('recovers stuck pending messages after a simulated worker crash using XAUTOCLAIM', async () => {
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

    const { orderId } = await createPaidReadyOrder(app, cust.token, rest.id, rest.token);

    // Relay outbox job into Redis Stream
    const relayed = await relayPendingOutboxJobs();
    assert.equal(relayed, 1);

    const stream = dispatchStreamKey();
    const group = dispatchConsumerGroup();

    const crashedWorker = createRedisClient('crashed-worker-test', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });
    const recoveryWorker = createRedisClient('recovery-worker-test', {
      enableCommandTimeout: false,
      maxRetriesPerRequest: null,
    });

    try {
      await ensureConsumerGroup(crashedWorker, stream, group);
      await ensureConsumerGroup(recoveryWorker, stream, group);

      // Worker 1 reads the message and crashes WITHOUT calling XACK
      const claimed = (await crashedWorker.xreadgroup(
        'GROUP',
        group,
        'crashed-consumer',
        'COUNT',
        1,
        'STREAMS',
        stream,
        '>',
      )) as Array<[string, Array<[string, string[]]>]> | null;
      assert.ok(claimed && claimed[0][1].length === 1);

      // Confirm message is still pending in PEL
      const pelBefore = (await recoveryWorker.xpending(stream, group)) as [number];
      assert.equal(Number(pelBefore[0]), 1);

      // Small pause so minIdleMs=10 passes
      await new Promise((r) => setTimeout(r, 40));

      // Recovery worker reclaims stuck message via XAUTOCLAIM, processes & XACKs after commit
      const reclaimed = await reclaimStuckMessages(
        recoveryWorker,
        'recovery-consumer',
        10,
      );
      assert.equal(reclaimed, 1);

      const pelAfter = (await recoveryWorker.xpending(stream, group)) as [number];
      assert.equal(Number(pelAfter[0]), 0);

      // Offer was created for the rider
      const offers = await request(app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      assert.equal(offers.status, 200);
      assert.equal(offers.body.offers.length, 1);
      assert.equal(offers.body.offers[0].order_id, orderId);

      // Replaying handleStreamMessage on a duplicate message is completely idempotent
      const [msgId, msgFields] = claimed[0][1][0];
      await handleStreamMessage(recoveryWorker, stream, group, msgId, msgFields);
      const countRes = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = $1`,
        [orderId],
      );
      assert.equal(Number(countRes.rows[0].cnt), 1);
    } finally {
      crashedWorker.disconnect();
      recoveryWorker.disconnect();
    }
  });
});
