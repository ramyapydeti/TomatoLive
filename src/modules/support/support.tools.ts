import { pool } from '../../config/db';
import { env } from '../../config/env';
import { AuthUser } from '../../common/middleware/auth';
import {
  buildSnapshotEta,
  getAuthorizedTrackingSnapshot,
} from '../tracking/tracking.service';

export type DelayReason =
  | 'NONE'
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'RIDER_TRAVEL_DELAY'
  | 'TRAFFIC_DELAY'
  | 'UNKNOWN_DELAY';

export interface CustomerOrderSummary {
  order_id: string;
  status: string;
  payment_status: string;
  total: number;
  assigned_rider_id: string | null;
  created_at: string;
  delivered_at: string | null;
  cancelled_at: string | null;
}

export interface OrderStatusDetails {
  order_id: string;
  status: string;
  payment_status: string;
  dispatch_status: string;
  total: number;
  restaurant_id: string;
  restaurant_name: string;
  assigned_rider_id: string | null;
  assigned_rider_name: string | null;
  assigned_rider_status: string | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  updated_at: string;
}

export interface RiderLocationDetails {
  order_id: string;
  assigned: boolean;
  available: boolean;
  reason?: string;
  rider_id?: string;
  lat?: number;
  lng?: number;
  last_location_at?: string | null;
  status?: string;
}

export interface OrderEtaDetails {
  order_id: string;
  available: boolean;
  reason?: string;
  distance_meters?: number;
  eta_seconds?: number;
  eta_minutes?: number;
  estimated_arrival_at?: string;
  method?: 'haversine_straight_line';
  timestamp?: string;
}

export interface OrderDelayDetails {
  order_id: string;
  status: string;
  appears_delayed: boolean;
  delay_reason: DelayReason;
  promised_delivery_time_available: false;
  elapsed_minutes: number | null;
  stage_elapsed_minutes: number | null;
  explanation: string;
  eta_minutes: number | null;
}

function assertCustomerUser(user: AuthUser): void {
  if (user.role !== 'CUSTOMER') {
    throw new Error('Support tools require an authenticated CUSTOMER context');
  }
}

function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function minutesSince(from: Date | null, nowMs: number): number | null {
  if (!from) return null;
  return Math.max(0, Math.round((nowMs - from.getTime()) / 60_000));
}

/**
 * Tool 1: Retrieve the authenticated customer's recent orders.
 * Authorization is enforced directly in SQL via user.actor_id.
 */
export async function toolGetCustomerOrders(
  user: AuthUser,
  limit: number = 5,
): Promise<CustomerOrderSummary[]> {
  assertCustomerUser(user);
  const safeLimit = Math.min(Math.max(limit, 1), 20);
  const res = await pool.query<{
    id: string;
    status: string;
    payment_status: string;
    total: number;
    assigned_rider_id: string | null;
    created_at: Date;
    delivered_at: Date | null;
    cancelled_at: Date | null;
  }>(
    `SELECT
       id, status, payment_status, total, assigned_rider_id,
       created_at, delivered_at, cancelled_at
     FROM orders
     WHERE customer_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [user.actor_id, safeLimit],
  );

  return res.rows.map((r) => ({
    order_id: r.id,
    status: r.status,
    payment_status: r.payment_status,
    total: r.total,
    assigned_rider_id: r.assigned_rider_id,
    created_at: r.created_at.toISOString(),
    delivered_at: toIso(r.delivered_at),
    cancelled_at: toIso(r.cancelled_at),
  }));
}

/**
 * Tool 2: Retrieve current status, restaurant, rider summary, and timestamps
 * for an order owned by the authenticated customer.
 */
export async function toolGetOrderStatus(
  user: AuthUser,
  orderId: string,
): Promise<OrderStatusDetails | null> {
  assertCustomerUser(user);
  const res = await pool.query<{
    id: string;
    status: string;
    payment_status: string;
    dispatch_status: string;
    total: number;
    restaurant_id: string;
    restaurant_name: string;
    assigned_rider_id: string | null;
    assigned_rider_name: string | null;
    assigned_rider_status: string | null;
    placed_at: Date;
    accepted_at: Date | null;
    ready_at: Date | null;
    assigned_at: Date | null;
    picked_up_at: Date | null;
    delivered_at: Date | null;
    cancelled_at: Date | null;
    updated_at: Date;
  }>(
    `SELECT
       o.id,
       o.status,
       o.payment_status,
       o.dispatch_status,
       o.total,
       o.restaurant_id,
       rest.name AS restaurant_name,
       o.assigned_rider_id,
       r.name AS assigned_rider_name,
       r.status AS assigned_rider_status,
       o.placed_at,
       o.accepted_at,
       o.ready_at,
       o.assigned_at,
       o.picked_up_at,
       o.delivered_at,
       o.cancelled_at,
       o.updated_at
     FROM orders o
     JOIN restaurants rest ON rest.id = o.restaurant_id
     LEFT JOIN riders r ON r.id = o.assigned_rider_id
     WHERE o.id = $1 AND o.customer_id = $2`,
    [orderId, user.actor_id],
  );

  if (res.rowCount === 0) {
    return null;
  }

  const row = res.rows[0];
  return {
    order_id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    dispatch_status: row.dispatch_status,
    total: row.total,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    assigned_rider_id: row.assigned_rider_id,
    assigned_rider_name: row.assigned_rider_name,
    assigned_rider_status: row.assigned_rider_status,
    placed_at: row.placed_at.toISOString(),
    accepted_at: toIso(row.accepted_at),
    ready_at: toIso(row.ready_at),
    assigned_at: toIso(row.assigned_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    cancelled_at: toIso(row.cancelled_at),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Tool 3: Retrieve latest rider location for an order owned by the authenticated customer.
 */
export async function toolGetRiderLocation(
  user: AuthUser,
  orderId: string,
): Promise<RiderLocationDetails | null> {
  assertCustomerUser(user);
  const res = await pool.query<{
    order_id: string;
    assigned_rider_id: string | null;
    rider_status: string | null;
    last_lat: number | null;
    last_lng: number | null;
    last_location_at: Date | null;
  }>(
    `SELECT
       o.id AS order_id,
       o.assigned_rider_id,
       r.status AS rider_status,
       r.last_lat,
       r.last_lng,
       r.last_location_at
     FROM orders o
     LEFT JOIN riders r ON r.id = o.assigned_rider_id
     WHERE o.id = $1 AND o.customer_id = $2`,
    [orderId, user.actor_id],
  );

  if (res.rowCount === 0) {
    return null;
  }

  const row = res.rows[0];
  if (!row.assigned_rider_id) {
    return {
      order_id: row.order_id,
      assigned: false,
      available: false,
      reason: 'NO_RIDER_ASSIGNED',
    };
  }

  if (row.last_lat === null || row.last_lng === null) {
    return {
      order_id: row.order_id,
      assigned: true,
      available: false,
      reason: 'LOCATION_UNAVAILABLE',
      rider_id: row.assigned_rider_id,
      status: row.rider_status ?? 'OFFLINE',
    };
  }

  return {
    order_id: row.order_id,
    assigned: true,
    available: true,
    rider_id: row.assigned_rider_id,
    lat: row.last_lat,
    lng: row.last_lng,
    last_location_at: toIso(row.last_location_at),
    status: row.rider_status ?? 'OFFLINE',
  };
}

/**
 * Tool 4: Retrieve ETA by reusing the existing Phase 5 tracking snapshot and ETA logic.
 */
export async function toolGetOrderEta(
  user: AuthUser,
  orderId: string,
): Promise<OrderEtaDetails | null> {
  assertCustomerUser(user);
  let snapshot;
  try {
    snapshot = await getAuthorizedTrackingSnapshot(user, orderId);
  } catch {
    return null;
  }

  if (snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED') {
    return {
      order_id: orderId,
      available: false,
      reason: `ORDER_${snapshot.status}`,
    };
  }

  if (!snapshot.assigned_rider_id) {
    return {
      order_id: orderId,
      available: false,
      reason: 'NO_RIDER_ASSIGNED',
    };
  }

  const eta = buildSnapshotEta(snapshot);
  if (!eta) {
    return {
      order_id: orderId,
      available: false,
      reason: 'COORDINATES_UNAVAILABLE',
    };
  }

  return {
    order_id: orderId,
    available: true,
    distance_meters: eta.distance_meters,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    estimated_arrival_at: eta.estimated_arrival_at,
    method: eta.method,
    timestamp: eta.timestamp,
  };
}

/**
 * Tool 5: Classify potential delay strictly from actual database timestamps.
 * Never claims an order is officially late since no promised SLA time is stored.
 */
export async function toolGetOrderDelayInformation(
  user: AuthUser,
  orderId: string,
  nowMs: number = Date.now(),
): Promise<OrderDelayDetails | null> {
  assertCustomerUser(user);
  const status = await toolGetOrderStatus(user, orderId);
  if (!status) {
    return null;
  }

  const eta = await toolGetOrderEta(user, orderId);
  const placedDate = new Date(status.placed_at);
  const elapsedMinutes = minutesSince(placedDate, nowMs);

  if (status.status === 'DELIVERED' || status.status === 'CANCELLED') {
    return {
      order_id: orderId,
      status: status.status,
      appears_delayed: false,
      delay_reason: 'NONE',
      promised_delivery_time_available: false,
      elapsed_minutes: elapsedMinutes,
      stage_elapsed_minutes: null,
      explanation: `Order is already ${status.status}. No promised delivery time is stored in the system.`,
      eta_minutes: null,
    };
  }

  if (status.status === 'ACCEPTED') {
    const prepMinutes = minutesSince(
      status.accepted_at ? new Date(status.accepted_at) : null,
      nowMs,
    );
    if (prepMinutes !== null && prepMinutes >= env.SUPPORT_PREP_DELAY_MINUTES) {
      return {
        order_id: orderId,
        status: status.status,
        appears_delayed: true,
        delay_reason: 'RESTAURANT_PREPARATION_DELAY',
        promised_delivery_time_available: false,
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: prepMinutes,
        explanation: `The order has been in ACCEPTED (preparation) status for ${prepMinutes} minutes (threshold: ${env.SUPPORT_PREP_DELAY_MINUTES} min). No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
        eta_minutes: null,
      };
    }
  }

  if (status.status === 'READY' && !status.assigned_rider_id) {
    const waitMinutes = minutesSince(
      status.ready_at ? new Date(status.ready_at) : null,
      nowMs,
    );
    if (waitMinutes !== null && waitMinutes >= env.SUPPORT_ASSIGNMENT_DELAY_MINUTES) {
      return {
        order_id: orderId,
        status: status.status,
        appears_delayed: true,
        delay_reason: 'RIDER_ASSIGNMENT_DELAY',
        promised_delivery_time_available: false,
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: waitMinutes,
        explanation: `The order has been READY for ${waitMinutes} minutes without an assigned rider (threshold: ${env.SUPPORT_ASSIGNMENT_DELAY_MINUTES} min). No promised delivery time is stored, so I cannot confirm whether it is officially late.`,
        eta_minutes: null,
      };
    }
  }

  if (status.status === 'PICKED_UP') {
    const travelMinutes = minutesSince(
      status.picked_up_at ? new Date(status.picked_up_at) : null,
      nowMs,
    );
    if (travelMinutes !== null && travelMinutes >= env.SUPPORT_TRAVEL_DELAY_MINUTES) {
      return {
        order_id: orderId,
        status: status.status,
        appears_delayed: true,
        delay_reason: 'RIDER_TRAVEL_DELAY',
        promised_delivery_time_available: false,
        elapsed_minutes: elapsedMinutes,
        stage_elapsed_minutes: travelMinutes,
        explanation: `The order has been in transit (PICKED_UP) for ${travelMinutes} minutes (threshold: ${env.SUPPORT_TRAVEL_DELAY_MINUTES} min). Live traffic data and promised delivery time are unavailable, so I cannot confirm whether traffic is the cause or whether it is officially late.`,
        eta_minutes: eta?.available ? (eta.eta_minutes ?? null) : null,
      };
    }
  }

  const combinedThreshold =
    env.SUPPORT_PREP_DELAY_MINUTES +
    env.SUPPORT_ASSIGNMENT_DELAY_MINUTES +
    env.SUPPORT_TRAVEL_DELAY_MINUTES;
  if (elapsedMinutes !== null && elapsedMinutes >= combinedThreshold) {
    return {
      order_id: orderId,
      status: status.status,
      appears_delayed: true,
      delay_reason: 'UNKNOWN_DELAY',
      promised_delivery_time_available: false,
      elapsed_minutes: elapsedMinutes,
      stage_elapsed_minutes: null,
      explanation: `The order was placed ${elapsedMinutes} minutes ago and is still ${status.status}. No specific stage bottleneck or promised delivery time is available.`,
      eta_minutes: eta?.available ? (eta.eta_minutes ?? null) : null,
    };
  }

  return {
    order_id: orderId,
    status: status.status,
    appears_delayed: false,
    delay_reason: 'NONE',
    promised_delivery_time_available: false,
    elapsed_minutes: elapsedMinutes,
    stage_elapsed_minutes: null,
    explanation: `No delay threshold has been exceeded based on available timestamps. Because the system does not store a promised delivery time, I cannot confirm whether the order is officially late.`,
    eta_minutes: eta?.available ? (eta.eta_minutes ?? null) : null,
  };
}
