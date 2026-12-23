import { env } from '../../config/env';

export const DISPATCH_ALGORITHM_VERSIONS = {
  weighted: 'weighted-v1',
  distance: 'distance-v1',
} as const;

export type DispatchAlgorithm = keyof typeof DISPATCH_ALGORITHM_VERSIONS;

export function getDispatchAlgorithmVersion(algorithm: DispatchAlgorithm): string {
  return DISPATCH_ALGORITHM_VERSIONS[algorithm];
}

export interface DispatchWeights {
  distance: number;
  reliability: number;
  workload: number;
  gps_freshness: number;
  fairness: number;
}

export const DEFAULT_DISPATCH_WEIGHTS: DispatchWeights = {
  distance: 0.35,
  reliability: 0.3,
  workload: 0.2,
  gps_freshness: 0.1,
  fairness: 0.05,
};

export interface EligibleCandidateInput {
  rider_id: string;
  distance_meters: number;
  /** Phase 8.2 reliability score on [0, 100]; converted to [0, 1] internally. */
  reliability_score_100: number;
  active_orders_count: number;
  pending_offers_count: number;
  capacity: number;
  last_location_at: Date | string | null;
  recent_assigned_count: number;
}

export interface RankedCandidate {
  rider_id: string;
  distance_meters: number;
  /** Discovery radius ring (km) used to normalize distance_score. */
  radius_km: number;
  distance_score: number;
  reliability_score: number;
  workload_score: number;
  gps_freshness_score: number;
  fairness_score: number;
  overall_score: number;
  rank: number;
}

export interface RankingOptions {
  radiusKm: number;
  weights?: Partial<DispatchWeights>;
  offlineAfterSeconds?: number;
  freshGpsGraceSeconds?: number;
  nowMs?: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

/**
 * Validate and normalize dispatch weights so they are all non-negative, finite,
 * and sum to 1.0. Falls back to DEFAULT_DISPATCH_WEIGHTS if invalid.
 */
export function normalizeDispatchWeights(
  raw?: Partial<DispatchWeights>,
): DispatchWeights {
  if (!raw) {
    return { ...DEFAULT_DISPATCH_WEIGHTS };
  }
  const merged: DispatchWeights = {
    distance: raw.distance ?? DEFAULT_DISPATCH_WEIGHTS.distance,
    reliability: raw.reliability ?? DEFAULT_DISPATCH_WEIGHTS.reliability,
    workload: raw.workload ?? DEFAULT_DISPATCH_WEIGHTS.workload,
    gps_freshness: raw.gps_freshness ?? DEFAULT_DISPATCH_WEIGHTS.gps_freshness,
    fairness: raw.fairness ?? DEFAULT_DISPATCH_WEIGHTS.fairness,
  };

  const vals = Object.values(merged);
  if (vals.some((v) => !Number.isFinite(v) || v < 0)) {
    return { ...DEFAULT_DISPATCH_WEIGHTS };
  }
  const sum = vals.reduce((acc, v) => acc + v, 0);
  if (sum <= 0) {
    return { ...DEFAULT_DISPATCH_WEIGHTS };
  }

  return {
    distance: merged.distance / sum,
    reliability: merged.reliability / sum,
    workload: merged.workload / sum,
    gps_freshness: merged.gps_freshness / sum,
    fairness: merged.fairness / sum,
  };
}

export function getConfiguredDispatchWeights(): DispatchWeights {
  return normalizeDispatchWeights({
    distance: env.DISPATCH_WEIGHT_DISTANCE,
    reliability: env.DISPATCH_WEIGHT_RELIABILITY,
    workload: env.DISPATCH_WEIGHT_WORKLOAD,
    gps_freshness: env.DISPATCH_WEIGHT_GPS,
    fairness: env.DISPATCH_WEIGHT_FAIRNESS,
  });
}

function computeGpsFreshnessScore(
  lastLocationAt: Date | string | null,
  nowMs: number,
  freshGraceSeconds: number,
  offlineAfterSeconds: number,
): number {
  if (lastLocationAt === null) return 0;
  const locMs =
    lastLocationAt instanceof Date ? lastLocationAt.getTime() : Date.parse(lastLocationAt);
  if (!Number.isFinite(locMs)) return 0;
  const ageSeconds = Math.max(0, (nowMs - locMs) / 1000);
  if (ageSeconds <= freshGraceSeconds) return 1;
  if (ageSeconds >= offlineAfterSeconds) return 0;
  const span = Math.max(1, offlineAfterSeconds - freshGraceSeconds);
  return clamp01(1 - (ageSeconds - freshGraceSeconds) / span);
}

/**
 * Pure, deterministic weighted ranking for ALREADY-ELIGIBLE dispatch candidates.
 *
 * All component scores and overall_score lie strictly in [0, 1].
 * Deterministic tie-breaking:
 *   1. Higher overall_score
 *   2. Higher reliability_score
 *   3. Shorter distance_meters
 *   4. Lexicographic rider_id ascending
 */
export function rankEligibleCandidates(
  candidates: EligibleCandidateInput[],
  options: RankingOptions,
): RankedCandidate[] {
  if (candidates.length === 0) return [];

  const weights = normalizeDispatchWeights(options.weights);
  const maxDistanceMeters = Math.max(1, options.radiusKm * 1000);
  const nowMs = options.nowMs ?? Date.now();
  const offlineAfterSeconds =
    options.offlineAfterSeconds ?? env.RIDER_OFFLINE_AFTER_SECONDS;
  const freshGraceSeconds = options.freshGpsGraceSeconds ?? 5;

  const scored = candidates.map((c) => {
    const distanceScore = clamp01(1 - Math.max(0, c.distance_meters) / maxDistanceMeters);
    const reliabilityScore = clamp01(c.reliability_score_100 / 100);

    const capacity = Math.max(0, Math.floor(c.capacity));
    const totalLoad =
      Math.max(0, Math.floor(c.active_orders_count)) +
      Math.max(0, Math.floor(c.pending_offers_count));
    const workloadScore =
      capacity > 0 ? clamp01((capacity - totalLoad) / capacity) : 0;

    const gpsFreshnessScore = computeGpsFreshnessScore(
      c.last_location_at,
      nowMs,
      freshGraceSeconds,
      offlineAfterSeconds,
    );

    const recentAssigned = Math.max(0, Math.floor(c.recent_assigned_count));
    const fairnessScore = clamp01(1 / (1 + recentAssigned));

    const overallScore = clamp01(
      weights.distance * distanceScore +
        weights.reliability * reliabilityScore +
        weights.workload * workloadScore +
        weights.gps_freshness * gpsFreshnessScore +
        weights.fairness * fairnessScore,
    );

    return {
      rider_id: c.rider_id,
      distance_meters: c.distance_meters,
      radius_km: options.radiusKm,
      distance_score: round(distanceScore, 6),
      reliability_score: round(reliabilityScore, 6),
      workload_score: round(workloadScore, 6),
      gps_freshness_score: round(gpsFreshnessScore, 6),
      fairness_score: round(fairnessScore, 6),
      overall_score: round(overallScore, 6),
      rank: 0,
    };
  });

  scored.sort((a, b) => {
    const overallDiff = b.overall_score - a.overall_score;
    if (Math.abs(overallDiff) > 1e-9) return overallDiff;

    const relDiff = b.reliability_score - a.reliability_score;
    if (Math.abs(relDiff) > 1e-9) return relDiff;

    const distDiff = a.distance_meters - b.distance_meters;
    if (Math.abs(distDiff) > 1e-6) return distDiff;

    return a.rider_id.localeCompare(b.rider_id);
  });

  for (let i = 0; i < scored.length; i++) {
    scored[i].rank = i + 1;
  }

  return scored;
}
