import { Pool, PoolClient } from 'pg';
import { pool } from '../../config/db';
import { env } from '../../config/env';

/** Compatible with both pg.Pool and an already checked-out pg.PoolClient. */
export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export interface DispatchScoringMetrics {
  reliability: Map<string, RiderReliabilityScore>;
  recentAssigned: Map<string, number>;
  dbNow: Date;
}

export type ConfidenceLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface ReliabilityWeights {
  acceptance: number;
  completion: number;
  gps_freshness: number;
  workload: number;
}

export interface ReliabilityConfig {
  priorReliability: number;
  priorStrength: number;
  weights: ReliabilityWeights;
  lookbackDays: number;
  offlineAfterSeconds: number;
  freshGpsGraceSeconds: number;
  staleOrderThresholdMinutes: number;
}

export const DEFAULT_RELIABILITY_CONFIG: ReliabilityConfig = {
  priorReliability: 0.8,
  priorStrength: 10,
  weights: {
    acceptance: 0.45,
    completion: 0.25,
    gps_freshness: 0.15,
    workload: 0.15,
  },
  lookbackDays: 30,
  offlineAfterSeconds: env.RIDER_OFFLINE_AFTER_SECONDS,
  freshGpsGraceSeconds: 5,
  staleOrderThresholdMinutes: 120,
};

export interface RiderReliabilityInput {
  rider_id: string;
  accepted_offers: number;
  rejected_offers: number;
  expired_offers: number;
  delivered_orders: number;
  stale_unfinished_orders: number;
  excluded_cancelled_orders: number;
  active_orders_count: number;
  capacity: number;
  last_location_at: Date | string | null;
}

export interface RiderReliabilityScore {
  rider_id: string;
  reliability_score: number;
  confidence: number;
  confidence_level: ConfidenceLevel;
  sample_size: number;
  breakdown: {
    acceptance: {
      raw_rate: number | null;
      smoothed_rate: number;
      weight: number;
      contribution: number;
      accepted: number;
      rejected: number;
      expired: number;
    };
    completion: {
      raw_rate: number | null;
      smoothed_rate: number;
      weight: number;
      contribution: number;
      delivered: number;
      stale_unfinished: number;
      excluded_cancelled: number;
    };
    gps_freshness: {
      score: number;
      weight: number;
      contribution: number;
      gps_age_seconds: number | null;
    };
    workload: {
      score: number;
      weight: number;
      contribution: number;
      active_orders_count: number;
      capacity: number;
    };
  };
  calculated_at: string;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function toSafeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function classifyConfidenceLevel(sampleSize: number): ConfidenceLevel {
  if (sampleSize < 5) return 'LOW';
  if (sampleSize < 20) return 'MEDIUM';
  return 'HIGH';
}

/**
 * Pure, deterministic Bayesian-smoothed rider reliability scoring function.
 *
 * Guarantees:
 * - Score is always clamped within [0, 100].
 * - New riders (0 history) receive the neutral prior (0.80) for historical factors.
 * - Cancelled orders (customer or restaurant) are NEVER included in penalties.
 * - Rejected and expired offers are weighted identically as non-accepted outcomes.
 * - Identical inputs + nowMs always yield identical output.
 */
export function computeRiderReliabilityScore(
  input: RiderReliabilityInput,
  options?: {
    config?: Partial<ReliabilityConfig>;
    nowMs?: number;
  },
): RiderReliabilityScore {
  const cfg: ReliabilityConfig = {
    ...DEFAULT_RELIABILITY_CONFIG,
    ...options?.config,
    weights: {
      ...DEFAULT_RELIABILITY_CONFIG.weights,
      ...options?.config?.weights,
    },
  };

  const nowMs = options?.nowMs ?? Date.now();
  const prior = clamp(cfg.priorReliability, 0, 1);
  const strength = Math.max(1, cfg.priorStrength);

  // Normalize weights defensively so score remains strictly in [0, 100]
  const wSum =
    Math.max(0, cfg.weights.acceptance) +
    Math.max(0, cfg.weights.completion) +
    Math.max(0, cfg.weights.gps_freshness) +
    Math.max(0, cfg.weights.workload);
  const norm = wSum > 0 ? wSum : 1;
  const wAcc = Math.max(0, cfg.weights.acceptance) / norm;
  const wComp = Math.max(0, cfg.weights.completion) / norm;
  const wGps = Math.max(0, cfg.weights.gps_freshness) / norm;
  const wLoad = Math.max(0, cfg.weights.workload) / norm;

  // 1. Offer acceptance reliability (rejected and expired treated equally; CANCELLED excluded)
  const accepted = toSafeCount(input.accepted_offers);
  const rejected = toSafeCount(input.rejected_offers);
  const expired = toSafeCount(input.expired_offers);
  const decidedOffers = accepted + rejected + expired;
  const rawAcceptance = decidedOffers > 0 ? accepted / decidedOffers : null;
  const smoothedAcceptance =
    (accepted + strength * prior) / (decidedOffers + strength);

  // 2. Delivery completion reliability (CANCELLED and active in-flight orders excluded)
  const delivered = toSafeCount(input.delivered_orders);
  const staleUnfinished = toSafeCount(input.stale_unfinished_orders);
  const excludedCancelled = toSafeCount(input.excluded_cancelled_orders);
  const completionDenom = delivered + staleUnfinished;
  const rawCompletion = completionDenom > 0 ? delivered / completionDenom : null;
  const smoothedCompletion =
    (delivered + strength * prior) / (completionDenom + strength);

  // 3. GPS freshness score (1.0 within grace period, linear decay to 0.0 at offline threshold)
  let gpsAgeSeconds: number | null = null;
  let gpsScore = 0;
  if (input.last_location_at !== null) {
    const locMs =
      input.last_location_at instanceof Date
        ? input.last_location_at.getTime()
        : Date.parse(input.last_location_at);
    if (Number.isFinite(locMs)) {
      gpsAgeSeconds = Math.max(0, (nowMs - locMs) / 1000);
      if (gpsAgeSeconds <= cfg.freshGpsGraceSeconds) {
        gpsScore = 1;
      } else if (gpsAgeSeconds >= cfg.offlineAfterSeconds) {
        gpsScore = 0;
      } else {
        const span = Math.max(1, cfg.offlineAfterSeconds - cfg.freshGpsGraceSeconds);
        gpsScore = clamp(1 - (gpsAgeSeconds - cfg.freshGpsGraceSeconds) / span, 0, 1);
      }
    }
  }

  // 4. Current workload headroom score (free capacity ratio)
  const capacity = Math.max(0, Math.floor(input.capacity));
  const activeOrders = toSafeCount(input.active_orders_count);
  const workloadScore =
    capacity > 0 ? clamp((capacity - activeOrders) / capacity, 0, 1) : 0;

  // Weighted contributions on a 0..100 scale
  const accContribution = smoothedAcceptance * wAcc * 100;
  const compContribution = smoothedCompletion * wComp * 100;
  const gpsContribution = gpsScore * wGps * 100;
  const loadContribution = workloadScore * wLoad * 100;

  const finalScore = clamp(
    accContribution + compContribution + gpsContribution + loadContribution,
    0,
    100,
  );

  const sampleSize = decidedOffers + completionDenom;
  const confidence = sampleSize / (sampleSize + strength);

  return {
    rider_id: input.rider_id,
    reliability_score: round(finalScore, 2),
    confidence: round(confidence, 3),
    confidence_level: classifyConfidenceLevel(sampleSize),
    sample_size: sampleSize,
    breakdown: {
      acceptance: {
        raw_rate: rawAcceptance !== null ? round(rawAcceptance, 4) : null,
        smoothed_rate: round(smoothedAcceptance, 4),
        weight: round(wAcc, 4),
        contribution: round(accContribution, 2),
        accepted,
        rejected,
        expired,
      },
      completion: {
        raw_rate: rawCompletion !== null ? round(rawCompletion, 4) : null,
        smoothed_rate: round(smoothedCompletion, 4),
        weight: round(wComp, 4),
        contribution: round(compContribution, 2),
        delivered,
        stale_unfinished: staleUnfinished,
        excluded_cancelled: excludedCancelled,
      },
      gps_freshness: {
        score: round(gpsScore, 4),
        weight: round(wGps, 4),
        contribution: round(gpsContribution, 2),
        gps_age_seconds: gpsAgeSeconds !== null ? round(gpsAgeSeconds, 2) : null,
      },
      workload: {
        score: round(workloadScore, 4),
        weight: round(wLoad, 4),
        contribution: round(loadContribution, 2),
        active_orders_count: activeOrders,
        capacity,
      },
    },
    calculated_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Fetch reliability scores AND non-cancelled recent assignment counts for a batch
 * of riders in ONE PostgreSQL query using the supplied pool or transaction client.
 * - Deduplicates offer decisions per (rider_id, order_id).
 * - Excludes CANCELLED offers and CANCELLED orders from penalties and fairness counts.
 * - Returns PostgreSQL clock_timestamp() as dbNow so soft GPS freshness aligns with DB time.
 * - Never checks out a second pool connection when a PoolClient is supplied.
 */
export async function getDispatchScoringMetrics(
  riderIds: string[],
  options?: {
    config?: Partial<ReliabilityConfig>;
    nowMs?: number;
    client?: Queryable;
    fairnessWindowMinutes?: number;
  },
): Promise<DispatchScoringMetrics> {
  const uniqueIds = Array.from(new Set(riderIds));
  const reliability = new Map<string, RiderReliabilityScore>();
  const recentAssigned = new Map<string, number>();
  const fallbackNowMs = options?.nowMs ?? Date.now();
  if (uniqueIds.length === 0) {
    return {
      reliability,
      recentAssigned,
      dbNow: new Date(fallbackNowMs),
    };
  }

  const cfg: ReliabilityConfig = {
    ...DEFAULT_RELIABILITY_CONFIG,
    ...options?.config,
    weights: {
      ...DEFAULT_RELIABILITY_CONFIG.weights,
      ...options?.config?.weights,
    },
  };
  const queryable = options?.client ?? pool;
  const fairnessWindowMinutes =
    options?.fairnessWindowMinutes ?? env.DISPATCH_FAIRNESS_WINDOW_MINUTES;

  const res = await queryable.query<
    RiderReliabilityInput & { recent_assigned_count: number; db_now: Date }
  >(
    `WITH dedup_offers AS (
       SELECT DISTINCT ON (d.rider_id, d.order_id)
         d.rider_id,
         d.order_id,
         d.status
       FROM dispatch_offers d
       WHERE d.rider_id = ANY($1::uuid[])
         AND d.status IN ('ACCEPTED', 'REJECTED', 'EXPIRED')
         AND d.created_at >= clock_timestamp() - make_interval(days => $2)
       ORDER BY d.rider_id, d.order_id, d.responded_at DESC NULLS LAST, d.created_at DESC
     ),
     offer_stats AS (
       SELECT
         rider_id,
         COUNT(*) FILTER (WHERE status = 'ACCEPTED')::int AS accepted_offers,
         COUNT(*) FILTER (WHERE status = 'REJECTED')::int AS rejected_offers,
         COUNT(*) FILTER (WHERE status = 'EXPIRED')::int AS expired_offers
       FROM dedup_offers
       GROUP BY rider_id
     ),
     order_stats AS (
       SELECT
         o.assigned_rider_id AS rider_id,
         COUNT(*) FILTER (WHERE o.status = 'DELIVERED')::int AS delivered_orders,
         COUNT(*) FILTER (
           WHERE o.status IN ('READY', 'PICKED_UP')
             AND o.assigned_at IS NOT NULL
             AND o.assigned_at <= clock_timestamp() - make_interval(mins => $3)
         )::int AS stale_unfinished_orders,
         COUNT(*) FILTER (WHERE o.status = 'CANCELLED')::int AS excluded_cancelled_orders,
         COUNT(*) FILTER (
           WHERE o.status <> 'CANCELLED'
             AND o.assigned_at IS NOT NULL
             AND o.assigned_at >= clock_timestamp() - make_interval(mins => $4)
         )::int AS recent_assigned_count
       FROM orders o
       WHERE o.assigned_rider_id = ANY($1::uuid[])
         AND o.created_at >= clock_timestamp() - make_interval(days => $2)
       GROUP BY o.assigned_rider_id
     )
     SELECT
       r.id AS rider_id,
       COALESCE(os.accepted_offers, 0)::int AS accepted_offers,
       COALESCE(os.rejected_offers, 0)::int AS rejected_offers,
       COALESCE(os.expired_offers, 0)::int AS expired_offers,
       COALESCE(ords.delivered_orders, 0)::int AS delivered_orders,
       COALESCE(ords.stale_unfinished_orders, 0)::int AS stale_unfinished_orders,
       COALESCE(ords.excluded_cancelled_orders, 0)::int AS excluded_cancelled_orders,
       COALESCE(ords.recent_assigned_count, 0)::int AS recent_assigned_count,
       r.active_orders_count::int AS active_orders_count,
       r.capacity::int AS capacity,
       r.last_location_at,
       clock_timestamp() AS db_now
     FROM riders r
     LEFT JOIN offer_stats os ON os.rider_id = r.id
     LEFT JOIN order_stats ords ON ords.rider_id = r.id
     WHERE r.id = ANY($1::uuid[])`,
    [
      uniqueIds,
      cfg.lookbackDays,
      cfg.staleOrderThresholdMinutes,
      fairnessWindowMinutes,
    ],
  );

  const dbNow =
    res.rows.length > 0 && res.rows[0].db_now instanceof Date
      ? res.rows[0].db_now
      : new Date(fallbackNowMs);
  const scoringNowMs = options?.nowMs ?? dbNow.getTime();

  for (const row of res.rows) {
    reliability.set(
      row.rider_id,
      computeRiderReliabilityScore(row, { config: cfg, nowMs: scoringNowMs }),
    );
    recentAssigned.set(row.rider_id, row.recent_assigned_count);
  }

  return { reliability, recentAssigned, dbNow };
}

/**
 * Fetch and compute reliability scores for a batch of riders in ONE PostgreSQL query.
 * - Accepts an optional Pool or PoolClient so callers inside a transaction never check out
 *   a second connection (defaults to the shared pool for standalone callers).
 * - Deduplicates offer decisions per (rider_id, order_id) so duplicate events are never double-counted.
 * - Excludes CANCELLED offers and CANCELLED orders from penalty denominators.
 * - Never loads raw historical records into application memory.
 * - Does not touch Redis or modify any dispatch state.
 */
export async function getRiderReliabilityScores(
  riderIds: string[],
  options?: {
    config?: Partial<ReliabilityConfig>;
    nowMs?: number;
    client?: Queryable;
  },
): Promise<Map<string, RiderReliabilityScore>> {
  const { reliability } = await getDispatchScoringMetrics(riderIds, options);
  return reliability;
}
