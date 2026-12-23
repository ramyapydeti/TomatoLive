import { PoolClient } from 'pg';
import { pool } from '../../config/db';
import { env } from '../../config/env';
import { DispatchAlgorithm, DispatchWeights } from './riderScoring';

export type ExclusionReason =
  | 'EXCLUDED_ALREADY_OFFERED'
  | 'EXCLUDED_OFFLINE'
  | 'EXCLUDED_NO_LOCATION'
  | 'EXCLUDED_STALE_GPS'
  | 'EXCLUDED_CAPACITY_FULL';

export type RevalidationFailureReason =
  | 'REVALIDATION_RIDER_NOT_FOUND'
  | 'REVALIDATION_ALREADY_OFFERED'
  | 'REVALIDATION_OFFLINE'
  | 'REVALIDATION_STALE_GPS'
  | 'REVALIDATION_CAPACITY_FULL';

export type DecisionCandidateOutcome =
  | 'SELECTED'
  | 'NOT_SELECTED'
  | 'REVALIDATION_FAILED'
  | 'EXCLUDED';

export type DecisionReason =
  | 'SELECTED_WEIGHTED_TOP_RANK'
  | 'SELECTED_SINGLE_ELIGIBLE_CANDIDATE'
  | 'SELECTED_NEAREST_ELIGIBLE'
  | 'SELECTED_AFTER_REVALIDATION_SKIP'
  | 'RESTAURANT_NOT_FOUND'
  | 'NO_RIDERS_IN_RADIUS'
  | 'ALL_CANDIDATES_EXCLUDED'
  | 'ALL_CANDIDATES_FAILED_REVALIDATION';

export interface EligibleDecisionCandidate {
  rider_id: string;
  distance_meters: number;
  rank: number;
  distance_score: number | null;
  reliability_score: number | null;
  workload_score: number | null;
  gps_freshness_score: number | null;
  fairness_score: number | null;
  overall_score: number | null;
}

export interface ExcludedDecisionCandidate {
  rider_id: string;
  distance_meters: number;
  reason: ExclusionReason;
}

/**
 * Compact, PII-free candidate audit entry stored in dispatch_decisions.candidates JSONB.
 * Unavailable score fields are always null (never fabricated zeros).
 */
export interface DecisionCandidateEntry {
  rider_id: string;
  outcome: DecisionCandidateOutcome;
  reason: string;
  rank: number | null;
  distance_meters: number;
  distance_score: number | null;
  reliability_score: number | null;
  workload_score: number | null;
  gps_freshness_score: number | null;
  fairness_score: number | null;
  overall_score: number | null;
}

export interface BuildDispatchDecisionInput {
  order_id: string;
  dispatch_round: number;
  selected_rider_id: string | null;
  offer_id: string | null;
  algorithm: DispatchAlgorithm;
  algorithm_version: string;
  search_radius_km: number | null;
  weights: DispatchWeights | null;
  scoring_skipped: boolean;
  total_evaluated: number;
  eligible: EligibleDecisionCandidate[];
  excluded: ExcludedDecisionCandidate[];
  revalidation_failures: Map<string, RevalidationFailureReason>;
  decision_reason: DecisionReason;
  max_candidates?: number;
}

export interface DispatchDecisionRecord {
  order_id: string;
  dispatch_round: number;
  selected_rider_id: string | null;
  offer_id: string | null;
  algorithm: DispatchAlgorithm;
  algorithm_version: string;
  search_radius_km: number | null;
  weights: DispatchWeights | null;
  candidate_count: number;
  eligible_count: number;
  excluded_count: number;
  candidates_truncated: boolean;
  scoring_skipped: boolean;
  decision_reason: DecisionReason;
  candidates: DecisionCandidateEntry[];
}

function roundDistance(meters: number): number {
  if (!Number.isFinite(meters)) return 0;
  return Math.round(meters * 100) / 100;
}

/**
 * Pure, deterministic builder for a dispatch decision audit record.
 *
 * Truncation priority (always preserves the audit narrative when capped):
 *   1. SELECTED candidate
 *   2. REVALIDATION_FAILED candidates (original rank order)
 *   3. Remaining NOT_SELECTED eligible candidates (original rank order)
 *   4. EXCLUDED candidates (original distance ascending order)
 */
export function buildDispatchDecision(
  input: BuildDispatchDecisionInput,
): DispatchDecisionRecord {
  const maxCandidates = Math.max(
    1,
    Math.min(input.max_candidates ?? env.DISPATCH_DECISION_MAX_CANDIDATES, 100),
  );

  const selected: DecisionCandidateEntry[] = [];
  const revalidationFailed: DecisionCandidateEntry[] = [];
  const notSelected: DecisionCandidateEntry[] = [];

  for (const c of input.eligible) {
    const scores = input.scoring_skipped || input.algorithm === 'distance'
      ? {
          distance_score: null,
          reliability_score: null,
          workload_score: null,
          gps_freshness_score: null,
          fairness_score: null,
          overall_score: null,
        }
      : {
          distance_score: c.distance_score,
          reliability_score: c.reliability_score,
          workload_score: c.workload_score,
          gps_freshness_score: c.gps_freshness_score,
          fairness_score: c.fairness_score,
          overall_score: c.overall_score,
        };

    const revalReason = input.revalidation_failures.get(c.rider_id);
    if (input.selected_rider_id === c.rider_id) {
      let reason: string;
      if (input.algorithm === 'distance') {
        reason = 'SELECTED_NEAREST_ELIGIBLE';
      } else if (input.scoring_skipped) {
        reason = 'SELECTED_SINGLE_ELIGIBLE';
      } else {
        reason = 'RANKED_FIRST';
      }
      selected.push({
        rider_id: c.rider_id,
        outcome: 'SELECTED',
        reason,
        rank: c.rank,
        distance_meters: roundDistance(c.distance_meters),
        ...scores,
      });
    } else if (revalReason) {
      revalidationFailed.push({
        rider_id: c.rider_id,
        outcome: 'REVALIDATION_FAILED',
        reason: revalReason,
        rank: c.rank,
        distance_meters: roundDistance(c.distance_meters),
        ...scores,
      });
    } else {
      notSelected.push({
        rider_id: c.rider_id,
        outcome: 'NOT_SELECTED',
        reason: input.algorithm === 'distance' ? 'RANKED_LOWER_BY_DISTANCE' : 'RANKED_LOWER',
        rank: c.rank,
        distance_meters: roundDistance(c.distance_meters),
        ...scores,
      });
    }
  }

  const excluded: DecisionCandidateEntry[] = input.excluded.map((c) => ({
    rider_id: c.rider_id,
    outcome: 'EXCLUDED',
    reason: c.reason,
    rank: null,
    distance_meters: roundDistance(c.distance_meters),
    distance_score: null,
    reliability_score: null,
    workload_score: null,
    gps_freshness_score: null,
    fairness_score: null,
    overall_score: null,
  }));

  const ordered = [
    ...selected,
    ...revalidationFailed,
    ...notSelected,
    ...excluded,
  ];

  const truncated = ordered.length > maxCandidates;
  const capped = truncated ? ordered.slice(0, maxCandidates) : ordered;

  return {
    order_id: input.order_id,
    dispatch_round: input.dispatch_round,
    selected_rider_id: input.selected_rider_id,
    offer_id: input.offer_id,
    algorithm: input.algorithm,
    algorithm_version: input.algorithm_version,
    search_radius_km: input.search_radius_km,
    weights: input.algorithm === 'weighted' && !input.scoring_skipped ? input.weights : null,
    candidate_count: Math.max(input.total_evaluated, input.eligible.length + input.excluded.length),
    eligible_count: input.eligible.length,
    excluded_count: input.excluded.length,
    candidates_truncated: truncated,
    scoring_skipped: input.scoring_skipped,
    decision_reason: input.decision_reason,
    candidates: capped,
  };
}

/**
 * Persist a dispatch decision inside the caller's PostgreSQL transaction.
 * Errors intentionally propagate so the caller rolls back the offer transaction
 * rather than committing an unaudited dispatch offer.
 */
export async function insertDispatchDecision(
  client: PoolClient,
  record: DispatchDecisionRecord,
): Promise<void> {
  await client.query(
    `INSERT INTO dispatch_decisions (
       order_id,
       dispatch_round,
       selected_rider_id,
       offer_id,
       algorithm,
       algorithm_version,
       search_radius_km,
       weights,
       candidate_count,
       eligible_count,
       excluded_count,
       candidates_truncated,
       scoring_skipped,
       decision_reason,
       candidates
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::jsonb
     )
     ON CONFLICT (order_id, dispatch_round) DO NOTHING`,
    [
      record.order_id,
      record.dispatch_round,
      record.selected_rider_id,
      record.offer_id,
      record.algorithm,
      record.algorithm_version,
      record.search_radius_km,
      record.weights !== null ? JSON.stringify(record.weights) : null,
      record.candidate_count,
      record.eligible_count,
      record.excluded_count,
      record.candidates_truncated,
      record.scoring_skipped,
      record.decision_reason,
      JSON.stringify(record.candidates),
    ],
  );
}

/**
 * Delete at most one bounded batch of expired dispatch_decisions rows.
 * Safe for scheduled operational runs: short transaction, no unbounded loop,
 * and no interference with active dispatch workers.
 */
export async function pruneExpiredDispatchDecisions(options?: {
  retentionDays?: number;
  batchSize?: number;
}): Promise<number> {
  const retentionDays = Math.max(
    1,
    Math.floor(options?.retentionDays ?? env.DISPATCH_DECISION_RETENTION_DAYS),
  );
  const batchSize = Math.max(
    1,
    Math.min(Math.floor(options?.batchSize ?? 1000), 5000),
  );

  const res = await pool.query(
    `DELETE FROM dispatch_decisions
     WHERE id IN (
       SELECT id
       FROM dispatch_decisions
       WHERE created_at < clock_timestamp() - make_interval(days => $1)
       ORDER BY created_at ASC
       LIMIT $2
     )`,
    [retentionDays, batchSize],
  );
  return res.rowCount ?? 0;
}
