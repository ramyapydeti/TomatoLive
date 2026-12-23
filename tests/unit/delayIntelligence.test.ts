import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimateEta, estimateTwoLegEta } from '../../src/common/utils/geo';
import { loadEnv } from '../../src/config/env';
import {
  classifyOrderDelay,
  DelayClassificationInput,
} from '../../src/modules/intelligence/delayIntelligence';

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const minsAgo = (m: number) => new Date(NOW_MS - m * 60_000);
const secsAgo = (s: number) => new Date(NOW_MS - s * 1000);

function makeInput(
  overrides: Partial<DelayClassificationInput> = {},
): DelayClassificationInput {
  return {
    order_id: '11111111-1111-4111-8111-111111111111',
    status: 'PLACED',
    payment_status: 'PAID',
    payment_record_status: 'PAID',
    dispatch_status: 'NOT_STARTED',
    dispatch_round: 0,
    exhausted_retry_count: 0,
    next_retry_at: null,
    assigned_rider_id: null,
    rider_last_location_at: null,
    latest_decision_reason: null,
    placed_at: minsAgo(2),
    accepted_at: null,
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    ...overrides,
  };
}

describe('Phase 8.5 delay intelligence unit tests', () => {
  it('never classifies DELIVERED or CANCELLED orders as delayed', () => {
    for (const status of ['DELIVERED', 'CANCELLED']) {
      const res = classifyOrderDelay(
        makeInput({ status, placed_at: minsAgo(180), accepted_at: minsAgo(170) }),
        { nowMs: NOW_MS },
      );
      assert.equal(res.appears_delayed, false);
      assert.equal(res.reason, 'NONE');
      assert.equal(res.confidence, 'HIGH');
      assert.equal(res.promised_delivery_time_available, false);
    }
  });

  it('distinguishes unpaid PLACED payment delay from paid PLACED orders', () => {
    const unpaid = classifyOrderDelay(
      makeInput({
        status: 'PLACED',
        payment_status: 'PENDING',
        payment_record_status: 'PENDING',
        placed_at: minsAgo(15),
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(unpaid.reason, 'PAYMENT_CONFIRMATION_DELAY');
    assert.equal(unpaid.confidence, 'HIGH');
    assert.equal(unpaid.stage_elapsed_minutes, 15);

    // If payments table already shows PAID, do NOT falsely report payment delay
    const paid = classifyOrderDelay(
      makeInput({
        status: 'PLACED',
        payment_status: 'PAID',
        payment_record_status: 'PAID',
        placed_at: minsAgo(15),
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(paid.reason, 'NONE');
    assert.equal(paid.appears_delayed, false);
  });

  it('classifies restaurant preparation delay from accepted_at', () => {
    const res = classifyOrderDelay(
      makeInput({
        status: 'ACCEPTED',
        placed_at: minsAgo(35),
        accepted_at: minsAgo(30),
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(res.reason, 'RESTAURANT_PREPARATION_DELAY');
    assert.equal(res.confidence, 'HIGH');
    assert.equal(res.stage_elapsed_minutes, 30);
  });

  it('distinguishes DISPATCH_RETRY_DELAY, NO_RIDER_AVAILABLE, and RIDER_ASSIGNMENT_DELAY safely', () => {
    // DISPATCH_RETRY_DELAY requires EXHAUSTED + retry_count > 0 + next_retry_at
    const retrying = classifyOrderDelay(
      makeInput({
        status: 'READY',
        dispatch_status: 'EXHAUSTED',
        exhausted_retry_count: 2,
        next_retry_at: new Date(NOW_MS + 60_000),
        ready_at: minsAgo(8),
        latest_decision_reason: 'ALL_CANDIDATES_EXCLUDED',
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(retrying.reason, 'DISPATCH_RETRY_DELAY');
    assert.equal(retrying.confidence, 'HIGH');
    // Customer-safe evidence/explanation must NOT expose internal retry counts or timestamps
    const joined = `${retrying.customer_explanation} ${retrying.customer_evidence.join(' ')}`;
    assert.ok(!joined.includes('exhausted_retry_count'));
    assert.ok(!joined.includes('next_retry_at'));
    assert.ok(!joined.includes('ALL_CANDIDATES_EXCLUDED'));

    // NO_RIDER_AVAILABLE with decision evidence -> HIGH confidence
    const noRiderHigh = classifyOrderDelay(
      makeInput({
        status: 'READY',
        dispatch_status: 'EXHAUSTED',
        exhausted_retry_count: 0,
        next_retry_at: null,
        ready_at: minsAgo(3),
        latest_decision_reason: 'NO_RIDERS_IN_RADIUS',
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(noRiderHigh.reason, 'NO_RIDER_AVAILABLE');
    assert.equal(noRiderHigh.confidence, 'HIGH');

    // NO_RIDER_AVAILABLE without decision row -> MEDIUM confidence
    const noRiderMed = classifyOrderDelay(
      makeInput({
        status: 'READY',
        dispatch_status: 'EXHAUSTED',
        exhausted_retry_count: 5,
        next_retry_at: null,
        ready_at: minsAgo(10),
        latest_decision_reason: null,
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(noRiderMed.reason, 'NO_RIDER_AVAILABLE');
    assert.equal(noRiderMed.confidence, 'MEDIUM');

    // Retry counter alone WITHOUT EXHAUSTED must NOT be classified as DISPATCH_RETRY_DELAY
    const notExhausted = classifyOrderDelay(
      makeInput({
        status: 'READY',
        dispatch_status: 'OFFERED',
        exhausted_retry_count: 2,
        next_retry_at: null,
        ready_at: minsAgo(8),
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(notExhausted.reason, 'RIDER_ASSIGNMENT_DELAY');
    assert.equal(notExhausted.confidence, 'MEDIUM');
  });

  it('classifies pickup and travel delays without letting stale GPS mask them', () => {
    const pickup = classifyOrderDelay(
      makeInput({
        status: 'READY',
        assigned_rider_id: 'rider-1',
        ready_at: minsAgo(20),
        assigned_at: minsAgo(15),
        rider_last_location_at: secsAgo(300), // stale > 180s
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(pickup.reason, 'RIDER_PICKUP_DELAY');
    assert.equal(pickup.confidence, 'HIGH');
    assert.equal(pickup.location_stale, true);
    assert.equal(pickup.location_age_seconds, 300);
    assert.ok(pickup.customer_explanation.includes('300 seconds'));

    const travel = classifyOrderDelay(
      makeInput({
        status: 'PICKED_UP',
        assigned_rider_id: 'rider-1',
        placed_at: minsAgo(50),
        picked_up_at: minsAgo(35),
        rider_last_location_at: null,
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(travel.reason, 'RIDER_TRAVEL_DELAY');
    assert.equal(travel.confidence, 'MEDIUM');
    assert.equal(travel.location_stale, true);
    assert.equal(travel.location_age_seconds, null);
    assert.notEqual(travel.reason, 'TRAFFIC_DELAY');
  });

  it('handles missing and future-skewed timestamps safely and falls back to UNKNOWN only when old', () => {
    // Future-skewed timestamps must NEVER yield negative durations or false delays
    const skewed = classifyOrderDelay(
      makeInput({
        status: 'ACCEPTED',
        placed_at: new Date(NOW_MS + 600_000),
        accepted_at: new Date(NOW_MS + 300_000),
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(skewed.appears_delayed, false);
    assert.equal(skewed.reason, 'NONE');
    assert.equal(skewed.elapsed_minutes, null);
    assert.equal(skewed.stage_elapsed_minutes, null);

    // Missing stage timestamp on very old order -> UNKNOWN (LOW confidence)
    const missingStage = classifyOrderDelay(
      makeInput({
        status: 'ACCEPTED',
        placed_at: minsAgo(120),
        accepted_at: null,
      }),
      { nowMs: NOW_MS },
    );
    assert.equal(missingStage.appears_delayed, true);
    assert.equal(missingStage.reason, 'UNKNOWN');
    assert.equal(missingStage.confidence, 'LOW');
  });

  it('computes two-leg pre-pickup ETA larger than direct leg and keeps single-leg method intact', () => {
    const direct = estimateEta({
      fromLat: 16.5,
      fromLng: 80.6,
      toLat: 16.5,
      toLng: 80.65,
      avgSpeedKmph: 25,
      nowMs: NOW_MS,
    });
    const twoLeg = estimateTwoLegEta({
      riderLat: 16.5,
      riderLng: 80.6,
      restaurantLat: 16.52,
      restaurantLng: 80.625,
      deliveryLat: 16.5,
      deliveryLng: 80.65,
      avgSpeedKmph: 25,
      nowMs: NOW_MS,
    });
    assert.equal(direct.method, 'haversine_straight_line');
    assert.equal(twoLeg.method, 'haversine_straight_line_two_leg');
    assert.ok(twoLeg.distance_meters > direct.distance_meters);
    assert.ok(twoLeg.eta_seconds > direct.eta_seconds);
  });

  it('validates new Phase 8.5 environment thresholds', () => {
    const cfg = loadEnv({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
    });
    assert.equal(cfg.SUPPORT_PAYMENT_DELAY_MINUTES, 10);
    assert.equal(cfg.SUPPORT_PICKUP_DELAY_MINUTES, 10);
    assert.equal(cfg.SUPPORT_STALE_GPS_WARNING_SECONDS, 180);

    assert.throws(() =>
      loadEnv({
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        SUPPORT_PICKUP_DELAY_MINUTES: '0',
      }),
    );
  });
});
