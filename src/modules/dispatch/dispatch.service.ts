import { PoolClient } from 'pg';
import { pool, withTransaction } from '../../config/db';
import { ensureRedisConnected, redis, redisKey } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { AppError } from '../../common/errors';
import { parseDispatchRadiiKm } from '../../common/utils/geo';
import { findNearbyGeoRiders } from '../locations/locations.service';
import {
  getDispatchScoringMetrics,
  Queryable,
} from './riderReliability';
import {
  DispatchAlgorithm,
  DispatchWeights,
  getConfiguredDispatchWeights,
  getDispatchAlgorithmVersion,
  rankEligibleCandidates,
} from './riderScoring';
import {
  buildDispatchDecision,
  DecisionReason,
  EligibleDecisionCandidate,
  ExcludedDecisionCandidate,
  ExclusionReason,
  insertDispatchDecision,
  RevalidationFailureReason,
} from './dispatchDecisions';
import {
  maybeComputeEtaUpdate,
  publishTrackingEvent,
} from '../tracking/tracking.events';

export function dispatchStreamKey(): string {
  return redisKey(env.DISPATCH_STREAM_KEY);
}

export function dispatchConsumerGroup(): string {
  return env.DISPATCH_CONSUMER_GROUP;
}

export interface DispatchJobPayload {
  order_id: string;
  dispatch_round: number;
  outbox_id?: number;
}

export interface DispatchJobResult {
  action: 'OFFER_CREATED' | 'SKIPPED' | 'EXHAUSTED';
  reason?: string;
  offer_id?: string;
  rider_id?: string;
  order_id: string;
}

const DEADLOCK_RETRY_MAX = 3;

/**
 * Compute bounded exponential backoff (in seconds) before retrying an EXHAUSTED order.
 * retryAttempt = 1 -> base, 2 -> base*2, 3 -> base*4, capped at maxSeconds.
 */
export function computeExhaustedBackoffSeconds(
  retryAttempt: number,
  baseSeconds: number = env.DISPATCH_EXHAUSTED_BASE_BACKOFF_SECONDS,
  maxSeconds: number = env.DISPATCH_EXHAUSTED_MAX_BACKOFF_SECONDS,
): number {
  const exponent = Math.max(0, Math.floor(retryAttempt) - 1);
  return Math.min(maxSeconds, Math.max(1, baseSeconds) * Math.pow(2, exponent));
}

async function markOrderExhaustedWithBackoff(
  client: PoolClient,
  orderId: string,
  exhaustedRetryCount: number,
): Promise<void> {
  const canRetry =
    env.DISPATCH_EXHAUSTED_RETRY_ENABLED &&
    exhaustedRetryCount < env.DISPATCH_EXHAUSTED_MAX_RETRIES;

  if (canRetry) {
    const backoffSeconds = computeExhaustedBackoffSeconds(exhaustedRetryCount + 1);
    await client.query(
      `UPDATE orders
       SET dispatch_status = 'EXHAUSTED',
           next_retry_at = clock_timestamp() + make_interval(secs => $2),
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [orderId, backoffSeconds],
    );
  } else {
    await client.query(
      `UPDATE orders
       SET dispatch_status = 'EXHAUSTED',
           next_retry_at = NULL,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [orderId],
    );
  }
}

async function withDeadlockRetry<T>(fn: () => Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      attempt += 1;
      if ((code === '40P01' || code === '40001') && attempt < DEADLOCK_RETRY_MAX) {
        await new Promise((r) => setTimeout(r, 25 * attempt));
        continue;
      }
      throw err;
    }
  }
}

interface CandidateDiscoveryResult {
  algorithm: DispatchAlgorithm;
  algorithmVersion: string;
  searchRadiusKm: number | null;
  weights: DispatchWeights | null;
  scoringSkipped: boolean;
  totalEvaluated: number;
  eligible: EligibleDecisionCandidate[];
  excluded: ExcludedDecisionCandidate[];
}

/**
 * Find eligible nearby riders ordered either by legacy distance-only mode
 * (DISPATCH_ALGORITHM=distance) or Phase 8.3 deterministic weighted ranking
 * (DISPATCH_ALGORITHM=weighted).
 *
 * Called OUTSIDE the locked PostgreSQL transaction so Redis GEO network I/O
 * and read-only scoring never hold row locks.
 *
 * Hard eligibility rules are ALWAYS enforced first, and exact SQL CASE
 * exclusion reasons are preserved for bounded Phase 8.4 explainability:
 *   1. EXCLUDED_ALREADY_OFFERED
 *   2. EXCLUDED_OFFLINE
 *   3. EXCLUDED_NO_LOCATION
 *   4. EXCLUDED_STALE_GPS
 *   5. EXCLUDED_CAPACITY_FULL
 *
 * If all rings exhaust with zero eligible riders, returns the widest non-empty
 * ring where Redis actually returned riders (or searchRadiusKm = null when
 * zero GEO candidates were returned across all rings).
 *
 * Every selected candidate is re-verified under FOR UPDATE before offer insert.
 */
async function findEligibleCandidates(
  queryable: Queryable,
  orderId: string,
  restaurantLat: number,
  restaurantLng: number,
): Promise<CandidateDiscoveryResult> {
  const algorithm: DispatchAlgorithm = env.DISPATCH_ALGORITHM;
  const algorithmVersion = getDispatchAlgorithmVersion(algorithm);
  const radiiKm = parseDispatchRadiiKm(env.DISPATCH_RADII_KM);

  let lastExhausted: CandidateDiscoveryResult | null = null;

  for (const radiusKm of radiiKm) {
    const geoCandidates = await findNearbyGeoRiders(
      restaurantLat,
      restaurantLng,
      radiusKm,
      50,
    );
    if (geoCandidates.length === 0) {
      continue;
    }

    const candidateIds = geoCandidates.map((c) => c.riderId);
    const geoDistMap = new Map<string, number>();
    for (const c of geoCandidates) {
      geoDistMap.set(c.riderId, c.distanceMeters);
    }

    const evalRes = await queryable.query<{
      id: string;
      active_orders_count: number;
      pending_offers_count: number;
      capacity: number;
      last_location_at: Date | null;
      exclusion_reason: ExclusionReason | null;
    }>(
      `SELECT
         r.id,
         r.active_orders_count,
         r.capacity,
         r.last_location_at,
         stats.pending_offers_count,
         CASE
           WHEN stats.already_offered THEN 'EXCLUDED_ALREADY_OFFERED'
           WHEN r.status <> 'ONLINE' THEN 'EXCLUDED_OFFLINE'
           WHEN r.last_lat IS NULL OR r.last_lng IS NULL OR r.last_location_at IS NULL
             THEN 'EXCLUDED_NO_LOCATION'
           WHEN r.last_location_at <= clock_timestamp() - make_interval(secs => $2)
             THEN 'EXCLUDED_STALE_GPS'
           WHEN r.active_orders_count + stats.pending_offers_count >= r.capacity
             THEN 'EXCLUDED_CAPACITY_FULL'
           ELSE NULL
         END AS exclusion_reason
       FROM riders r
       CROSS JOIN LATERAL (
         SELECT
           (
             SELECT COUNT(*)::int
             FROM dispatch_offers po
             WHERE po.rider_id = r.id
               AND po.status = 'PENDING'
               AND po.expires_at > clock_timestamp()
           ) AS pending_offers_count,
           EXISTS (
             SELECT 1
             FROM dispatch_offers prev
             WHERE prev.order_id = $3
               AND prev.rider_id = r.id
           ) AS already_offered
       ) stats
       WHERE r.id = ANY($1::uuid[])`,
      [candidateIds, env.RIDER_OFFLINE_AFTER_SECONDS, orderId],
    );

    const eligibleMap = new Map<
      string,
      {
        active_orders_count: number;
        pending_offers_count: number;
        capacity: number;
        last_location_at: Date | null;
      }
    >();
    const excludedMap = new Map<string, ExclusionReason>();

    for (const row of evalRes.rows) {
      if (row.exclusion_reason !== null) {
        excludedMap.set(row.id, row.exclusion_reason);
      } else {
        eligibleMap.set(row.id, {
          active_orders_count: row.active_orders_count,
          pending_offers_count: row.pending_offers_count,
          capacity: row.capacity,
          last_location_at: row.last_location_at,
        });
      }
    }

    const excluded: ExcludedDecisionCandidate[] = geoCandidates
      .filter((c) => excludedMap.has(c.riderId))
      .sort((a, b) => a.distanceMeters - b.distanceMeters || a.riderId.localeCompare(b.riderId))
      .map((c) => ({
        rider_id: c.riderId,
        distance_meters: c.distanceMeters,
        reason: excludedMap.get(c.riderId)!,
      }));

    const eligibleGeo = geoCandidates.filter((c) => eligibleMap.has(c.riderId));
    if (eligibleGeo.length === 0) {
      lastExhausted = {
        algorithm,
        algorithmVersion,
        searchRadiusKm: radiusKm,
        weights: null,
        scoringSkipped: true,
        totalEvaluated: eligibleGeo.length + excluded.length,
        eligible: [],
        excluded,
      };
      continue;
    }

    // Legacy rollback mode OR single unambiguous candidate (skip scoring query)
    if (algorithm === 'distance' || eligibleGeo.length === 1) {
      const sorted = eligibleGeo.sort((a, b) => {
        const distDiff = a.distanceMeters - b.distanceMeters;
        if (Math.abs(distDiff) > 1e-6) return distDiff;
        const activeDiff =
          (eligibleMap.get(a.riderId)?.active_orders_count ?? 0) -
          (eligibleMap.get(b.riderId)?.active_orders_count ?? 0);
        if (activeDiff !== 0) return activeDiff;
        return a.riderId.localeCompare(b.riderId);
      });
      return {
        algorithm,
        algorithmVersion,
        searchRadiusKm: radiusKm,
        weights: null,
        scoringSkipped: true,
        totalEvaluated: sorted.length + excluded.length,
        eligible: sorted.map((c, idx) => ({
          rider_id: c.riderId,
          distance_meters: c.distanceMeters,
          rank: idx + 1,
          distance_score: null,
          reliability_score: null,
          workload_score: null,
          gps_freshness_score: null,
          fairness_score: null,
          overall_score: null,
        })),
        excluded,
      };
    }

    // Phase 8.3 (H1/H2/M2/L2): SINGLE batched query on supplied queryable (no second
    // pool checkout, no duplicate scan on orders, cancelled orders excluded from fairness,
    // and PostgreSQL clock_timestamp() used for GPS freshness).
    const eligibleIds = eligibleGeo.map((c) => c.riderId);
    const weights = getConfiguredDispatchWeights();
    const metrics = await getDispatchScoringMetrics(eligibleIds, {
      client: queryable,
      fairnessWindowMinutes: env.DISPATCH_FAIRNESS_WINDOW_MINUTES,
    });

    const ranked = rankEligibleCandidates(
      eligibleGeo.map((c) => {
        const row = eligibleMap.get(c.riderId)!;
        const rel = metrics.reliability.get(c.riderId);
        return {
          rider_id: c.riderId,
          distance_meters: c.distanceMeters,
          reliability_score_100: rel ? rel.reliability_score : 80,
          active_orders_count: row.active_orders_count,
          pending_offers_count: row.pending_offers_count,
          capacity: row.capacity,
          last_location_at: row.last_location_at,
          recent_assigned_count: metrics.recentAssigned.get(c.riderId) ?? 0,
        };
      }),
      {
        radiusKm,
        weights,
        nowMs: metrics.dbNow.getTime(),
      },
    );

    return {
      algorithm,
      algorithmVersion,
      searchRadiusKm: radiusKm,
      weights,
      scoringSkipped: false,
      totalEvaluated: ranked.length + excluded.length,
      eligible: ranked.map((r) => ({
        rider_id: r.rider_id,
        distance_meters: r.distance_meters,
        rank: r.rank,
        distance_score: r.distance_score,
        reliability_score: r.reliability_score,
        workload_score: r.workload_score,
        gps_freshness_score: r.gps_freshness_score,
        fairness_score: r.fairness_score,
        overall_score: r.overall_score,
      })),
      excluded,
    };
  }

  return (
    lastExhausted ?? {
      algorithm,
      algorithmVersion,
      searchRadiusKm: null,
      weights: null,
      scoringSkipped: true,
      totalEvaluated: 0,
      eligible: [],
      excluded: [],
    }
  );
}

/**
 * Process a single dispatch job idempotently.
 * Phase 8.3 (M3): Redis GEO discovery and read-only scoring run OUTSIDE the
 * locked PostgreSQL transaction so row locks are held only for revalidation,
 * offer insertion, and atomic Phase 8.4 decision persistence.
 * Safe for multiple concurrent workers and duplicate stream deliveries.
 */
export async function processDispatchJob(
  job: DispatchJobPayload,
): Promise<DispatchJobResult> {
  return withDeadlockRetry(async () => {
    // Step 1: Unlocked pre-check (avoid Redis & DB locks for stale/completed/active jobs)
    const preOrderRes = await pool.query<{
      id: string;
      restaurant_id: string;
      status: string;
      assigned_rider_id: string | null;
      dispatch_round: number;
      lat: number | null;
      lng: number | null;
    }>(
      `SELECT
         o.id, o.restaurant_id, o.status, o.assigned_rider_id, o.dispatch_round,
         rt.lat, rt.lng
       FROM orders o
       LEFT JOIN restaurants rt ON rt.id = o.restaurant_id
       WHERE o.id = $1`,
      [job.order_id],
    );

    if (preOrderRes.rowCount === 0) {
      return { action: 'SKIPPED', reason: 'ORDER_NOT_FOUND', order_id: job.order_id };
    }
    const preOrder = preOrderRes.rows[0];
    if (preOrder.status !== 'READY') {
      return {
        action: 'SKIPPED',
        reason: `ORDER_STATUS_${preOrder.status}`,
        order_id: preOrder.id,
      };
    }
    if (preOrder.assigned_rider_id !== null) {
      return { action: 'SKIPPED', reason: 'ALREADY_ASSIGNED', order_id: preOrder.id };
    }
    if (job.dispatch_round !== preOrder.dispatch_round) {
      return { action: 'SKIPPED', reason: 'STALE_ROUND', order_id: preOrder.id };
    }

    const preActiveOffer = await pool.query<{ id: string }>(
      `SELECT id
       FROM dispatch_offers
       WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')
       LIMIT 1`,
      [preOrder.id],
    );
    if ((preActiveOffer.rowCount ?? 0) > 0) {
      return {
        action: 'SKIPPED',
        reason: 'ACTIVE_OFFER_EXISTS',
        order_id: preOrder.id,
        offer_id: preActiveOffer.rows[0].id,
      };
    }

    // Step 2: Redis GEO discovery + read-only eligibility/scoring OUTSIDE transaction
    const hasRestaurant = preOrder.lat !== null && preOrder.lng !== null;
    const defaultAlgorithm: DispatchAlgorithm = env.DISPATCH_ALGORITHM;
    const discovery: CandidateDiscoveryResult = hasRestaurant
      ? await findEligibleCandidates(pool, preOrder.id, preOrder.lat!, preOrder.lng!)
      : {
          algorithm: defaultAlgorithm,
          algorithmVersion: getDispatchAlgorithmVersion(defaultAlgorithm),
          searchRadiusKm: null,
          weights: null,
          scoringSkipped: true,
          totalEvaluated: 0,
          eligible: [],
          excluded: [],
        };

    // Step 3: Short locked PostgreSQL transaction — zero Redis calls, zero extra pool checkouts
    try {
      return await withTransaction(async (client) => {
        // Strict lock order: orders -> dispatch_offers -> riders
        const orderRes = await client.query<{
          id: string;
          restaurant_id: string;
          status: string;
          assigned_rider_id: string | null;
          dispatch_round: number;
          dispatch_status: string;
          exhausted_retry_count: number;
        }>(
          `SELECT
             id, restaurant_id, status, assigned_rider_id,
             dispatch_round, dispatch_status, exhausted_retry_count
           FROM orders
           WHERE id = $1
           FOR UPDATE`,
          [job.order_id],
        );

        if (orderRes.rowCount === 0) {
          return { action: 'SKIPPED', reason: 'ORDER_NOT_FOUND', order_id: job.order_id };
        }

        const order = orderRes.rows[0];
        if (order.status !== 'READY') {
          return { action: 'SKIPPED', reason: `ORDER_STATUS_${order.status}`, order_id: order.id };
        }
        if (order.assigned_rider_id !== null) {
          return { action: 'SKIPPED', reason: 'ALREADY_ASSIGNED', order_id: order.id };
        }
        if (job.dispatch_round !== order.dispatch_round) {
          return { action: 'SKIPPED', reason: 'STALE_ROUND', order_id: order.id };
        }

        // Check for existing active offer (duplicate/concurrent delivery guard)
        const existingOffer = await client.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM dispatch_offers
           WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')
           FOR UPDATE`,
          [order.id],
        );
        if ((existingOffer.rowCount ?? 0) > 0) {
          return {
            action: 'SKIPPED',
            reason: 'ACTIVE_OFFER_EXISTS',
            order_id: order.id,
            offer_id: existingOffer.rows[0].id,
          };
        }

        const revalidationFailures = new Map<string, RevalidationFailureReason>();

        if (!hasRestaurant) {
          await client.query(
            `UPDATE orders
             SET dispatch_status = 'EXHAUSTED',
                 next_retry_at = NULL,
                 updated_at = clock_timestamp()
             WHERE id = $1`,
            [order.id],
          );
          if (env.DISPATCH_DECISIONS_ENABLED) {
            await insertDispatchDecision(
              client,
              buildDispatchDecision({
                order_id: order.id,
                dispatch_round: order.dispatch_round,
                selected_rider_id: null,
                offer_id: null,
                algorithm: discovery.algorithm,
                algorithm_version: discovery.algorithmVersion,
                search_radius_km: null,
                weights: null,
                scoring_skipped: true,
                total_evaluated: 0,
                eligible: [],
                excluded: [],
                revalidation_failures: revalidationFailures,
                decision_reason: 'RESTAURANT_NOT_FOUND',
              }),
            );
          }
          return { action: 'EXHAUSTED', reason: 'RESTAURANT_NOT_FOUND', order_id: order.id };
        }

        for (const candidate of discovery.eligible) {
          // Re-verify ALL rider eligibility rules under row lock (never trust unlocked reads)
          const riderRes = await client.query<{
            id: string;
            status: string;
            capacity: number;
            active_orders_count: number;
            is_fresh: boolean;
            pending_count: number;
            already_offered: boolean;
          }>(
            `SELECT
               r.id,
               r.status,
               r.capacity,
               r.active_orders_count,
               (r.last_location_at IS NOT NULL
                 AND r.last_location_at > clock_timestamp() - make_interval(secs => $2)) AS is_fresh,
               (
                 SELECT COUNT(*)::int
                 FROM dispatch_offers po
                 WHERE po.rider_id = r.id
                   AND po.status = 'PENDING'
                   AND po.expires_at > clock_timestamp()
               ) AS pending_count,
               EXISTS (
                 SELECT 1
                 FROM dispatch_offers prev
                 WHERE prev.order_id = $3
                   AND prev.rider_id = r.id
               ) AS already_offered
             FROM riders r
             WHERE r.id = $1
             FOR UPDATE`,
            [candidate.rider_id, env.RIDER_OFFLINE_AFTER_SECONDS, order.id],
          );

          if (riderRes.rowCount === 0) {
            revalidationFailures.set(candidate.rider_id, 'REVALIDATION_RIDER_NOT_FOUND');
            continue;
          }
          const rider = riderRes.rows[0];

          if (rider.already_offered) {
            revalidationFailures.set(candidate.rider_id, 'REVALIDATION_ALREADY_OFFERED');
            continue;
          }
          if (rider.status !== 'ONLINE') {
            revalidationFailures.set(candidate.rider_id, 'REVALIDATION_OFFLINE');
            continue;
          }
          if (!rider.is_fresh) {
            revalidationFailures.set(candidate.rider_id, 'REVALIDATION_STALE_GPS');
            continue;
          }
          if (rider.active_orders_count + rider.pending_count >= rider.capacity) {
            revalidationFailures.set(candidate.rider_id, 'REVALIDATION_CAPACITY_FULL');
            continue;
          }

          const offerRes = await client.query<{ id: string }>(
            `INSERT INTO dispatch_offers (
               order_id, rider_id, status, round, distance_meters, expires_at
             )
             VALUES (
               $1, $2, 'PENDING', $3, $4, clock_timestamp() + make_interval(secs => $5)
             )
             RETURNING id`,
            [
              order.id,
              rider.id,
              order.dispatch_round,
              candidate.distance_meters,
              env.DISPATCH_OFFER_TTL_SECONDS,
            ],
          );
          const offerId = offerRes.rows[0].id;

          await client.query(
            `UPDATE orders
             SET dispatch_status = 'OFFERED',
                 next_retry_at = NULL,
                 updated_at = clock_timestamp()
             WHERE id = $1`,
            [order.id],
          );

          if (env.DISPATCH_DECISIONS_ENABLED) {
            let decisionReason: DecisionReason;
            if (revalidationFailures.size > 0) {
              decisionReason = 'SELECTED_AFTER_REVALIDATION_SKIP';
            } else if (discovery.algorithm === 'distance') {
              decisionReason = 'SELECTED_NEAREST_ELIGIBLE';
            } else if (discovery.scoringSkipped) {
              decisionReason = 'SELECTED_SINGLE_ELIGIBLE_CANDIDATE';
            } else {
              decisionReason = 'SELECTED_WEIGHTED_TOP_RANK';
            }

            await insertDispatchDecision(
              client,
              buildDispatchDecision({
                order_id: order.id,
                dispatch_round: order.dispatch_round,
                selected_rider_id: rider.id,
                offer_id: offerId,
                algorithm: discovery.algorithm,
                algorithm_version: discovery.algorithmVersion,
                search_radius_km: discovery.searchRadiusKm,
                weights: discovery.weights,
                scoring_skipped: discovery.scoringSkipped,
                total_evaluated: discovery.totalEvaluated,
                eligible: discovery.eligible,
                excluded: discovery.excluded,
                revalidation_failures: revalidationFailures,
                decision_reason: decisionReason,
              }),
            );
          }

          return {
            action: 'OFFER_CREATED',
            order_id: order.id,
            offer_id: offerId,
            rider_id: rider.id,
          };
        }

        await markOrderExhaustedWithBackoff(
          client,
          order.id,
          order.exhausted_retry_count,
        );

        if (env.DISPATCH_DECISIONS_ENABLED) {
          let decisionReason: DecisionReason;
          if (
            discovery.eligible.length > 0 &&
            revalidationFailures.size === discovery.eligible.length
          ) {
            decisionReason = 'ALL_CANDIDATES_FAILED_REVALIDATION';
          } else if (discovery.excluded.length > 0) {
            decisionReason = 'ALL_CANDIDATES_EXCLUDED';
          } else {
            decisionReason = 'NO_RIDERS_IN_RADIUS';
          }

          await insertDispatchDecision(
            client,
            buildDispatchDecision({
              order_id: order.id,
              dispatch_round: order.dispatch_round,
              selected_rider_id: null,
              offer_id: null,
              algorithm: discovery.algorithm,
              algorithm_version: discovery.algorithmVersion,
              search_radius_km: discovery.searchRadiusKm,
              weights: discovery.weights,
              scoring_skipped: discovery.scoringSkipped,
              total_evaluated: discovery.totalEvaluated,
              eligible: discovery.eligible,
              excluded: discovery.excluded,
              revalidation_failures: revalidationFailures,
              decision_reason: decisionReason,
            }),
          );
        }

        return { action: 'EXHAUSTED', reason: 'NO_ELIGIBLE_RIDERS', order_id: order.id };
      });
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code;
      // Partial unique index uq_active_offer_per_order guard triggered concurrently
      if (code === '23505') {
        return {
          action: 'SKIPPED',
          reason: 'ACTIVE_OFFER_RACE',
          order_id: job.order_id,
        };
      }
      throw err;
    }
  });
}

/**
 * List active (unexpired PENDING) offers for a rider.
 * Exact required response format from PROJECT_BRIEF.md: { offers: [{ offer_id, order_id }] }
 */
export async function getRiderOffers(riderId: string) {
  const res = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > clock_timestamp()
     ORDER BY created_at ASC`,
    [riderId],
  );
  return {
    offers: res.rows.map((r) => ({
      offer_id: r.offer_id,
      order_id: r.order_id,
    })),
  };
}

type AcceptOutcome =
  | {
      ok: true;
      data: {
        offer_id: string;
        order_id: string;
        rider_id: string;
        status: 'ACCEPTED';
      };
    }
  | {
      ok: false;
      statusCode: number;
      code: string;
      message: string;
    };

async function enqueueNextRound(
  client: PoolClient,
  orderId: string,
  restaurantId: string,
  nextRound: number,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE orders
     SET dispatch_status = 'QUEUED',
         dispatch_round = $2,
         updated_at = clock_timestamp()
     WHERE id = $1`,
    [orderId, nextRound],
  );
  await client.query(
    `INSERT INTO dispatch_outbox (order_id, dispatch_round, payload, status)
     VALUES ($1, $2, $3::jsonb, 'PENDING')
     ON CONFLICT (order_id, dispatch_round) DO NOTHING`,
    [
      orderId,
      nextRound,
      JSON.stringify({
        order_id: orderId,
        restaurant_id: restaurantId,
        dispatch_round: nextRound,
        reason,
      }),
    ],
  );
}

/**
 * Safely accept a dispatch offer.
 * Strict lock order: orders -> dispatch_offers -> riders.
 * Compares expires_at against clock_timestamp() AFTER acquiring all locks.
 * Commits EXPIRED / CANCELLED state and next outbox job even when returning 409.
 */
export async function acceptOffer(
  riderId: string,
  offerId: string,
  actorUserId: string,
) {
  const outcome = await withDeadlockRetry<AcceptOutcome>(() =>
    withTransaction(async (client) => {
      // Un-locked lookup only to resolve order_id so we lock orders FIRST.
      const lookup = await client.query<{ order_id: string; rider_id: string }>(
        `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
        [offerId],
      );
      if (lookup.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'OFFER_NOT_FOUND',
          message: 'Dispatch offer not found',
        };
      }
      if (lookup.rows[0].rider_id !== riderId) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Offer does not belong to this rider',
        };
      }

      // Lock 1: orders
      const orderRes = await client.query<{
        id: string;
        restaurant_id: string;
        status: string;
        assigned_rider_id: string | null;
        dispatch_round: number;
      }>(
        `SELECT id, restaurant_id, status, assigned_rider_id, dispatch_round
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [lookup.rows[0].order_id],
      );
      if (orderRes.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        };
      }
      const order = orderRes.rows[0];

      // Lock 2: dispatch_offers
      const offerRes = await client.query<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        expires_at: Date;
      }>(
        `SELECT id, order_id, rider_id, status, expires_at
         FROM dispatch_offers
         WHERE id = $1
         FOR UPDATE`,
        [offerId],
      );
      if (offerRes.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'OFFER_NOT_FOUND',
          message: 'Dispatch offer not found',
        };
      }
      const offer = offerRes.rows[0];
      if (offer.rider_id !== riderId) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Offer does not belong to this rider',
        };
      }

      // Lock 3: riders
      const riderRes = await client.query<{
        id: string;
        status: string;
        capacity: number;
        active_orders_count: number;
      }>(
        `SELECT id, status, capacity, active_orders_count
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [riderId],
      );
      if (riderRes.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'RIDER_NOT_FOUND',
          message: 'Rider not found',
        };
      }
      const rider = riderRes.rows[0];

      // Evaluate PostgreSQL real-time wall clock AFTER acquiring all row locks.
      const clockRes = await client.query<{ db_now: Date }>(
        `SELECT clock_timestamp() AS db_now`,
      );
      const dbNow = clockRes.rows[0].db_now;

      if (offer.status === 'ACCEPTED' && order.assigned_rider_id === riderId) {
        // Idempotent duplicate accept by the winning rider.
        return {
          ok: true,
          data: {
            offer_id: offer.id,
            order_id: order.id,
            rider_id: riderId,
            status: 'ACCEPTED',
          },
        };
      }

      if (offer.status === 'EXPIRED') {
        return {
          ok: false,
          statusCode: 409,
          code: 'OFFER_EXPIRED',
          message: 'This offer has expired and can no longer be accepted',
        };
      }

      if (offer.status === 'PENDING' && offer.expires_at.getTime() <= dbNow.getTime()) {
        // Commit EXPIRED status and enqueue next dispatch round atomically.
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'EXPIRED', responded_at = $2
           WHERE id = $1`,
          [offer.id, dbNow],
        );
        if (order.status === 'READY' && order.assigned_rider_id === null) {
          await enqueueNextRound(
            client,
            order.id,
            order.restaurant_id,
            order.dispatch_round + 1,
            'OFFER_EXPIRED_ON_ACCEPT',
          );
        }
        return {
          ok: false,
          statusCode: 409,
          code: 'OFFER_EXPIRED',
          message: 'This offer has expired and can no longer be accepted',
        };
      }

      if (offer.status !== 'PENDING') {
        return {
          ok: false,
          statusCode: 409,
          code: 'OFFER_NOT_PENDING',
          message: `Offer cannot be accepted because its status is ${offer.status}`,
        };
      }

      if (order.status !== 'READY' || order.assigned_rider_id !== null) {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = $2
           WHERE id = $1`,
          [offer.id, dbNow],
        );
        return {
          ok: false,
          statusCode: 409,
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order is no longer available for assignment',
        };
      }

      if (rider.active_orders_count >= rider.capacity) {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = $2
           WHERE id = $1`,
          [offer.id, dbNow],
        );
        await enqueueNextRound(
          client,
          order.id,
          order.restaurant_id,
          order.dispatch_round + 1,
          'RIDER_CAPACITY_FULL',
        );
        return {
          ok: false,
          statusCode: 409,
          code: 'RIDER_CAPACITY_FULL',
          message: 'Rider has reached maximum active delivery capacity',
        };
      }

      // All invariants satisfied — commit assignment atomically.
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'ACCEPTED', responded_at = $2
         WHERE id = $1`,
        [offer.id, dbNow],
      );
      await client.query(
        `UPDATE orders
         SET assigned_rider_id = $2,
             assigned_at = $3,
             dispatch_status = 'ASSIGNED',
             next_retry_at = NULL,
             updated_at = $3
         WHERE id = $1`,
        [order.id, riderId, dbNow],
      );
      await client.query(
        `UPDATE riders
         SET active_orders_count = active_orders_count + 1
         WHERE id = $1`,
        [riderId],
      );
      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_user_id, reason)
         VALUES ($1, $2, $2, $3, 'Rider accepted offer')`,
        [order.id, order.status, actorUserId],
      );

      return {
        ok: true,
        data: {
          offer_id: offer.id,
          order_id: order.id,
          rider_id: riderId,
          status: 'ACCEPTED',
        },
      };
    }),
  );

  if (!outcome.ok) {
    throw new AppError(outcome.statusCode, outcome.code, outcome.message);
  }

  // After commit, notify any active SSE trackers that a rider was assigned (+ initial location/ETA).
  const trackingInfo = await pool.query<{
    status: string;
    delivery_lat: number | null;
    delivery_lng: number | null;
    restaurant_lat: number | null;
    restaurant_lng: number | null;
    rider_lat: number | null;
    rider_lng: number | null;
    rider_last_location_at: Date | null;
    db_now: Date;
  }>(
    `SELECT
       o.status,
       o.delivery_lat,
       o.delivery_lng,
       rt.lat AS restaurant_lat,
       rt.lng AS restaurant_lng,
       r.last_lat AS rider_lat,
       r.last_lng AS rider_lng,
       r.last_location_at AS rider_last_location_at,
       clock_timestamp() AS db_now
     FROM orders o
     LEFT JOIN restaurants rt ON rt.id = o.restaurant_id
     LEFT JOIN riders r ON r.id = o.assigned_rider_id
     WHERE o.id = $1`,
    [outcome.data.order_id],
  );

  if ((trackingInfo.rowCount ?? 0) > 0) {
    const info = trackingInfo.rows[0];
    const nowIso = info.db_now.toISOString();
    await publishTrackingEvent(outcome.data.order_id, 'order_status', {
      order_id: outcome.data.order_id,
      status: info.status,
      assigned_rider_id: outcome.data.rider_id,
      timestamp: nowIso,
    });
    if (info.rider_lat !== null && info.rider_lng !== null) {
      await publishTrackingEvent(outcome.data.order_id, 'rider_location', {
        order_id: outcome.data.order_id,
        rider_id: outcome.data.rider_id,
        lat: info.rider_lat,
        lng: info.rider_lng,
        location_updated_at: info.rider_last_location_at
          ? info.rider_last_location_at.toISOString()
          : null,
        timestamp: nowIso,
      });
      const eta = maybeComputeEtaUpdate({
        orderId: outcome.data.order_id,
        status: info.status,
        assignedRiderId: outcome.data.rider_id,
        riderLat: info.rider_lat,
        riderLng: info.rider_lng,
        riderLastLocationAt: info.rider_last_location_at,
        restaurantLat: info.restaurant_lat,
        restaurantLng: info.restaurant_lng,
        deliveryLat: info.delivery_lat,
        deliveryLng: info.delivery_lng,
        force: true,
        nowMs: info.db_now.getTime(),
      });
      if (eta) {
        await publishTrackingEvent(outcome.data.order_id, 'eta_update', eta);
      }
    }
  }

  return outcome.data;
}

/**
 * Reject a PENDING dispatch offer and atomically queue the next dispatch round.
 */
export async function rejectOffer(riderId: string, offerId: string) {
  const outcome = await withDeadlockRetry<
    | { ok: true; data: { offer_id: string; order_id: string; status: 'REJECTED' } }
    | { ok: false; statusCode: number; code: string; message: string }
  >(() =>
    withTransaction(async (client) => {
      const lookup = await client.query<{ order_id: string; rider_id: string }>(
        `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
        [offerId],
      );
      if (lookup.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'OFFER_NOT_FOUND',
          message: 'Dispatch offer not found',
        };
      }
      if (lookup.rows[0].rider_id !== riderId) {
        return {
          ok: false,
          statusCode: 403,
          code: 'FORBIDDEN',
          message: 'Offer does not belong to this rider',
        };
      }

      const orderRes = await client.query<{
        id: string;
        restaurant_id: string;
        status: string;
        assigned_rider_id: string | null;
        dispatch_round: number;
      }>(
        `SELECT id, restaurant_id, status, assigned_rider_id, dispatch_round
         FROM orders
         WHERE id = $1
         FOR UPDATE`,
        [lookup.rows[0].order_id],
      );
      if (orderRes.rowCount === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        };
      }
      const order = orderRes.rows[0];

      const offerRes = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM dispatch_offers WHERE id = $1 FOR UPDATE`,
        [offerId],
      );
      const offer = offerRes.rows[0];
      if (offer.status !== 'PENDING') {
        return {
          ok: false,
          statusCode: 409,
          code: 'OFFER_NOT_PENDING',
          message: `Offer cannot be rejected because its status is ${offer.status}`,
        };
      }

      await client.query(
        `UPDATE dispatch_offers
         SET status = 'REJECTED', responded_at = clock_timestamp()
         WHERE id = $1`,
        [offer.id],
      );

      if (order.status === 'READY' && order.assigned_rider_id === null) {
        await enqueueNextRound(
          client,
          order.id,
          order.restaurant_id,
          order.dispatch_round + 1,
          'OFFER_REJECTED',
        );
      }

      return {
        ok: true,
        data: { offer_id: offer.id, order_id: order.id, status: 'REJECTED' },
      };
    }),
  );

  if (!outcome.ok) {
    throw new AppError(outcome.statusCode, outcome.code, outcome.message);
  }
  return outcome.data;
}

/**
 * Expire overdue PENDING offers and enqueue the next dispatch round in the same transaction.
 */
export async function expireOverdueOffers(batchSize: number = 50): Promise<number> {
  const overdueRes = await pool.query<{ id: string; order_id: string }>(
    `SELECT id, order_id
     FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
     ORDER BY expires_at ASC
     LIMIT $1`,
    [batchSize],
  );

  let expiredCount = 0;

  for (const candidate of overdueRes.rows) {
    try {
      const didExpire = await withDeadlockRetry(() =>
        withTransaction(async (client) => {
          const orderRes = await client.query<{
            id: string;
            restaurant_id: string;
            status: string;
            assigned_rider_id: string | null;
            dispatch_round: number;
          }>(
            `SELECT id, restaurant_id, status, assigned_rider_id, dispatch_round
             FROM orders
             WHERE id = $1
             FOR UPDATE`,
            [candidate.order_id],
          );
          if (orderRes.rowCount === 0) return false;
          const order = orderRes.rows[0];

          const offerRes = await client.query<{
            id: string;
            status: string;
            is_expired: boolean;
          }>(
            `SELECT id, status, (expires_at <= clock_timestamp()) AS is_expired
             FROM dispatch_offers
             WHERE id = $1
             FOR UPDATE`,
            [candidate.id],
          );
          if (offerRes.rowCount === 0) return false;
          const offer = offerRes.rows[0];
          if (offer.status !== 'PENDING' || !offer.is_expired) return false;

          await client.query(
            `UPDATE dispatch_offers
             SET status = 'EXPIRED', responded_at = clock_timestamp()
             WHERE id = $1`,
            [offer.id],
          );

          if (order.status === 'READY' && order.assigned_rider_id === null) {
            await enqueueNextRound(
              client,
              order.id,
              order.restaurant_id,
              order.dispatch_round + 1,
              'OFFER_EXPIRED',
            );
          }

          return true;
        }),
      );
      if (didExpire) expiredCount += 1;
    } catch (err) {
      logger.error({ err, offerId: candidate.id }, 'Failed to expire overdue offer');
    }
  }

  return expiredCount;
}

/**
 * Safely re-enqueue due EXHAUSTED orders through the transactional PostgreSQL outbox.
 * Strictly respects next_retry_at <= clock_timestamp() so capacity-release events
 * can never bypass exponential backoff or burn retry attempts prematurely.
 * Marks obsolete prior-round PENDING outbox rows as FAILED (preserving history)
 * without touching Redis or holding locks across network calls.
 * Safe for multiple concurrent workers via FOR UPDATE OF o SKIP LOCKED and UNIQUE(order_id, dispatch_round).
 */
export async function retryExhaustedOrders(options?: {
  batchSize?: number;
  maxRetries?: number;
}): Promise<number> {
  if (!env.DISPATCH_EXHAUSTED_RETRY_ENABLED) {
    return 0;
  }
  const batchSize = Math.max(
    1,
    Math.min(options?.batchSize ?? env.DISPATCH_EXHAUSTED_RETRY_BATCH_SIZE, 100),
  );
  const maxRetries = options?.maxRetries ?? env.DISPATCH_EXHAUSTED_MAX_RETRIES;
  if (maxRetries <= 0) {
    return 0;
  }

  return withDeadlockRetry(() =>
    withTransaction(async (client) => {
      const res = await client.query<{ order_id: string }>(
        `WITH candidates AS (
           SELECT o.id, o.restaurant_id, o.dispatch_round, o.exhausted_retry_count
           FROM orders o
           WHERE o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.dispatch_status = 'EXHAUSTED'
             AND o.exhausted_retry_count < $1
             AND o.next_retry_at IS NOT NULL
             AND o.next_retry_at <= clock_timestamp()
             AND NOT EXISTS (
               SELECT 1 FROM dispatch_outbox ob
               WHERE ob.order_id = o.id
                 AND ob.dispatch_round > o.dispatch_round
                 AND ob.status = 'PENDING'
             )
             AND NOT EXISTS (
               SELECT 1 FROM dispatch_offers dof
               WHERE dof.order_id = o.id AND dof.status IN ('PENDING', 'ACCEPTED')
             )
           ORDER BY o.next_retry_at ASC, o.id ASC
           LIMIT $2
           FOR UPDATE OF o SKIP LOCKED
         ),
         bumped AS (
           UPDATE orders o
           SET dispatch_status = 'QUEUED',
               dispatch_round = o.dispatch_round + 1,
               exhausted_retry_count = o.exhausted_retry_count + 1,
               next_retry_at = NULL,
               updated_at = clock_timestamp()
           FROM candidates c
           WHERE o.id = c.id
           RETURNING o.id, o.restaurant_id, o.dispatch_round, o.exhausted_retry_count
         ),
         superseded AS (
           UPDATE dispatch_outbox ob
           SET status = 'FAILED',
               payload = ob.payload || jsonb_build_object('superseded_by_round', b.dispatch_round)
           FROM bumped b
           WHERE ob.order_id = b.id
             AND ob.dispatch_round < b.dispatch_round
             AND ob.status = 'PENDING'
         )
         INSERT INTO dispatch_outbox (order_id, dispatch_round, payload, status)
         SELECT
           b.id,
           b.dispatch_round,
           jsonb_build_object(
             'order_id', b.id,
             'restaurant_id', b.restaurant_id,
             'dispatch_round', b.dispatch_round,
             'exhausted_retry_count', b.exhausted_retry_count,
             'reason', 'EXHAUSTED_AUTO_RETRY'
           ),
           'PENDING'
         FROM bumped b
         ON CONFLICT (order_id, dispatch_round) DO NOTHING
         RETURNING order_id`,
        [maxRetries, batchSize],
      );

      const retriedCount = res.rowCount ?? 0;
      if (retriedCount > 0) {
        logger.info({ retriedCount }, 'Re-enqueued EXHAUSTED orders into dispatch outbox');
      }
      return retriedCount;
    }),
  );
}

/**
 * Relay pending rows from PostgreSQL dispatch_outbox to Redis Streams.
 * Uses FOR UPDATE SKIP LOCKED so multiple workers can relay safely in parallel.
 */
export async function relayPendingOutboxJobs(batchSize: number = 25): Promise<number> {
  await ensureRedisConnected(redis);
  const stream = dispatchStreamKey();

  return withTransaction(async (client) => {
    const rowsRes = await client.query<{
      id: string;
      order_id: string;
      dispatch_round: number;
      attempts: number;
    }>(
      `SELECT id, order_id, dispatch_round, attempts
       FROM dispatch_outbox
       WHERE status = 'PENDING'
       ORDER BY id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );

    if (rowsRes.rowCount === 0) return 0;

    let published = 0;
    for (const row of rowsRes.rows) {
      try {
        await redis.xadd(
          stream,
          '*',
          'order_id',
          row.order_id,
          'dispatch_round',
          String(row.dispatch_round),
          'outbox_id',
          row.id,
        );
        await client.query(
          `UPDATE dispatch_outbox
           SET status = 'PUBLISHED',
               attempts = attempts + 1,
               published_at = clock_timestamp()
           WHERE id = $1`,
          [row.id],
        );
        published += 1;
      } catch (err) {
        logger.error({ err, outboxId: row.id }, 'Failed to publish outbox job to Redis Stream');
        await client.query(
          `UPDATE dispatch_outbox
           SET attempts = attempts + 1
           WHERE id = $1`,
          [row.id],
        );
      }
    }

    return published;
  });
}
