import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../../src/config/env';
import {
  DEFAULT_DISPATCH_WEIGHTS,
  getDispatchAlgorithmVersion,
} from '../../src/modules/dispatch/riderScoring';
import {
  buildDispatchDecision,
  EligibleDecisionCandidate,
  ExcludedDecisionCandidate,
  RevalidationFailureReason,
} from '../../src/modules/dispatch/dispatchDecisions';

function makeEligible(idx: number, overrides: Partial<EligibleDecisionCandidate> = {}): EligibleDecisionCandidate {
  return {
    rider_id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
    distance_meters: 200 + idx * 50,
    rank: idx,
    distance_score: 0.9 - idx * 0.01,
    reliability_score: 0.88,
    workload_score: 1,
    gps_freshness_score: 1,
    fairness_score: 1,
    overall_score: 0.92 - idx * 0.01,
    ...overrides,
  };
}

function makeExcluded(idx: number): ExcludedDecisionCandidate {
  return {
    rider_id: `00000000-0000-4000-9000-${String(idx).padStart(12, '0')}`,
    distance_meters: 100 + idx * 30,
    reason: 'EXCLUDED_CAPACITY_FULL',
  };
}

describe('Phase 8.4 dispatch decisions unit tests', () => {
  it('exposes stable algorithm version identifiers', () => {
    assert.equal(getDispatchAlgorithmVersion('weighted'), 'weighted-v1');
    assert.equal(getDispatchAlgorithmVersion('distance'), 'distance-v1');
  });

  it('serializes weighted decisions with normalized weights and no PII fields', () => {
    const eligible = [makeEligible(1), makeEligible(2)];
    const excluded = [makeExcluded(1)];
    const record = buildDispatchDecision({
      order_id: '11111111-1111-4111-8111-111111111111',
      dispatch_round: 0,
      selected_rider_id: eligible[0].rider_id,
      offer_id: '22222222-2222-4222-8222-222222222222',
      algorithm: 'weighted',
      algorithm_version: 'weighted-v1',
      search_radius_km: 3,
      weights: DEFAULT_DISPATCH_WEIGHTS,
      scoring_skipped: false,
      total_evaluated: 3,
      eligible,
      excluded,
      revalidation_failures: new Map(),
      decision_reason: 'SELECTED_WEIGHTED_TOP_RANK',
    });

    assert.equal(record.algorithm, 'weighted');
    assert.equal(record.algorithm_version, 'weighted-v1');
    assert.deepEqual(record.weights, DEFAULT_DISPATCH_WEIGHTS);
    assert.equal(record.candidates_truncated, false);
    assert.equal(record.candidate_count, 3);
    assert.equal(record.eligible_count, 2);
    assert.equal(record.excluded_count, 1);
    assert.equal(record.candidates[0].outcome, 'SELECTED');
    assert.equal(record.candidates[0].reason, 'RANKED_FIRST');
    assert.equal(record.candidates[1].outcome, 'NOT_SELECTED');
    assert.equal(record.candidates[1].reason, 'RANKED_LOWER');
    assert.equal(record.candidates[2].outcome, 'EXCLUDED');
    assert.equal(record.candidates[2].overall_score, null);

    // Ensure no PII keys exist anywhere in candidate entries
    const allowedKeys = new Set([
      'rider_id',
      'outcome',
      'reason',
      'rank',
      'distance_meters',
      'distance_score',
      'reliability_score',
      'workload_score',
      'gps_freshness_score',
      'fairness_score',
      'overall_score',
    ]);
    for (const c of record.candidates) {
      for (const key of Object.keys(c)) {
        assert.ok(allowedKeys.has(key), `Unexpected field in candidate audit entry: ${key}`);
      }
    }
  });

  it('stores null weights and null scores for distance mode and single-candidate skipped scoring', () => {
    const eligible = [makeEligible(1)];
    const distRecord = buildDispatchDecision({
      order_id: '11111111-1111-4111-8111-111111111111',
      dispatch_round: 0,
      selected_rider_id: eligible[0].rider_id,
      offer_id: '22222222-2222-4222-8222-222222222222',
      algorithm: 'distance',
      algorithm_version: 'distance-v1',
      search_radius_km: 3,
      weights: null,
      scoring_skipped: true,
      total_evaluated: 1,
      eligible,
      excluded: [],
      revalidation_failures: new Map(),
      decision_reason: 'SELECTED_NEAREST_ELIGIBLE',
    });

    assert.equal(distRecord.weights, null);
    assert.equal(distRecord.candidates[0].distance_score, null);
    assert.equal(distRecord.candidates[0].reliability_score, null);
    assert.equal(distRecord.candidates[0].overall_score, null);
    assert.equal(distRecord.candidates[0].reason, 'SELECTED_NEAREST_ELIGIBLE');

    const singleWeighted = buildDispatchDecision({
      order_id: '11111111-1111-4111-8111-111111111111',
      dispatch_round: 0,
      selected_rider_id: eligible[0].rider_id,
      offer_id: '22222222-2222-4222-8222-222222222222',
      algorithm: 'weighted',
      algorithm_version: 'weighted-v1',
      search_radius_km: 3,
      weights: DEFAULT_DISPATCH_WEIGHTS,
      scoring_skipped: true,
      total_evaluated: 1,
      eligible,
      excluded: [],
      revalidation_failures: new Map(),
      decision_reason: 'SELECTED_SINGLE_ELIGIBLE_CANDIDATE',
    });

    assert.equal(singleWeighted.weights, null);
    assert.equal(singleWeighted.scoring_skipped, true);
    assert.equal(singleWeighted.candidates[0].overall_score, null);
    assert.equal(singleWeighted.candidates[0].reason, 'SELECTED_SINGLE_ELIGIBLE');
  });

  it('truncates to top 20 prioritizing SELECTED, REVALIDATION_FAILED, NOT_SELECTED, then EXCLUDED', () => {
    const eligible = Array.from({ length: 18 }, (_, i) => makeEligible(i + 1));
    const excluded = Array.from({ length: 10 }, (_, i) => makeExcluded(i + 1));
    const reval = new Map<string, RevalidationFailureReason>([
      [eligible[0].rider_id, 'REVALIDATION_OFFLINE'],
      [eligible[1].rider_id, 'REVALIDATION_CAPACITY_FULL'],
    ]);
    const winner = eligible[12]; // Rank 13 wins after earlier candidates or order

    const record = buildDispatchDecision({
      order_id: '11111111-1111-4111-8111-111111111111',
      dispatch_round: 1,
      selected_rider_id: winner.rider_id,
      offer_id: '22222222-2222-4222-8222-222222222222',
      algorithm: 'weighted',
      algorithm_version: 'weighted-v1',
      search_radius_km: 6,
      weights: DEFAULT_DISPATCH_WEIGHTS,
      scoring_skipped: false,
      total_evaluated: 28,
      eligible,
      excluded,
      revalidation_failures: reval,
      decision_reason: 'SELECTED_AFTER_REVALIDATION_SKIP',
      max_candidates: 20,
    });

    assert.equal(record.candidates.length, 20);
    assert.equal(record.candidates_truncated, true);
    assert.equal(record.candidate_count, 28);
    assert.equal(record.eligible_count, 18);
    assert.equal(record.excluded_count, 10);

    // 1. Winner first with original rank preserved
    assert.equal(record.candidates[0].rider_id, winner.rider_id);
    assert.equal(record.candidates[0].outcome, 'SELECTED');
    assert.equal(record.candidates[0].rank, 13);

    // 2. Revalidation failures next
    assert.equal(record.candidates[1].rider_id, eligible[0].rider_id);
    assert.equal(record.candidates[1].outcome, 'REVALIDATION_FAILED');
    assert.equal(record.candidates[1].reason, 'REVALIDATION_OFFLINE');
    assert.equal(record.candidates[2].rider_id, eligible[1].rider_id);
    assert.equal(record.candidates[2].outcome, 'REVALIDATION_FAILED');
    assert.equal(record.candidates[2].reason, 'REVALIDATION_CAPACITY_FULL');

    // 3. Remaining 15 NOT_SELECTED eligible + 2 EXCLUDED fill up to 20
    assert.equal(
      record.candidates.filter((c) => c.outcome === 'NOT_SELECTED').length,
      15,
    );
    assert.equal(
      record.candidates.filter((c) => c.outcome === 'EXCLUDED').length,
      2,
    );
  });

  it('validates Phase 8.4 environment bounds cleanly', () => {
    const defaults = loadEnv({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
      REDIS_URL: 'redis://localhost:6379',
    });
    assert.equal(defaults.DISPATCH_DECISIONS_ENABLED, true);
    assert.equal(defaults.DISPATCH_DECISION_MAX_CANDIDATES, 20);
    assert.equal(defaults.DISPATCH_DECISION_RETENTION_DAYS, 30);

    assert.throws(() =>
      loadEnv({
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        DISPATCH_DECISION_MAX_CANDIDATES: '0',
      }),
    );
    assert.throws(() =>
      loadEnv({
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        DISPATCH_DECISION_RETENTION_DAYS: '0',
      }),
    );
  });
});
