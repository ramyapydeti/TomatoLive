import { pool } from '../../config/db';
import { env } from '../../config/env';

export type IntelligenceDelayReason =
  | 'NONE'
  | 'PAYMENT_CONFIRMATION_DELAY'
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'DISPATCH_RETRY_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_PICKUP_DELAY'
  | 'RIDER_TRAVEL_DELAY'
  | 'UNKNOWN';

export type DelayConfidence = 'HIGH' | 'MEDIUM' | 'LOW';

export interface DelayThresholds {
  paymentDelayMinutes: number;
  prepDelayMinutes: number;
  assignmentDelayMinutes: number;
  pickupDelayMinutes: number;
  travelDelayMinutes: number;
  staleGpsWarningSeconds: number;
}

export function getConfiguredDelayThresholds(): DelayThresholds {
  return {
    paymentDelayMinutes: env.SUPPORT_PAYMENT_DELAY_MINUTES,
    prepDelayMinutes: env.SUPPORT_PREP_DELAY_MINUTES,
    assignmentDelayMinutes: env.SUPPORT_ASSIGNMENT_DELAY_MINUTES,
    pickupDelayMinutes: env.SUPPORT_PICKUP_DELAY_MINUTES,
    travelDelayMinutes: env.SUPPORT_TRAVEL_DELAY_MINUTES,
    staleGpsWarningSeconds: env.SUPPORT_STALE_GPS_WARNING_SECONDS,
  };
}

export interface DelayClassificationInput {
  order_id: string;
  status: string;
  payment_status: string;
  payment_record_status: string | null;
  dispatch_status: string;
  dispatch_round: number;
  exhausted_retry_count: number;
  next_retry_at: Date | string | null;
  assigned_rider_id: string | null;
  rider_last_location_at: Date | string | null;
  latest_decision_reason: string | null;
  placed_at: Date | string | null;
  accepted_at: Date | string | null;
  ready_at: Date | string | null;
  assigned_at: Date | string | null;
  picked_up_at: Date | string | null;
}

export interface DelayClassification {
  order_id: string;
  status: string;
  appears_delayed: boolean;
  reason: IntelligenceDelayReason;
  confidence: DelayConfidence;
  elapsed_minutes: number | null;
  stage_elapsed_minutes: number | null;
  location_stale: boolean;
  location_age_seconds: number | null;
  promised_delivery_time_available: false;
  /** Factual observations safe for customers (no retry counts, scores, or rejection details). */
  customer_evidence: string[];
  /** Full operational observations reserved strictly for admin diagnostics. */
  internal_evidence: string[];
  /** Customer-safe summary string that never asserts official SLA lateness or traffic. */
  customer_explanation: string;
}

const NO_RIDER_DECISION_REASONS = new Set([
  'NO_RIDERS_IN_RADIUS',
  'ALL_CANDIDATES_EXCLUDED',
  'ALL_CANDIDATES_FAILED_REVALIDATION',
]);

function parseTimestampMs(value: Date | string | null): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compute elapsed whole minutes only when timestamp exists and is NOT in the future.
 * Returns null for missing, invalid, or future-skewed timestamps so callers never
 * fabricate negative durations or false delay classifications.
 */
function elapsedMinutesChecked(from: Date | string | null, nowMs: number): number | null {
  const fromMs = parseTimestampMs(from);
  if (fromMs === null || fromMs > nowMs) return null;
  return Math.floor((nowMs - fromMs) / 60_000);
}

function elapsedSecondsChecked(from: Date | string | null, nowMs: number): number | null {
  const fromMs = parseTimestampMs(from);
  if (fromMs === null || fromMs > nowMs) return null;
  return Math.floor((nowMs - fromMs) / 1000);
}

/**
 * Pure, deterministic delay intelligence classifier backed solely by database evidence.
 *
 * Precedence:
 *   1. Terminal orders (DELIVERED / CANCELLED) -> NONE (HIGH)
 *   2. PLACED + unpaid (orders.payment_status = 'PENDING' and verified payments row not PAID/REFUND_REQUIRED)
 *      >= paymentDelayMinutes -> PAYMENT_CONFIRMATION_DELAY (HIGH)
 *   3. ACCEPTED + accepted_at >= prepDelayMinutes -> RESTAURANT_PREPARATION_DELAY (HIGH)
 *   4. READY + unassigned:
 *      - dispatch_status = 'EXHAUSTED' + exhausted_retry_count > 0 + next_retry_at IS NOT NULL
 *        -> DISPATCH_RETRY_DELAY (HIGH)
 *      - dispatch_status = 'EXHAUSTED' -> NO_RIDER_AVAILABLE (HIGH if decision confirms, else MEDIUM)
 *      - ready_at >= assignmentDelayMinutes -> RIDER_ASSIGNMENT_DELAY (MEDIUM)
 *   5. READY + assigned + assigned_at >= pickupDelayMinutes -> RIDER_PICKUP_DELAY (HIGH)
 *   6. PICKED_UP + picked_up_at >= travelDelayMinutes -> RIDER_TRAVEL_DELAY (MEDIUM)
 *   7. Fallback: placed_at >= combinedThreshold -> UNKNOWN (LOW)
 *   8. Otherwise -> NONE (HIGH)
 *
 * Stale GPS is reported as a secondary flag (`location_stale`) and never masks pickup/travel delay.
 */
export function classifyOrderDelay(
  input: DelayClassificationInput,
  options?: {
    thresholds?: Partial<DelayThresholds>;
    nowMs?: number;
  },
): DelayClassification {
  const thresholds: DelayThresholds = {
    ...getConfiguredDelayThresholds(),
    ...options?.thresholds,
  };
  const nowMs = options?.nowMs ?? Date.now();
  const elapsedMinutes = elapsedMinutesChecked(input.placed_at, nowMs);

  const isTerminal = input.status === 'DELIVERED' || input.status === 'CANCELLED';
  if (isTerminal) {
    return {
      order_id: input.order_id,
      status: input.status,
      appears_delayed: false,
      reason: 'NONE',
      confidence: 'HIGH',
      elapsed_minutes: elapsedMinutes,
      stage_elapsed_minutes: null,
      location_stale: false,
      location_age_seconds: null,
      promised_delivery_time_available: false,
      customer_evidence: [`Order status is ${input.status}.`],
      internal_evidence: [`terminal_status=${input.status}`],
      customer_explanation: `Order is already ${input.status}. No promised delivery time is stored in the system.`,
    };
  }

  // Secondary telemetry warning (never masks primary pickup or travel delay)
  let locationStale = false;
  let locationAgeSeconds: number | null = null;
  if (
    input.assigned_rider_id &&
    (input.status === 'READY' || input.status === 'PICKED_UP')
  ) {
    locationAgeSeconds = elapsedSecondsChecked(input.rider_last_location_at, nowMs);
    if (
      input.rider_last_location_at === null ||
      (locationAgeSeconds !== null && locationAgeSeconds > thresholds.staleGpsWarningSeconds)
    ) {
      locationStale = true;
    }
  }

  const staleCustomerNote = locationStale
    ? locationAgeSeconds !== null
      ? ` Rider location has not updated for ${locationAgeSeconds} seconds.`
      : ' Rider location is currently unavailable.'
    : '';
  const staleInternalNote = locationStale
    ? `rider_location_stale=true;location_age_seconds=${locationAgeSeconds ?? 'null'}`
    : 'rider_location_stale=false';

  // 1. Payment confirmation delay (verified against both order and payment record)
  const effectivePaymentStatus = input.payment_record_status ?? input.payment_status;
  if (
    input.status === 'PLACED' &&
    input.payment_status === 'PENDING' &&
    effectivePaymentStatus === 'PENDING'
  ) {
    if (elapsedMinutes !== null && elapsedMinutes >= thresholds.paymentDelayMinutes) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'PAYMENT_CONFIRMATION_DELAY',
        confidence: 'HIGH',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: elapsedMinutes,
        location_stale: false,
        location_age_seconds: null,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is PLACED with payment status PENDING.`,
          `Elapsed time since placement: ${elapsedMinutes} min (threshold: ${thresholds.paymentDelayMinutes} min).`,
        ],
        internal_evidence: [
          `status=PLACED`,
          `order_payment_status=${input.payment_status}`,
          `payment_record_status=${input.payment_record_status ?? 'none'}`,
          `elapsed_minutes=${elapsedMinutes}`,
        ],
        customer_explanation: `Payment confirmation for this order has been pending for ${elapsedMinutes} minutes (threshold: ${thresholds.paymentDelayMinutes} min). No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }
  }

  // 2. Restaurant preparation delay
  if (input.status === 'ACCEPTED') {
    const prepMinutes = elapsedMinutesChecked(input.accepted_at, nowMs);
    if (prepMinutes !== null && prepMinutes >= thresholds.prepDelayMinutes) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'RESTAURANT_PREPARATION_DELAY',
        confidence: 'HIGH',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: prepMinutes,
        location_stale: false,
        location_age_seconds: null,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is ACCEPTED (restaurant preparation stage).`,
          `Time in preparation: ${prepMinutes} min (threshold: ${thresholds.prepDelayMinutes} min).`,
        ],
        internal_evidence: [
          `status=ACCEPTED`,
          `stage_elapsed_minutes=${prepMinutes}`,
          `threshold_minutes=${thresholds.prepDelayMinutes}`,
        ],
        customer_explanation: `The order has been in ACCEPTED (preparation) status for ${prepMinutes} minutes (threshold: ${thresholds.prepDelayMinutes} min). No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }
  }

  // 3. READY + unassigned rider (exhaustion / retry / generic assignment wait)
  if (input.status === 'READY' && !input.assigned_rider_id) {
    const waitMinutes = elapsedMinutesChecked(input.ready_at, nowMs);
    const hasPendingRetry =
      input.dispatch_status === 'EXHAUSTED' &&
      input.exhausted_retry_count > 0 &&
      input.next_retry_at !== null;

    if (hasPendingRetry) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'DISPATCH_RETRY_DELAY',
        confidence: 'HIGH',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: waitMinutes,
        location_stale: false,
        location_age_seconds: null,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is READY and currently awaiting a delivery rider.`,
          `Dispatch is retrying automatically after an earlier attempt found no available rider.`,
          ...(waitMinutes !== null ? [`Time waiting since READY: ${waitMinutes} min.`] : []),
        ],
        internal_evidence: [
          `status=READY`,
          `dispatch_status=${input.dispatch_status}`,
          `exhausted_retry_count=${input.exhausted_retry_count}`,
          `has_next_retry_at=true`,
          `latest_decision_reason=${input.latest_decision_reason ?? 'none'}`,
          `stage_elapsed_minutes=${waitMinutes ?? 'null'}`,
        ],
        customer_explanation: `The order is READY and our system is retrying rider assignment because no eligible rider was available in an earlier attempt${waitMinutes !== null ? ` (waiting ${waitMinutes} min)` : ''}. No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }

    if (input.dispatch_status === 'EXHAUSTED') {
      const hasDecisionEvidence =
        input.latest_decision_reason !== null &&
        NO_RIDER_DECISION_REASONS.has(input.latest_decision_reason);
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'NO_RIDER_AVAILABLE',
        confidence: hasDecisionEvidence ? 'HIGH' : 'MEDIUM',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: waitMinutes,
        location_stale: false,
        location_age_seconds: null,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is READY and no eligible delivery rider is currently available.`,
          ...(waitMinutes !== null ? [`Time waiting since READY: ${waitMinutes} min.`] : []),
        ],
        internal_evidence: [
          `status=READY`,
          `dispatch_status=EXHAUSTED`,
          `exhausted_retry_count=${input.exhausted_retry_count}`,
          `has_next_retry_at=${input.next_retry_at !== null}`,
          `latest_decision_reason=${input.latest_decision_reason ?? 'none'}`,
          `stage_elapsed_minutes=${waitMinutes ?? 'null'}`,
        ],
        customer_explanation: `The order is READY, but no eligible delivery rider was available during the latest assignment attempt${waitMinutes !== null ? ` (waiting ${waitMinutes} min)` : ''}. No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }

    if (waitMinutes !== null && waitMinutes >= thresholds.assignmentDelayMinutes) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'RIDER_ASSIGNMENT_DELAY',
        confidence: 'MEDIUM',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: waitMinutes,
        location_stale: false,
        location_age_seconds: null,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is READY without an assigned rider.`,
          `Time waiting since READY: ${waitMinutes} min (threshold: ${thresholds.assignmentDelayMinutes} min).`,
        ],
        internal_evidence: [
          `status=READY`,
          `dispatch_status=${input.dispatch_status}`,
          `exhausted_retry_count=${input.exhausted_retry_count}`,
          `stage_elapsed_minutes=${waitMinutes}`,
        ],
        customer_explanation: `The order has been READY for ${waitMinutes} minutes without an assigned rider (threshold: ${thresholds.assignmentDelayMinutes} min). No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }
  }

  // 4. READY + assigned rider awaiting pickup
  if (input.status === 'READY' && input.assigned_rider_id) {
    const pickupWaitMinutes = elapsedMinutesChecked(input.assigned_at, nowMs);
    if (pickupWaitMinutes !== null && pickupWaitMinutes >= thresholds.pickupDelayMinutes) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'RIDER_PICKUP_DELAY',
        confidence: 'HIGH',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: pickupWaitMinutes,
        location_stale: locationStale,
        location_age_seconds: locationAgeSeconds,
        promised_delivery_time_available: false,
        customer_evidence: [
          `A rider is assigned, and the order is still READY for pickup.`,
          `Time since rider assignment: ${pickupWaitMinutes} min (threshold: ${thresholds.pickupDelayMinutes} min).`,
          ...(locationStale ? ['Recent rider location updates are stale or unavailable.'] : []),
        ],
        internal_evidence: [
          `status=READY`,
          `assigned_at_elapsed_minutes=${pickupWaitMinutes}`,
          `threshold_minutes=${thresholds.pickupDelayMinutes}`,
          staleInternalNote,
        ],
        customer_explanation: `A rider was assigned ${pickupWaitMinutes} minutes ago, and the order has not yet been picked up (threshold: ${thresholds.pickupDelayMinutes} min).${staleCustomerNote} No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
      };
    }
  }

  // 5. PICKED_UP travel delay
  if (input.status === 'PICKED_UP') {
    const travelMinutes = elapsedMinutesChecked(input.picked_up_at, nowMs);
    if (travelMinutes !== null && travelMinutes >= thresholds.travelDelayMinutes) {
      return {
        order_id: input.order_id,
        status: input.status,
        appears_delayed: true,
        reason: 'RIDER_TRAVEL_DELAY',
        confidence: 'MEDIUM',
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: travelMinutes,
        location_stale: locationStale,
        location_age_seconds: locationAgeSeconds,
        promised_delivery_time_available: false,
        customer_evidence: [
          `Order is PICKED_UP (in transit).`,
          `Time in transit: ${travelMinutes} min (threshold: ${thresholds.travelDelayMinutes} min).`,
          ...(locationStale ? ['Recent rider location updates are stale or unavailable.'] : []),
        ],
        internal_evidence: [
          `status=PICKED_UP`,
          `stage_elapsed_minutes=${travelMinutes}`,
          `threshold_minutes=${thresholds.travelDelayMinutes}`,
          staleInternalNote,
        ],
        customer_explanation: `The order has been in transit (PICKED_UP) for ${travelMinutes} minutes (threshold: ${thresholds.travelDelayMinutes} min).${staleCustomerNote} Live traffic data and promised delivery time are unavailable, so I cannot confirm the exact cause or whether it is officially late.`,
      };
    }
  }

  // 6. Fallback for long-running orders with missing/inconsistent stage timestamps
  const combinedThreshold =
    thresholds.prepDelayMinutes +
    thresholds.assignmentDelayMinutes +
    thresholds.pickupDelayMinutes +
    thresholds.travelDelayMinutes;
  if (elapsedMinutes !== null && elapsedMinutes >= combinedThreshold) {
    return {
      order_id: input.order_id,
      status: input.status,
      appears_delayed: true,
      reason: 'UNKNOWN',
      confidence: 'LOW',
      elapsed_minutes: elapsedMinutes,
      stage_elapsed_minutes: null,
      location_stale: locationStale,
      location_age_seconds: locationAgeSeconds,
      promised_delivery_time_available: false,
      customer_evidence: [
        `Order was placed ${elapsedMinutes} minutes ago and is still ${input.status}.`,
        ...(locationStale ? ['Recent rider location updates are stale or unavailable.'] : []),
      ],
      internal_evidence: [
        `status=${input.status}`,
        `elapsed_minutes=${elapsedMinutes}`,
        `combined_threshold=${combinedThreshold}`,
        staleInternalNote,
      ],
      customer_explanation: `The order was placed ${elapsedMinutes} minutes ago and is still ${input.status}.${staleCustomerNote} No specific stage bottleneck or promised delivery time is available.`,
    };
  }

  return {
    order_id: input.order_id,
    status: input.status,
    appears_delayed: false,
    reason: 'NONE',
    confidence: 'HIGH',
    elapsed_minutes: elapsedMinutes,
    stage_elapsed_minutes: null,
    location_stale: locationStale,
    location_age_seconds: locationAgeSeconds,
    promised_delivery_time_available: false,
    customer_evidence: [
      `Order is ${input.status} and within configured stage thresholds.`,
      ...(locationStale ? ['Recent rider location updates are stale or unavailable.'] : []),
    ],
    internal_evidence: [
      `status=${input.status}`,
      `elapsed_minutes=${elapsedMinutes ?? 'null'}`,
      staleInternalNote,
    ],
    customer_explanation: `No delay threshold has been exceeded based on available timestamps.${staleCustomerNote} Because the system does not store a promised delivery time, I cannot confirm whether the order is officially late.`,
  };
}

/**
 * Fetch delay intelligence for one customer-owned order using PostgreSQL clock_timestamp().
 * Enforces customer ownership directly in SQL.
 */
export async function getCustomerOrderDelayIntelligence(
  customerId: string,
  orderId: string,
): Promise<DelayClassification | null> {
  const res = await pool.query<DelayClassificationInput & { db_now: Date }>(
    `SELECT
       o.id AS order_id,
       o.status,
       o.payment_status,
       p.status AS payment_record_status,
       o.dispatch_status,
       o.dispatch_round,
       o.exhausted_retry_count,
       o.next_retry_at,
       o.assigned_rider_id,
       r.last_location_at AS rider_last_location_at,
       d.decision_reason AS latest_decision_reason,
       o.placed_at,
       o.accepted_at,
       o.ready_at,
       o.assigned_at,
       o.picked_up_at,
       clock_timestamp() AS db_now
     FROM orders o
     LEFT JOIN payments p ON p.order_id = o.id
     LEFT JOIN riders r ON r.id = o.assigned_rider_id
     LEFT JOIN LATERAL (
       SELECT dd.decision_reason
       FROM dispatch_decisions dd
       WHERE dd.order_id = o.id
       ORDER BY dd.dispatch_round DESC
       LIMIT 1
     ) d ON TRUE
     WHERE o.id = $1
       AND o.customer_id = $2`,
    [orderId, customerId],
  );

  if (res.rowCount === 0) {
    return null;
  }

  const row = res.rows[0];
  return classifyOrderDelay(row, { nowMs: row.db_now.getTime() });
}

export interface AdminDelayIntelligenceSummary {
  window_hours: number;
  generated_at: string;
  active_by_reason: Array<{
    reason: IntelligenceDelayReason;
    confidence: DelayConfidence;
    count: number;
  }>;
  stage_averages_minutes: {
    placed_to_accepted: number | null;
    accepted_to_ready: number | null;
    ready_to_assigned: number | null;
    assigned_to_picked_up: number | null;
    picked_up_to_delivered: number | null;
  };
  awaiting_rider_assignment: {
    count: number;
    oldest_wait_minutes: number | null;
  };
  dispatch_exhaustion: {
    active_exhausted_count: number;
    repeated_retry_count: number;
    terminal_exhausted_count: number;
  };
  stale_rider_location: {
    assigned_active_orders: number;
    stale_count: number;
    stale_rate: number | null;
  };
}

function roundNullable(val: number | string | null): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Compute aggregate delay intelligence directly in PostgreSQL without loading
 * raw order collections into Node.js. Uses the EXACT same classification rules
 * and configured thresholds as classifyOrderDelay().
 */
export async function getAdminDelayIntelligence(
  windowHours: number = 24,
): Promise<AdminDelayIntelligenceSummary> {
  const safeWindowHours = Math.max(1, Math.min(Math.floor(windowHours), 168));
  const t = getConfiguredDelayThresholds();
  const combinedThreshold =
    t.prepDelayMinutes +
    t.assignmentDelayMinutes +
    t.pickupDelayMinutes +
    t.travelDelayMinutes;

  // Query 1: Active orders grouped by primary delay reason & confidence + exhaustion + stale GPS
  const activeRes = await pool.query<{
    reason: IntelligenceDelayReason;
    confidence: DelayConfidence;
    cnt: number;
  }>(
    `WITH classified AS (
       SELECT
         o.id,
         CASE
           WHEN o.status = 'PLACED'
             AND o.payment_status = 'PENDING'
             AND COALESCE(p.status, o.payment_status) = 'PENDING'
             AND o.placed_at IS NOT NULL
             AND o.placed_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.placed_at)) / 60 >= $1
             THEN 'PAYMENT_CONFIRMATION_DELAY'
           WHEN o.status = 'ACCEPTED'
             AND o.accepted_at IS NOT NULL
             AND o.accepted_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.accepted_at)) / 60 >= $2
             THEN 'RESTAURANT_PREPARATION_DELAY'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.dispatch_status = 'EXHAUSTED'
             AND o.exhausted_retry_count > 0
             AND o.next_retry_at IS NOT NULL
             THEN 'DISPATCH_RETRY_DELAY'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.dispatch_status = 'EXHAUSTED'
             THEN 'NO_RIDER_AVAILABLE'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.ready_at IS NOT NULL
             AND o.ready_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.ready_at)) / 60 >= $3
             THEN 'RIDER_ASSIGNMENT_DELAY'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NOT NULL
             AND o.assigned_at IS NOT NULL
             AND o.assigned_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.assigned_at)) / 60 >= $4
             THEN 'RIDER_PICKUP_DELAY'
           WHEN o.status = 'PICKED_UP'
             AND o.picked_up_at IS NOT NULL
             AND o.picked_up_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.picked_up_at)) / 60 >= $5
             THEN 'RIDER_TRAVEL_DELAY'
           WHEN o.placed_at IS NOT NULL
             AND o.placed_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.placed_at)) / 60 >= $6
             THEN 'UNKNOWN'
           ELSE 'NONE'
         END AS reason,
         CASE
           WHEN o.status = 'PLACED'
             AND o.payment_status = 'PENDING'
             AND COALESCE(p.status, o.payment_status) = 'PENDING'
             AND o.placed_at IS NOT NULL
             AND o.placed_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.placed_at)) / 60 >= $1
             THEN 'HIGH'
           WHEN o.status = 'ACCEPTED'
             AND o.accepted_at IS NOT NULL
             AND o.accepted_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.accepted_at)) / 60 >= $2
             THEN 'HIGH'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.dispatch_status = 'EXHAUSTED'
             AND o.exhausted_retry_count > 0
             AND o.next_retry_at IS NOT NULL
             THEN 'HIGH'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.dispatch_status = 'EXHAUSTED'
             THEN CASE
               WHEN d.decision_reason IN ('NO_RIDERS_IN_RADIUS', 'ALL_CANDIDATES_EXCLUDED', 'ALL_CANDIDATES_FAILED_REVALIDATION')
                 THEN 'HIGH'
               ELSE 'MEDIUM'
             END
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NULL
             AND o.ready_at IS NOT NULL
             AND o.ready_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.ready_at)) / 60 >= $3
             THEN 'MEDIUM'
           WHEN o.status = 'READY'
             AND o.assigned_rider_id IS NOT NULL
             AND o.assigned_at IS NOT NULL
             AND o.assigned_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.assigned_at)) / 60 >= $4
             THEN 'HIGH'
           WHEN o.status = 'PICKED_UP'
             AND o.picked_up_at IS NOT NULL
             AND o.picked_up_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.picked_up_at)) / 60 >= $5
             THEN 'MEDIUM'
           WHEN o.placed_at IS NOT NULL
             AND o.placed_at <= clock_timestamp()
             AND EXTRACT(EPOCH FROM (clock_timestamp() - o.placed_at)) / 60 >= $6
             THEN 'LOW'
           ELSE 'HIGH'
         END AS confidence
       FROM orders o
       LEFT JOIN payments p ON p.order_id = o.id
       LEFT JOIN LATERAL (
         SELECT dd.decision_reason
         FROM dispatch_decisions dd
         WHERE dd.order_id = o.id
         ORDER BY dd.dispatch_round DESC
         LIMIT 1
       ) d ON TRUE
       WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')
     )
     SELECT reason, confidence, COUNT(*)::int AS cnt
     FROM classified
     GROUP BY reason, confidence
     ORDER BY cnt DESC, reason ASC, confidence ASC`,
    [
      t.paymentDelayMinutes,
      t.prepDelayMinutes,
      t.assignmentDelayMinutes,
      t.pickupDelayMinutes,
      t.travelDelayMinutes,
      combinedThreshold,
    ],
  );

  // Query 2: Operational active counters + bounded window stage-duration averages
  const [opsRes, stageRes] = await Promise.all([
    pool.query<{
      awaiting_count: number;
      oldest_wait_minutes: number | null;
      active_exhausted_count: number;
      repeated_retry_count: number;
      terminal_exhausted_count: number;
      assigned_active_orders: number;
      stale_count: number;
      db_now: Date;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL)::int AS awaiting_count,
         MAX(
           CASE
             WHEN o.status = 'READY' AND o.assigned_rider_id IS NULL
               AND o.ready_at IS NOT NULL AND o.ready_at <= clock_timestamp()
               THEN EXTRACT(EPOCH FROM (clock_timestamp() - o.ready_at)) / 60
             ELSE NULL
           END
         ) AS oldest_wait_minutes,
         COUNT(*) FILTER (WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL AND o.dispatch_status = 'EXHAUSTED')::int AS active_exhausted_count,
         COUNT(*) FILTER (WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL AND o.exhausted_retry_count > 0)::int AS repeated_retry_count,
         COUNT(*) FILTER (WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL AND o.dispatch_status = 'EXHAUSTED' AND o.next_retry_at IS NULL)::int AS terminal_exhausted_count,
         COUNT(*) FILTER (WHERE o.status IN ('READY', 'PICKED_UP') AND o.assigned_rider_id IS NOT NULL)::int AS assigned_active_orders,
         COUNT(*) FILTER (
           WHERE o.status IN ('READY', 'PICKED_UP')
             AND o.assigned_rider_id IS NOT NULL
             AND (
               r.last_location_at IS NULL
               OR (r.last_location_at <= clock_timestamp()
                 AND EXTRACT(EPOCH FROM (clock_timestamp() - r.last_location_at)) > $1)
             )
         )::int AS stale_count,
         clock_timestamp() AS db_now
       FROM orders o
       LEFT JOIN riders r ON r.id = o.assigned_rider_id
       WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')`,
      [t.staleGpsWarningSeconds],
    ),
    pool.query<{
      placed_to_accepted: number | null;
      accepted_to_ready: number | null;
      ready_to_assigned: number | null;
      assigned_to_picked_up: number | null;
      picked_up_to_delivered: number | null;
    }>(
      `SELECT
         AVG(EXTRACT(EPOCH FROM (accepted_at - placed_at)) / 60)
           FILTER (WHERE accepted_at IS NOT NULL AND placed_at IS NOT NULL AND accepted_at >= placed_at) AS placed_to_accepted,
         AVG(EXTRACT(EPOCH FROM (ready_at - accepted_at)) / 60)
           FILTER (WHERE ready_at IS NOT NULL AND accepted_at IS NOT NULL AND ready_at >= accepted_at) AS accepted_to_ready,
         AVG(EXTRACT(EPOCH FROM (assigned_at - ready_at)) / 60)
           FILTER (WHERE assigned_at IS NOT NULL AND ready_at IS NOT NULL AND assigned_at >= ready_at) AS ready_to_assigned,
         AVG(EXTRACT(EPOCH FROM (picked_up_at - assigned_at)) / 60)
           FILTER (WHERE picked_up_at IS NOT NULL AND assigned_at IS NOT NULL AND picked_up_at >= assigned_at) AS assigned_to_picked_up,
         AVG(EXTRACT(EPOCH FROM (delivered_at - picked_up_at)) / 60)
           FILTER (WHERE delivered_at IS NOT NULL AND picked_up_at IS NOT NULL AND delivered_at >= picked_up_at) AS picked_up_to_delivered
       FROM orders
       WHERE placed_at >= clock_timestamp() - make_interval(hours => $1)`,
      [safeWindowHours],
    ),
  ]);

  const ops = opsRes.rows[0];
  const stg = stageRes.rows[0];
  const assignedActive = ops?.assigned_active_orders ?? 0;
  const staleCount = ops?.stale_count ?? 0;

  return {
    window_hours: safeWindowHours,
    generated_at: (ops?.db_now ?? new Date()).toISOString(),
    active_by_reason: activeRes.rows.map((r) => ({
      reason: r.reason,
      confidence: r.confidence,
      count: r.cnt,
    })),
    stage_averages_minutes: {
      placed_to_accepted: roundNullable(stg?.placed_to_accepted ?? null),
      accepted_to_ready: roundNullable(stg?.accepted_to_ready ?? null),
      ready_to_assigned: roundNullable(stg?.ready_to_assigned ?? null),
      assigned_to_picked_up: roundNullable(stg?.assigned_to_picked_up ?? null),
      picked_up_to_delivered: roundNullable(stg?.picked_up_to_delivered ?? null),
    },
    awaiting_rider_assignment: {
      count: ops?.awaiting_count ?? 0,
      oldest_wait_minutes: roundNullable(ops?.oldest_wait_minutes ?? null),
    },
    dispatch_exhaustion: {
      active_exhausted_count: ops?.active_exhausted_count ?? 0,
      repeated_retry_count: ops?.repeated_retry_count ?? 0,
      terminal_exhausted_count: ops?.terminal_exhausted_count ?? 0,
    },
    stale_rider_location: {
      assigned_active_orders: assignedActive,
      stale_count: staleCount,
      stale_rate:
        assignedActive > 0
          ? Math.round((staleCount / assignedActive) * 10000) / 10000
          : null,
    },
  };
}
