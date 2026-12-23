import { env } from '../../config/env';
import {
  estimateEta,
  estimateTwoLegEta,
  EtaEstimate,
  isValidCoordinates,
} from '../../common/utils/geo';

export type EtaUnavailableReason =
  | 'ORDER_DELIVERED'
  | 'ORDER_CANCELLED'
  | 'NO_RIDER_ASSIGNED'
  | 'ORDER_NOT_READY'
  | 'LOCATION_UNAVAILABLE'
  | 'LOCATION_STALE'
  | 'COORDINATES_UNAVAILABLE'
  | 'INVALID_COORDINATES';

export interface OrderEtaInput {
  order_id: string;
  status: string;
  assigned_rider_id: string | null;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_last_location_at: Date | string | null;
  restaurant_lat: number | null;
  restaurant_lng: number | null;
  delivery_lat: number | null;
  delivery_lng: number | null;
}

export type OrderEtaEvaluation =
  | {
      available: true;
      eta: EtaEstimate;
      location_age_seconds: number | null;
    }
  | {
      available: false;
      reason: EtaUnavailableReason;
      location_age_seconds: number | null;
    };

function parseTimestampMs(value: Date | string | null): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Single unified ETA policy shared across:
 *   1. Initial SSE tracking snapshot (GET /api/orders/:id/track)
 *   2. Subsequent live SSE eta_update pushes (offer accept & rider GPS updates)
 *   3. Customer support ETA tool (POST /api/support/ask & /api/support/chat)
 *
 * Rules:
 *   - Terminal orders (DELIVERED / CANCELLED) -> unavailable
 *   - Unassigned orders -> unavailable (NO_RIDER_ASSIGNED)
 *   - PLACED / ACCEPTED orders -> unavailable (ORDER_NOT_READY)
 *   - Missing rider coords or missing/invalid/future timestamp -> unavailable (LOCATION_UNAVAILABLE)
 *   - Invalid rider/restaurant/delivery coords -> unavailable (INVALID_COORDINATES)
 *   - Stale rider GPS (> staleGpsWarningSeconds vs PostgreSQL nowMs) -> unavailable (LOCATION_STALE)
 *   - READY + assigned rider -> two-leg straight-line (rider -> restaurant -> customer)
 *   - PICKED_UP -> single-leg straight-line (rider -> customer)
 *
 * Does not claim road-routing or live-traffic accuracy.
 */
export function evaluateOrderEta(
  input: OrderEtaInput,
  options?: {
    avgSpeedKmph?: number;
    staleGpsWarningSeconds?: number;
    nowMs?: number;
  },
): OrderEtaEvaluation {
  if (input.status === 'DELIVERED') {
    return { available: false, reason: 'ORDER_DELIVERED', location_age_seconds: null };
  }
  if (input.status === 'CANCELLED') {
    return { available: false, reason: 'ORDER_CANCELLED', location_age_seconds: null };
  }
  if (!input.assigned_rider_id) {
    return { available: false, reason: 'NO_RIDER_ASSIGNED', location_age_seconds: null };
  }
  if (input.status === 'PLACED' || input.status === 'ACCEPTED') {
    return { available: false, reason: 'ORDER_NOT_READY', location_age_seconds: null };
  }

  if (
    input.rider_lat === null ||
    input.rider_lng === null ||
    input.rider_last_location_at === null
  ) {
    return { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null };
  }

  if (!isValidCoordinates(input.rider_lat, input.rider_lng)) {
    return { available: false, reason: 'INVALID_COORDINATES', location_age_seconds: null };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const staleThresholdSeconds =
    options?.staleGpsWarningSeconds ?? env.SUPPORT_STALE_GPS_WARNING_SECONDS;
  const locMs = parseTimestampMs(input.rider_last_location_at);
  if (locMs === null || locMs > nowMs) {
    return { available: false, reason: 'LOCATION_UNAVAILABLE', location_age_seconds: null };
  }

  const locationAgeSeconds = Math.floor((nowMs - locMs) / 1000);

  if (locationAgeSeconds > staleThresholdSeconds) {
    return {
      available: false,
      reason: 'LOCATION_STALE',
      location_age_seconds: locationAgeSeconds,
    };
  }

  if (input.delivery_lat === null || input.delivery_lng === null) {
    return {
      available: false,
      reason: 'COORDINATES_UNAVAILABLE',
      location_age_seconds: locationAgeSeconds,
    };
  }

  if (!isValidCoordinates(input.delivery_lat, input.delivery_lng)) {
    return {
      available: false,
      reason: 'INVALID_COORDINATES',
      location_age_seconds: locationAgeSeconds,
    };
  }

  const avgSpeedKmph = options?.avgSpeedKmph ?? env.ETA_AVG_SPEED_KMPH;

  if (input.status === 'READY') {
    if (input.restaurant_lat === null || input.restaurant_lng === null) {
      return {
        available: false,
        reason: 'COORDINATES_UNAVAILABLE',
        location_age_seconds: locationAgeSeconds,
      };
    }
    if (!isValidCoordinates(input.restaurant_lat, input.restaurant_lng)) {
      return {
        available: false,
        reason: 'INVALID_COORDINATES',
        location_age_seconds: locationAgeSeconds,
      };
    }
    return {
      available: true,
      eta: estimateTwoLegEta({
        riderLat: input.rider_lat,
        riderLng: input.rider_lng,
        restaurantLat: input.restaurant_lat,
        restaurantLng: input.restaurant_lng,
        deliveryLat: input.delivery_lat,
        deliveryLng: input.delivery_lng,
        avgSpeedKmph,
        nowMs,
      }),
      location_age_seconds: locationAgeSeconds,
    };
  }

  return {
    available: true,
    eta: estimateEta({
      fromLat: input.rider_lat,
      fromLng: input.rider_lng,
      toLat: input.delivery_lat,
      toLng: input.delivery_lng,
      avgSpeedKmph,
      nowMs,
    }),
    location_age_seconds: locationAgeSeconds,
  };
}
