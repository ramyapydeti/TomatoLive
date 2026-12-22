import { ensureRedisConnected, redis, redisKey } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { estimateEta, haversineDistanceMeters } from '../../common/utils/geo';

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
}

const MAX_ETA_CACHE_SIZE = 10_000;
const etaThrottleCache = new Map<string, EtaCacheEntry>();

export function clearEtaThrottle(orderId: string): void {
  etaThrottleCache.delete(orderId);
}

/**
 * Decide whether to recalculate/publish an ETA update for an order based on
 * movement threshold and minimum elapsed interval.
 */
export function maybeComputeEtaUpdate(params: {
  orderId: string;
  riderLat: number;
  riderLng: number;
  deliveryLat: number | null;
  deliveryLng: number | null;
  force?: boolean;
  nowMs?: number;
}) {
  if (params.deliveryLat === null || params.deliveryLng === null) {
    return null;
  }

  const nowMs = params.nowMs ?? Date.now();
  const prev = etaThrottleCache.get(params.orderId);

  if (!params.force && prev) {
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

  const eta = estimateEta({
    fromLat: params.riderLat,
    fromLng: params.riderLng,
    toLat: params.deliveryLat,
    toLng: params.deliveryLng,
    avgSpeedKmph: env.ETA_AVG_SPEED_KMPH,
    nowMs,
  });

  if (etaThrottleCache.size >= MAX_ETA_CACHE_SIZE && !etaThrottleCache.has(params.orderId)) {
    const oldestKey = etaThrottleCache.keys().next().value;
    if (oldestKey) etaThrottleCache.delete(oldestKey);
  }
  etaThrottleCache.set(params.orderId, {
    lat: params.riderLat,
    lng: params.riderLng,
    sentAtMs: nowMs,
  });

  return {
    order_id: params.orderId,
    ...eta,
    timestamp: new Date(nowMs).toISOString(),
  };
}
