import './setupEnv';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../../src/app';
import { pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { ensureRedisConnected, redis } from '../../src/config/redis';
import { signAccessToken } from '../../src/common/middleware/auth';
import { computeWebhookSignature } from '../../src/common/utils/crypto';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signedWebhook(payload: object, timestamp?: number, secret = WEBHOOK_SECRET) {
  const raw = JSON.stringify(payload);
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const sig = computeWebhookSignature(secret, ts, raw);
  return { raw, header: `t=${ts},v1=${sig}` };
}

describe('Phase 3 integration (real PostgreSQL test DB)', () => {
  const app = createApp();

  before(async () => {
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
  });

  after(async () => {
    const prefix = env.REDIS_KEY_PREFIX;
    if (prefix) {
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
    await pool.end();
    redis.disconnect();
  });

  it('registers CUSTOMER, RESTAURANT, RIDER, rejects ADMIN, and authenticates login', async () => {
    const adminAttempt = await request(app).post('/api/auth/register').send({
      email: 'admin@test.local',
      password: 'Password123!',
      name: 'Hacker',
      role: 'ADMIN',
    });
    assert.equal(adminAttempt.status, 403);
    assert.equal(adminAttempt.body.error.code, 'ADMIN_REGISTRATION_FORBIDDEN');

    const custReg = await request(app).post('/api/auth/register').send({
      email: 'cust1@test.local',
      password: 'Password123!',
      name: 'Customer One',
      role: 'CUSTOMER',
      lat: 16.5,
      lng: 80.6,
    });
    assert.equal(custReg.status, 201);
    assert.equal(custReg.body.user.role, 'CUSTOMER');
    assert.ok(custReg.body.user.actor_id);
    assert.ok(custReg.body.token);

    const dupReg = await request(app).post('/api/auth/register').send({
      email: 'cust1@test.local',
      password: 'Password123!',
      name: 'Duplicate',
      role: 'CUSTOMER',
    });
    assert.equal(dupReg.status, 409);
    assert.equal(dupReg.body.error.code, 'EMAIL_EXISTS');

    const login = await request(app).post('/api/auth/login').send({
      email: 'cust1@test.local',
      password: 'Password123!',
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.actor_id, custReg.body.user.actor_id);

    const badLogin = await request(app).post('/api/auth/login').send({
      email: 'cust1@test.local',
      password: 'WrongPassword!',
    });
    assert.equal(badLogin.status, 401);
  });

  it('POST /api/eval/actors returns exact required response structure', async () => {
    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.riders.length, 2);
    assert.equal(res.body.restaurants.length, 1);
    assert.equal(res.body.customers.length, 2);
    assert.equal(res.body.riders[0].capacity, 2);
    assert.ok(res.body.riders[0].id && res.body.riders[0].token);
    assert.ok(res.body.restaurants[0].id && res.body.restaurants[0].token);
    assert.ok(res.body.customers[0].id && res.body.customers[0].token);
  });

  it('enforces order idempotency, RBAC, state machine, outbox, and payment invariants', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const cust1 = actors.body.customers[0];
    const cust2 = actors.body.customers[1];
    const rest1 = actors.body.restaurants[0];
    const rider1 = actors.body.riders[0];

    // Rider cannot create order (RBAC)
    const riderOrder = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ restaurant_id: rest1.id, total: 500 });
    assert.equal(riderOrder.status, 403);

    // Create order with Idempotency-Key
    const create1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ restaurant_id: rest1.id, total: 500 });
    assert.equal(create1.status, 201);
    assert.equal(create1.body.status, 'PLACED');
    assert.equal(create1.body.total, 500);
    const orderId: string = create1.body.id;

    // Same key + same body -> returns original order
    const createReplay = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ total: 500, restaurant_id: rest1.id });
    assert.equal(createReplay.status, 200);
    assert.equal(createReplay.body.id, orderId);

    // Same key + different body -> 409 conflict
    const createConflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust1.token}`)
      .set('Idempotency-Key', 'idem-key-1')
      .send({ restaurant_id: rest1.id, total: 999 });
    assert.equal(createConflict.status, 409);
    assert.equal(createConflict.body.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // Other customer cannot view order
    const forbiddenView = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${cust2.token}`);
    assert.equal(forbiddenView.status, 403);

    // Unpaid order cannot be ACCEPTED
    const unpaidAccept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest1.token}`)
      .send({ status: 'ACCEPTED' });
    assert.equal(unpaidAccept.status, 409);
    assert.equal(unpaidAccept.body.error.code, 'PAYMENT_REQUIRED');

    // Wrong webhook signature -> 401
    const badSig = signedWebhook(
      { id: 'evt_bad_sig', type: 'payment.succeeded', data: { order_id: orderId, amount: 500 } },
      undefined,
      'wrong-secret',
    );
    const badSigRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', badSig.header)
      .send(badSig.raw);
    assert.equal(badSigRes.status, 401);
    assert.equal(badSigRes.body.error.code, 'WEBHOOK_SIGNATURE_INVALID');

    // Stale/replayed timestamp -> 401
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const staleSig = signedWebhook(
      { id: 'evt_stale', type: 'payment.succeeded', data: { order_id: orderId, amount: 500 } },
      staleTs,
    );
    const staleRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', staleSig.header)
      .send(staleSig.raw);
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.body.error.code, 'WEBHOOK_TIMESTAMP_INVALID');

    // Amount mismatch -> 400
    const mismatchSig = signedWebhook({
      id: 'evt_mismatch',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const mismatchRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', mismatchSig.header)
      .send(mismatchSig.raw);
    assert.equal(mismatchRes.status, 400);
    assert.equal(mismatchRes.body.error.code, 'PAYMENT_AMOUNT_MISMATCH');

    // Valid payment.succeeded -> 200 PAID
    const okSig = signedWebhook({
      id: 'evt_ok_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 500 },
    });
    const okRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', okSig.header)
      .send(okSig.raw);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.duplicate, false);
    assert.equal(okRes.body.payment_status, 'PAID');

    // Duplicate event_id -> idempotent 200 duplicate: true
    const dupRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', okSig.header)
      .send(okSig.raw);
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.body.duplicate, true);
    assert.equal(dupRes.body.payment_status, 'PAID');

    // Later payment.failed must NOT undo PAID
    const lateFailSig = signedWebhook({
      id: 'evt_late_fail',
      type: 'payment.failed',
      data: { order_id: orderId, amount: 500 },
    });
    const lateFailRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', lateFailSig.header)
      .send(lateFailSig.raw);
    assert.equal(lateFailRes.status, 200);
    assert.equal(lateFailRes.body.payment_status, 'PAID');

    // Illegal transition rejected even for ADMIN
    const adminToken = signAccessToken({
      sub: '00000000-0000-0000-0000-000000000001',
      role: 'ADMIN',
      actor_id: '00000000-0000-0000-0000-000000000001',
    });
    const illegalAdmin = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'DELIVERED' });
    assert.equal(illegalAdmin.status, 409);
    assert.equal(illegalAdmin.body.error.code, 'INVALID_ORDER_TRANSITION');

    // Valid PLACED -> ACCEPTED -> READY writes dispatch_outbox row
    const accepted = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest1.token}`)
      .send({ status: 'ACCEPTED' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.status, 'ACCEPTED');

    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest1.token}`)
      .send({ status: 'READY' });
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, 'READY');
    assert.equal(ready.body.dispatch_status, 'QUEUED');

    const outbox = await pool.query(
      `SELECT order_id, dispatch_round, status FROM dispatch_outbox WHERE order_id = $1`,
      [orderId],
    );
    assert.equal(outbox.rowCount, 1);
    assert.equal(outbox.rows[0].status, 'PENDING');
    assert.equal(outbox.rows[0].dispatch_round, 1);

    // PICKED_UP requires assigned rider
    const pickupNoRider = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'PICKED_UP' });
    assert.equal(pickupNoRider.status, 409);
    assert.equal(pickupNoRider.body.error.code, 'RIDER_NOT_ASSIGNED');
  });

  it('cancellation cancels pending offers, frees rider capacity, and flags late payment for refund', async () => {
    const actors = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 16.5, lng: 80.6 },
        rider_capacity: 2,
      });
    const cust = actors.body.customers[0];
    const rest = actors.body.restaurants[0];
    const rider = actors.body.riders[0];

    // Order A: cancelled while PLACED, then payment.succeeded arrives -> REFUND_REQUIRED
    const orderA = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ restaurant_id: rest.id, total: 350 });
    assert.equal(orderA.status, 201);

    const cancelA = await request(app)
      .post(`/api/orders/${orderA.body.id}/status`)
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ status: 'CANCELLED' });
    assert.equal(cancelA.status, 200);
    assert.equal(cancelA.body.status, 'CANCELLED');

    const latePaySig = signedWebhook({
      id: 'evt_refund_flag',
      type: 'payment.succeeded',
      data: { order_id: orderA.body.id, amount: 350 },
    });
    const latePayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', latePaySig.header)
      .send(latePaySig.raw);
    assert.equal(latePayRes.status, 200);
    assert.equal(latePayRes.body.payment_status, 'REFUND_REQUIRED');

    const orderAAfter = await pool.query<{ status: string; payment_status: string }>(
      `SELECT status, payment_status FROM orders WHERE id = $1`,
      [orderA.body.id],
    );
    assert.equal(orderAAfter.rows[0].status, 'CANCELLED');
    assert.equal(orderAAfter.rows[0].payment_status, 'REFUND_REQUIRED');

    // Order B: seed an assigned rider + pending offer, then cancel -> offer CANCELLED & capacity freed
    const orderB = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ restaurant_id: rest.id, total: 420 });
    await pool.query(
      `UPDATE orders SET assigned_rider_id = $1 WHERE id = $2`,
      [rider.id, orderB.body.id],
    );
    await pool.query(
      `UPDATE riders SET active_orders_count = 1 WHERE id = $1`,
      [rider.id],
    );
    await pool.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, round, expires_at)
       VALUES ($1, $2, 'PENDING', 1, clock_timestamp() + interval '30 seconds')`,
      [orderB.body.id, rider.id],
    );

    const cancelB = await request(app)
      .post(`/api/orders/${orderB.body.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'CANCELLED' });
    assert.equal(cancelB.status, 200);
    assert.equal(cancelB.body.status, 'CANCELLED');

    const riderAfter = await pool.query<{ active_orders_count: number }>(
      `SELECT active_orders_count FROM riders WHERE id = $1`,
      [rider.id],
    );
    assert.equal(riderAfter.rows[0].active_orders_count, 0);

    const offerAfter = await pool.query<{ status: string }>(
      `SELECT status FROM dispatch_offers WHERE order_id = $1`,
      [orderB.body.id],
    );
    assert.equal(offerAfter.rows[0].status, 'CANCELLED');
  });
});
