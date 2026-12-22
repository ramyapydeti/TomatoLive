import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { estimateEta } from '../../src/common/utils/geo';
import {
  clearEtaThrottle,
  formatSseFrame,
  maybeComputeEtaUpdate,
} from '../../src/modules/tracking/tracking.events';

describe('Tracking & ETA utilities unit tests', () => {
  it('computes approximate straight-line ETA from coordinates and speed', () => {
    const eta = estimateEta({
      fromLat: 16.5,
      fromLng: 80.6,
      toLat: 16.509,
      toLng: 80.6,
      avgSpeedKmph: 25,
      nowMs: 1_700_000_000_000,
    });
    assert.equal(eta.method, 'haversine_straight_line');
    assert.ok(eta.distance_meters > 950 && eta.distance_meters < 1050);
    assert.ok(eta.eta_seconds > 130 && eta.eta_seconds < 160);
    assert.equal(eta.eta_minutes, 3);
    assert.equal(
      eta.estimated_arrival_at,
      new Date(1_700_000_000_000 + eta.eta_seconds * 1000).toISOString(),
    );
  });

  it('formats SSE frames with id, event, and JSON data', () => {
    const frame = formatSseFrame(
      'order_status',
      { order_id: 'abc', status: 'READY' },
      '123-1',
    );
    assert.equal(
      frame,
      'id: 123-1\nevent: order_status\ndata: {"order_id":"abc","status":"READY"}\n\n',
    );
  });

  it('throttles redundant ETA updates below movement and time thresholds', () => {
    const orderId = 'eta-throttle-unit-test';
    clearEtaThrottle(orderId);

    const first = maybeComputeEtaUpdate({
      orderId,
      riderLat: 16.5,
      riderLng: 80.6,
      deliveryLat: 16.52,
      deliveryLng: 80.62,
      nowMs: 1000,
    });
    assert.ok(first);

    // Tiny movement (1 meter) and short elapsed time (1s) -> throttled
    const tiny = maybeComputeEtaUpdate({
      orderId,
      riderLat: 16.50001,
      riderLng: 80.6,
      deliveryLat: 16.52,
      deliveryLng: 80.62,
      nowMs: 2000,
    });
    assert.equal(tiny, null);

    // Meaningful movement (~1km) -> recalculated immediately
    const moved = maybeComputeEtaUpdate({
      orderId,
      riderLat: 16.509,
      riderLng: 80.6,
      deliveryLat: 16.52,
      deliveryLng: 80.62,
      nowMs: 3000,
    });
    assert.ok(moved);
    clearEtaThrottle(orderId);
  });
});
