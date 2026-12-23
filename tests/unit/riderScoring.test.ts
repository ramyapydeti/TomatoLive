import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPATCH_WEIGHTS,
  EligibleCandidateInput,
  normalizeDispatchWeights,
  rankEligibleCandidates,
} from '../../src/modules/dispatch/riderScoring';

const NOW_MS = Date.parse('2026-12-23T12:00:00.000Z');
const FRESH_GPS = new Date(NOW_MS - 3_000);
const OLDER_GPS = new Date(NOW_MS - 45_000);

function makeCandidate(
  overrides: Partial<EligibleCandidateInput> = {},
): EligibleCandidateInput {
  return {
    rider_id: 'rider-a',
    distance_meters: 500,
    reliability_score_100: 86,
    active_orders_count: 0,
    pending_offers_count: 0,
    capacity: 2,
    last_location_at: FRESH_GPS,
    recent_assigned_count: 0,
    ...overrides,
  };
}

describe('Phase 8.3 weighted rider ranking unit tests', () => {
  it('selects the nearest rider when all other factors are equal', () => {
    const ranked = rankEligibleCandidates(
      [
        makeCandidate({ rider_id: 'far', distance_meters: 1500 }),
        makeCandidate({ rider_id: 'near', distance_meters: 300 }),
        makeCandidate({ rider_id: 'mid', distance_meters: 800 }),
      ],
      { radiusKm: 3, nowMs: NOW_MS },
    );
    assert.deepEqual(
      ranked.map((r) => r.rider_id),
      ['near', 'mid', 'far'],
    );
    assert.deepEqual(
      ranked.map((r) => r.rank),
      [1, 2, 3],
    );
  });

  it('allows a more reliable rider to outrank a slightly closer unreliable rider', () => {
    const ranked = rankEligibleCandidates(
      [
        makeCandidate({
          rider_id: 'closer-unreliable',
          distance_meters: 400,
          reliability_score_100: 45,
        }),
        makeCandidate({
          rider_id: 'slightly-farther-reliable',
          distance_meters: 550,
          reliability_score_100: 95,
        }),
      ],
      { radiusKm: 3, nowMs: NOW_MS },
    );
    assert.equal(ranked[0].rider_id, 'slightly-farther-reliable');
    assert.ok(ranked[0].overall_score > ranked[1].overall_score);
  });

  it('ranks lower workload higher (accounting for both active orders and pending offers)', () => {
    const ranked = rankEligibleCandidates(
      [
        makeCandidate({
          rider_id: 'busy-pending',
          active_orders_count: 0,
          pending_offers_count: 1,
          capacity: 2,
        }),
        makeCandidate({
          rider_id: 'idle',
          active_orders_count: 0,
          pending_offers_count: 0,
          capacity: 2,
        }),
      ],
      { radiusKm: 3, nowMs: NOW_MS },
    );
    assert.equal(ranked[0].rider_id, 'idle');
    assert.equal(ranked[0].workload_score, 1);
    assert.equal(ranked[1].workload_score, 0.5);
  });

  it('ranks fresher GPS higher than older GPS when other factors match', () => {
    const ranked = rankEligibleCandidates(
      [
        makeCandidate({ rider_id: 'older-gps', last_location_at: OLDER_GPS }),
        makeCandidate({ rider_id: 'fresh-gps', last_location_at: FRESH_GPS }),
      ],
      { radiusKm: 3, nowMs: NOW_MS, offlineAfterSeconds: 60 },
    );
    assert.equal(ranked[0].rider_id, 'fresh-gps');
    assert.ok(ranked[0].gps_freshness_score > ranked[1].gps_freshness_score);
  });

  it('applies fairness so repeated assignments favor comparable idle riders and new riders stay competitive', () => {
    const ranked = rankEligibleCandidates(
      [
        makeCandidate({
          rider_id: 'overused',
          reliability_score_100: 86,
          recent_assigned_count: 5,
        }),
        makeCandidate({
          rider_id: 'new-rider',
          reliability_score_100: 86,
          recent_assigned_count: 0,
        }),
      ],
      { radiusKm: 3, nowMs: NOW_MS },
    );
    assert.equal(ranked[0].rider_id, 'new-rider');
    assert.equal(ranked[0].fairness_score, 1);
    assert.ok(ranked[1].fairness_score < 0.2);
  });

  it('produces deterministic tie-breaking and keeps all component and overall scores within [0, 1]', () => {
    const input = [
      makeCandidate({ rider_id: 'rider-b', distance_meters: 500 }),
      makeCandidate({ rider_id: 'rider-a', distance_meters: 500 }),
    ];
    const run1 = rankEligibleCandidates(input, { radiusKm: 3, nowMs: NOW_MS });
    const run2 = rankEligibleCandidates(input, { radiusKm: 3, nowMs: NOW_MS });
    assert.deepEqual(run1, run2);
    assert.deepEqual(
      run1.map((r) => r.rider_id),
      ['rider-a', 'rider-b'],
    );
    for (const r of run1) {
      assert.equal(r.radius_km, 3);
      for (const s of [
        r.distance_score,
        r.reliability_score,
        r.workload_score,
        r.gps_freshness_score,
        r.fairness_score,
        r.overall_score,
      ]) {
        assert.ok(s >= 0 && s <= 1, `Score out of bounds: ${s}`);
      }
    }
  });

  it('normalizes valid weights and safely falls back to defaults for invalid weights', () => {
    const scaled = normalizeDispatchWeights({
      distance: 70,
      reliability: 60,
      workload: 40,
      gps_freshness: 20,
      fairness: 10,
    });
    const sum = Object.values(scaled).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
    assert.ok(Math.abs(scaled.distance - 0.35) < 1e-9);

    assert.deepEqual(
      normalizeDispatchWeights({
        distance: 0,
        reliability: 0,
        workload: 0,
        gps_freshness: 0,
        fairness: 0,
      }),
      DEFAULT_DISPATCH_WEIGHTS,
    );
    assert.deepEqual(
      normalizeDispatchWeights({ distance: -1 }),
      DEFAULT_DISPATCH_WEIGHTS,
    );
    assert.deepEqual(
      normalizeDispatchWeights({ reliability: Number.NaN }),
      DEFAULT_DISPATCH_WEIGHTS,
    );
  });
});
