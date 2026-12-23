import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateOrderEta,
  OrderEtaInput,
} from '../../src/modules/tracking/etaPolicy';
import {
  clearEtaThrottle,
  maybeComputeEtaUpdate,
} from '../../src/modules/tracking/tracking.events';

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const FRESH_AT = new Date(NOW_MS - 5_000);
const STALE_AT = new Date(NOW_MS - 300_000);

function makeInput(overrides: Partial<OrderEtaInput> = {}): OrderEtaInput {
  return {
    order_id: 'eta-policy-order-1',
    status: 'READY',
    assigned_rider_id: 'rider-1',
    rider_lat: 16.5,
    rider_lng: 80.6,
    rider_last_location_at: FRESH_AT,
    restaurant_lat: 16.52,
    restaurant_lng: 80.62,
    delivery_lat: 16.54,
    delivery_lng: 80.64,
    ...overrides,
  };
}

describe('Phase 8.6 unified ETA policy unit tests', () => {
  it('uses two-leg straight-line ETA for READY + assigned rider with fresh GPS', () => {
    const res = evaluateOrderEta(makeInput({ status: 'READY' }), { nowMs: NOW_MS });
    assert.equal(res.available, true);
    assert.equal(res.eta.method, 'haversine_straight_line_two_leg');
    assert.equal(res.location_age_seconds, 5);
    assert.ok(res.eta.distance_meters > 0);
  });

  it('uses single-leg straight-line ETA for PICKED_UP orders', () => {
    const readyRes = evaluateOrderEta(
      makeInput({ status: 'READY', restaurant_lat: 16.55, restaurant_lng: 80.55 }),
      { nowMs: NOW_MS },
    );
    const pickedRes = evaluateOrderEta(
      makeInput({ status: 'PICKED_UP', restaurant_lat: 16.55, restaurant_lng: 80.55 }),
      { nowMs: NOW_MS },
    );
    assert.equal(readyRes.available, true);
    assert.equal(pickedRes.available, true);
    assert.equal(pickedRes.eta.method, 'haversine_straight_line');
    assert.ok(readyRes.eta.distance_meters > pickedRes.eta.distance_meters);
  });

  it('rejects stale GPS, missing GPS, invalid coords, unassigned, not-ready, and terminal states', () => {
    const stale = evaluateOrderEta(makeInput({ rider_last_location_at: STALE_AT }), {
      nowMs: NOW_MS,
      staleGpsWarningSeconds: 180,
    });
    assert.equal(stale.available, false);
    assert.equal(stale.reason, 'LOCATION_STALE');
    assert.equal(stale.location_age_seconds, 300);

    const missingLoc = evaluateOrderEta(
      makeInput({ rider_lat: null, rider_lng: null, rider_last_location_at: null }),
      { nowMs: NOW_MS },
    );
    assert.equal(missingLoc.available, false);
    assert.equal(missingLoc.reason, 'LOCATION_UNAVAILABLE');

    const invalidRider = evaluateOrderEta(makeInput({ rider_lat: 999, rider_lng: 80.6 }), {
      nowMs: NOW_MS,
    });
    assert.equal(invalidRider.available, false);
    assert.equal(invalidRider.reason, 'INVALID_COORDINATES');

    const invalidDest = evaluateOrderEta(makeInput({ delivery_lat: Number.NaN }), {
      nowMs: NOW_MS,
    });
    assert.equal(invalidDest.available, false);
    assert.equal(invalidDest.reason, 'INVALID_COORDINATES');

    const missingRest = evaluateOrderEta(
      makeInput({ status: 'READY', restaurant_lat: null, restaurant_lng: null }),
      { nowMs: NOW_MS },
    );
    assert.equal(missingRest.available, false);
    assert.equal(missingRest.reason, 'COORDINATES_UNAVAILABLE');

    assert.deepEqual(
      evaluateOrderEta(makeInput({ assigned_rider_id: null }), { nowMs: NOW_MS }),
      { available: false, reason: 'NO_RIDER_ASSIGNED', location_age_seconds: null },
    );
    assert.deepEqual(
      evaluateOrderEta(makeInput({ status: 'ACCEPTED' }), { nowMs: NOW_MS }),
      { available: false, reason: 'ORDER_NOT_READY', location_age_seconds: null },
    );
    assert.deepEqual(
      evaluateOrderEta(makeInput({ status: 'DELIVERED' }), { nowMs: NOW_MS }),
      { available: false, reason: 'ORDER_DELIVERED', location_age_seconds: null },
    );
  });

  it('rejects future-dated, invalid, and missing GPS timestamps while preserving fresh and stale behavior', () => {
    // Future by +1 second
    assert.deepEqual(
      evaluateOrderEta(makeInput({ rider_last_location_at: new Date(NOW_MS + 1_000) }), {
        nowMs: NOW_MS,
      }),
      { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null },
    );

    // Future by +60 seconds (matches locations.service.ts ingestion tolerance boundary)
    assert.deepEqual(
      evaluateOrderEta(makeInput({ rider_last_location_at: new Date(NOW_MS + 60_000) }), {
        nowMs: NOW_MS,
      }),
      { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null },
    );

    // Invalid timestamp string
    assert.deepEqual(
      evaluateOrderEta(makeInput({ rider_last_location_at: 'not-a-valid-timestamp' }), {
        nowMs: NOW_MS,
      }),
      { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null },
    );

    // Missing timestamp
    assert.deepEqual(
      evaluateOrderEta(makeInput({ rider_last_location_at: null }), {
        nowMs: NOW_MS,
      }),
      { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null },
    );

    // Normal fresh GPS still produces available ETA
    const fresh = evaluateOrderEta(makeInput({ rider_last_location_at: FRESH_AT }), {
      nowMs: NOW_MS,
      staleGpsWarningSeconds: 180,
    });
    assert.equal(fresh.available, true);
    assert.equal(fresh.location_age_seconds, 5);

    // Normal stale GPS still produces LOCATION_STALE
    const stale = evaluateOrderEta(makeInput({ rider_last_location_at: STALE_AT }), {
      nowMs: NOW_MS,
      staleGpsWarningSeconds: 180,
    });
    assert.equal(stale.available, false);
    assert.equal(stale.reason, 'LOCATION_STALE');
    assert.equal(stale.location_age_seconds, 300);
  });

  it('restores ETA immediately when fresh GPS arrives after stale GPS and invalidates throttle on status transition', () => {
    const orderId = 'eta-stale-recover-unit';
    clearEtaThrottle(orderId);

    const readyFresh = maybeComputeEtaUpdate({
      orderId,
      status: 'READY',
      assignedRiderId: 'rider-1',
      riderLat: 16.5,
      riderLng: 80.6,
      riderLastLocationAt: FRESH_AT,
      restaurantLat: 16.52,
      restaurantLng: 80.62,
      deliveryLat: 16.54,
      deliveryLng: 80.64,
      nowMs: NOW_MS,
    });
    assert.ok(readyFresh);
    assert.equal(readyFresh.method, 'haversine_straight_line_two_leg');

    // Transition READY -> PICKED_UP at same coordinate MUST bypass throttle because method changed
    const pickedFresh = maybeComputeEtaUpdate({
      orderId,
      status: 'PICKED_UP',
      assignedRiderId: 'rider-1',
      riderLat: 16.5,
      riderLng: 80.6,
      riderLastLocationAt: FRESH_AT,
      restaurantLat: 16.52,
      restaurantLng: 80.62,
      deliveryLat: 16.54,
      deliveryLng: 80.64,
      nowMs: NOW_MS + 1000,
    });
    assert.ok(pickedFresh);
    assert.equal(pickedFresh.method, 'haversine_straight_line');

    // Stale GPS MUST return null and clear throttle cache
    const stalePush = maybeComputeEtaUpdate({
      orderId,
      status: 'PICKED_UP',
      assignedRiderId: 'rider-1',
      riderLat: 16.5,
      riderLng: 80.6,
      riderLastLocationAt: STALE_AT,
      restaurantLat: 16.52,
      restaurantLng: 80.62,
      deliveryLat: 16.54,
      deliveryLng: 80.64,
      nowMs: NOW_MS + 2000,
    });
    assert.equal(stalePush, null);

    // Fresh GPS at the exact same coord restores ETA immediately
    const recovered = maybeComputeEtaUpdate({
      orderId,
      status: 'PICKED_UP',
      assignedRiderId: 'rider-1',
      riderLat: 16.5,
      riderLng: 80.6,
      riderLastLocationAt: new Date(NOW_MS + 2500),
      restaurantLat: 16.52,
      restaurantLng: 80.62,
      deliveryLat: 16.54,
      deliveryLng: 80.64,
      nowMs: NOW_MS + 3000,
    });
    assert.ok(recovered);
    assert.equal(recovered.method, 'haversine_straight_line');
    clearEtaThrottle(orderId);
  });
});
