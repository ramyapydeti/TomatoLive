import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRiderReliabilityScore,
  RiderReliabilityInput,
} from '../../src/modules/dispatch/riderReliability';

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const FRESH_GPS = new Date(NOW_MS - 3_000); // 3s old -> 1.0
const STALE_GPS = new Date(NOW_MS - 90_000); // 90s old -> 0.0

function makeInput(overrides: Partial<RiderReliabilityInput> = {}): RiderReliabilityInput {
  return {
    rider_id: 'rider-1',
    accepted_offers: 0,
    rejected_offers: 0,
    expired_offers: 0,
    delivered_orders: 0,
    stale_unfinished_orders: 0,
    excluded_cancelled_orders: 0,
    active_orders_count: 0,
    capacity: 2,
    last_location_at: FRESH_GPS,
    ...overrides,
  };
}

describe('Phase 8.2 rider reliability scoring unit tests', () => {
  it('gives a new rider with no history a neutral baseline with LOW confidence', () => {
    const score = computeRiderReliabilityScore(makeInput(), { nowMs: NOW_MS });
    // 0.45*80 + 0.25*80 + 0.15*100 + 0.15*100 = 36 + 20 + 15 + 15 = 86
    assert.equal(score.reliability_score, 86);
    assert.equal(score.sample_size, 0);
    assert.equal(score.confidence, 0);
    assert.equal(score.confidence_level, 'LOW');
    assert.equal(score.breakdown.acceptance.raw_rate, null);
    assert.equal(score.breakdown.acceptance.smoothed_rate, 0.8);
    assert.equal(score.breakdown.completion.raw_rate, null);
    assert.equal(score.breakdown.completion.smoothed_rate, 0.8);
  });

  it('rewards consistently accepted offers and successful deliveries', () => {
    const strong = computeRiderReliabilityScore(
      makeInput({
        accepted_offers: 50,
        delivered_orders: 50,
      }),
      { nowMs: NOW_MS },
    );
    const baseline = computeRiderReliabilityScore(makeInput(), { nowMs: NOW_MS });
    assert.ok(strong.reliability_score > baseline.reliability_score);
    assert.equal(strong.confidence_level, 'HIGH');
    assert.equal(strong.sample_size, 100);
  });

  it('treats rejected and expired offers identically and penalizes frequent non-acceptance', () => {
    const rejectedRider = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 5, rejected_offers: 15, expired_offers: 0 }),
      { nowMs: NOW_MS },
    );
    const expiredRider = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 5, rejected_offers: 0, expired_offers: 15 }),
      { nowMs: NOW_MS },
    );
    const goodRider = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 20, rejected_offers: 0, expired_offers: 0 }),
      { nowMs: NOW_MS },
    );
    assert.equal(rejectedRider.reliability_score, expiredRider.reliability_score);
    assert.ok(rejectedRider.reliability_score < goodRider.reliability_score);
  });

  it('reduces score for poor/missing GPS freshness and high current workload', () => {
    const fresh = computeRiderReliabilityScore(
      makeInput({ last_location_at: FRESH_GPS, active_orders_count: 0, capacity: 2 }),
      { nowMs: NOW_MS },
    );
    const stale = computeRiderReliabilityScore(
      makeInput({ last_location_at: STALE_GPS, active_orders_count: 0, capacity: 2 }),
      { nowMs: NOW_MS },
    );
    const missingGps = computeRiderReliabilityScore(
      makeInput({ last_location_at: null, active_orders_count: 0, capacity: 2 }),
      { nowMs: NOW_MS },
    );
    const busy = computeRiderReliabilityScore(
      makeInput({ last_location_at: FRESH_GPS, active_orders_count: 2, capacity: 2 }),
      { nowMs: NOW_MS },
    );

    assert.ok(stale.reliability_score < fresh.reliability_score);
    assert.equal(stale.breakdown.gps_freshness.score, 0);
    assert.equal(missingGps.breakdown.gps_freshness.score, 0);
    assert.ok(missingGps.reliability_score > 0, 'Missing history/GPS must never yield 0');
    assert.ok(busy.reliability_score < fresh.reliability_score);
    assert.equal(busy.breakdown.workload.score, 0);
  });

  it('smooths very small sample sizes gently compared to large sample sizes', () => {
    const oneReject = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 0, rejected_offers: 1 }),
      { nowMs: NOW_MS },
    );
    const fiftyRejects = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 0, rejected_offers: 50 }),
      { nowMs: NOW_MS },
    );
    assert.equal(oneReject.confidence_level, 'LOW');
    assert.equal(fiftyRejects.confidence_level, 'HIGH');
    assert.ok(
      oneReject.breakdown.acceptance.smoothed_rate > 0.7,
      `1 reject should remain smoothed above 0.70, got ${oneReject.breakdown.acceptance.smoothed_rate}`,
    );
    assert.ok(fiftyRejects.breakdown.acceptance.smoothed_rate < 0.2);
  });

  it('never penalizes riders for cancelled orders', () => {
    const noCancels = computeRiderReliabilityScore(
      makeInput({ delivered_orders: 10, excluded_cancelled_orders: 0 }),
      { nowMs: NOW_MS },
    );
    const manyCancels = computeRiderReliabilityScore(
      makeInput({ delivered_orders: 10, excluded_cancelled_orders: 100 }),
      { nowMs: NOW_MS },
    );
    assert.equal(noCancels.reliability_score, manyCancels.reliability_score);
    assert.equal(
      noCancels.breakdown.completion.smoothed_rate,
      manyCancels.breakdown.completion.smoothed_rate,
    );
    assert.equal(manyCancels.breakdown.completion.excluded_cancelled, 100);
  });

  it('clamps score strictly within [0, 100] and produces deterministic outputs', () => {
    const extremeLow = computeRiderReliabilityScore(
      makeInput({
        accepted_offers: 0,
        rejected_offers: 10000,
        stale_unfinished_orders: 10000,
        active_orders_count: 99,
        capacity: 1,
        last_location_at: null,
      }),
      { nowMs: NOW_MS },
    );
    const extremeHigh = computeRiderReliabilityScore(
      makeInput({
        accepted_offers: 10000,
        delivered_orders: 10000,
        active_orders_count: 0,
        capacity: 10,
        last_location_at: FRESH_GPS,
      }),
      { nowMs: NOW_MS },
    );
    assert.ok(extremeLow.reliability_score >= 0 && extremeLow.reliability_score <= 100);
    assert.ok(extremeHigh.reliability_score >= 0 && extremeHigh.reliability_score <= 100);

    const runA = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 7, rejected_offers: 2, expired_offers: 1, delivered_orders: 6 }),
      { nowMs: NOW_MS },
    );
    const runB = computeRiderReliabilityScore(
      makeInput({ accepted_offers: 7, rejected_offers: 2, expired_offers: 1, delivered_orders: 6 }),
      { nowMs: NOW_MS },
    );
    assert.deepEqual(runA, runB);
  });
});
