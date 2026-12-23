import { ensureRedisConnected, redis, redisKey } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { haversineDistanceMeters } from '../../common/utils/geo';
import { evaluateOrderEta } from './etaPolicy';

export type TrackingEventName =
  | 'connected'
  | 'order_status'
  | 'rider_location'
  | 'eta_update'
  | 'order_completed'
  | 'tracking_error';

export interface TrackingEnvelope {
  event_id: string;
  event: TrackingEventName;
  data: Record<string, unknown>;
}

let eventSeq = 0;

export function nextTrackingEventId(): string {
  eventSeq = (eventSeq + 1) % 1_000_000;
  return `${Date.now()}-${process.pid}-${eventSeq}`;
}

export function orderTrackingChannel(orderId: string): string {
  return redisKey(`track:order:${orderId}`);
}

export function formatSseFrame(
  event: TrackingEventName,
  data: Record<string, unknown>,
  eventId?: string,
): string {
  const lines: string[] = [];
  if (eventId) {
    lines.push(`id: ${eventId}`);
  }
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

export async function publishTrackingEvent(
  orderId: string,
  event: TrackingEventName,
  data: Record<string, unknown>,
): Promise<boolean> {
  const envelope: TrackingEnvelope = {
    event_id: nextTrackingEventId(),
    event,
    data,
  };
  try {
    await ensureRedisConnected(redis);
    await redis.publish(orderTrackingChannel(orderId), JSON.stringify(envelope));
    return true;
  } catch (err) {
    logger.warn(
      { err, orderId, event },
      'Failed to publish tracking event to Redis Pub/Sub',
    );
    return false;
  }
}

interface EtaCacheEntry {
  lat: number;
  lng: number;
  sentAtMs: number;
  method: string;
}

const MAX_ETA_CACHE_SIZE = 10_000;
const etaThrottleCache = new Map<string, EtaCacheEntry>();

export function clearEtaThrottle(orderId: string): void {
  etaThrottleCache.delete(orderId);
}

/**
 * Decide whether to recalculate/publish an ETA update for an order using the
 * unified ETA policy (status, valid coordinates, and fresh GPS vs PostgreSQL time),
 * plus movement threshold and minimum elapsed interval throttling.
 * Invalidates throttle state when the order transitions between two-leg (READY)
 * and single-leg (PICKED_UP) calculation methods.
 */
export function maybeComputeEtaUpdate(params: {
  orderId: string;
  status?: string;
  assignedRiderId?: string | null;
  riderLat: number;
  riderLng: number;
  riderLastLocationAt?: Date | string | null;
  restaurantLat?: number | null;
  restaurantLng?: number | null;
  deliveryLat: number | null;
  deliveryLng: number | null;
  force?: boolean;
  nowMs?: number;
}) {
  const nowMs = params.nowMs ?? Date.now();
  const effectiveStatus = params.status ?? 'PICKED_UP';
  const expectedMethod =
    effectiveStatus === 'READY'
      ? 'haversine_straight_line_two_leg'
      : 'haversine_straight_line';

  const evaluation = evaluateOrderEta(
    {
      order_id: params.orderId,
      status: effectiveStatus,
      assigned_rider_id: params.assignedRiderId !== undefined ? params.assignedRiderId : 'assigned',
      rider_lat: params.riderLat,
      rider_lng: params.riderLng,
      rider_last_location_at:
        params.riderLastLocationAt !== undefined
          ? params.riderLastLocationAt
          : new Date(nowMs),
      restaurant_lat: params.restaurantLat ?? null,
      restaurant_lng: params.restaurantLng ?? null,
      delivery_lat: params.deliveryLat,
      delivery_lng: params.deliveryLng,
    },
    {
      avgSpeedKmph: env.ETA_AVG_SPEED_KMPH,
      staleGpsWarningSeconds: env.SUPPORT_STALE_GPS_WARNING_SECONDS,
      nowMs,
    },
  );

  if (!evaluation.available) {
    // Clear throttle cache so the first fresh GPS ping after a stale period publishes immediately.
    if (evaluation.reason === 'LOCATION_STALE' || evaluation.reason === 'LOCATION_UNAVAILABLE') {
      etaThrottleCache.delete(params.orderId);
    }
    return null;
  }

  const prev = etaThrottleCache.get(params.orderId);

  if (!params.force && prev && prev.method === expectedMethod) {
    const elapsedMs = nowMs - prev.sentAtMs;
    const movedMeters = haversineDistanceMeters(
      prev.lat,
      prev.lng,
      params.riderLat,
      params.riderLng,
    );
    if (
      movedMeters < env.ETA_RECALC_MIN_DISTANCE_METERS &&
      elapsedMs < env.ETA_RECALC_MIN_INTERVAL_MS
    ) {
      return null;
    }
  }

  if (etaThrottleCache.size >= MAX_ETA_CACHE_SIZE && !etaThrottleCache.has(params.orderId)) {
    const oldestKey = etaThrottleCache.keys().next().value;
    if (oldestKey) etaThrottleCache.delete(oldestKey);
  }
  etaThrottleCache.set(params.orderId, {
    lat: params.riderLat,
    lng: params.riderLng,
    sentAtMs: nowMs,
    method: evaluation.eta.method,
  });

  return {
    order_id: params.orderId,
    ...evaluation.eta,
    timestamp: new Date(nowMs).toISOString(),
  };
}
