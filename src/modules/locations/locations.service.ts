import { pool } from '../../config/db';
import { ensureRedisConnected, redis, redisKey } from '../../config/redis';
import { env } from '../../config/env';
import { AppError } from '../../common/errors';
import { isValidCoordinates } from '../../common/utils/geo';
import {
  maybeComputeEtaUpdate,
  publishTrackingEvent,
} from '../tracking/tracking.events';
import { UpdateLocationInput } from './locations.schema';

export function ridersGeoKey(): string {
  return redisKey('riders:geo');
}

export function riderHeartbeatKey(riderId: string): string {
  return redisKey(`rider:hb:${riderId}`);
}

export async function seedRiderLocationInRedis(
  riderId: string,
  lat: number,
  lng: number,
  ttlSeconds: number = env.RIDER_OFFLINE_AFTER_SECONDS,
): Promise<void> {
  await ensureRedisConnected(redis);
  const pipeline = redis.pipeline();
  // Redis GEO argument order is longitude, latitude.
  pipeline.geoadd(ridersGeoKey(), lng, lat, riderId);
  pipeline.set(riderHeartbeatKey(riderId), new Date().toISOString(), 'EX', ttlSeconds);
  await pipeline.exec();
}

export async function removeRiderFromRedis(riderId: string): Promise<void> {
  await ensureRedisConnected(redis);
  const pipeline = redis.pipeline();
  pipeline.zrem(ridersGeoKey(), riderId);
  pipeline.del(riderHeartbeatKey(riderId));
  await pipeline.exec();
}

export async function updateRiderLocation(
  riderId: string,
  input: UpdateLocationInput,
) {
  if (!isValidCoordinates(input.lat, input.lng)) {
    throw new AppError(400, 'INVALID_COORDINATES', 'Invalid latitude or longitude');
  }

  let clientRecordedAt: Date | null = null;
  if (input.recorded_at !== undefined) {
    const ms =
      typeof input.recorded_at === 'number'
        ? input.recorded_at < 1e12
          ? input.recorded_at * 1000
          : input.recorded_at
        : Date.parse(input.recorded_at);
    if (!Number.isFinite(ms)) {
      throw new AppError(400, 'INVALID_TIMESTAMP', 'recorded_at timestamp is invalid');
    }
    clientRecordedAt = new Date(ms);
  }

  // Conditional atomic update in PostgreSQL ignores out-of-order GPS pings.
  const updateRes = clientRecordedAt
    ? await pool.query<{
        id: string;
        status: string;
        last_lat: number;
        last_lng: number;
        last_location_at: Date;
        applied: boolean;
      }>(
        `WITH existing AS (
           SELECT id, last_location_at FROM riders WHERE id = $1
         ),
         updated AS (
           UPDATE riders
           SET last_lat = $2,
               last_lng = $3,
               last_location_at = $4::timestamptz,
               status = CASE
                 WHEN $4::timestamptz > clock_timestamp() - make_interval(secs => $5)
                 THEN 'ONLINE'
                 ELSE 'OFFLINE'
               END
           WHERE id = $1
             AND (last_location_at IS NULL OR $4::timestamptz >= last_location_at)
             AND $4::timestamptz <= clock_timestamp() + interval '60 seconds'
           RETURNING id, status, last_lat, last_lng, last_location_at
         )
         SELECT
           COALESCE(u.id, e.id) AS id,
           COALESCE(u.status, r.status) AS status,
           COALESCE(u.last_lat, r.last_lat) AS last_lat,
           COALESCE(u.last_lng, r.last_lng) AS last_lng,
           COALESCE(u.last_location_at, r.last_location_at) AS last_location_at,
           (u.id IS NOT NULL) AS applied
         FROM existing e
         JOIN riders r ON r.id = e.id
         LEFT JOIN updated u ON u.id = e.id`,
        [
          riderId,
          input.lat,
          input.lng,
          clientRecordedAt.toISOString(),
          env.RIDER_OFFLINE_AFTER_SECONDS,
        ],
      )
    : await pool.query<{
        id: string;
        status: string;
        last_lat: number;
        last_lng: number;
        last_location_at: Date;
        applied: boolean;
      }>(
        `UPDATE riders
         SET last_lat = $2,
             last_lng = $3,
             last_location_at = clock_timestamp(),
             status = 'ONLINE'
         WHERE id = $1
         RETURNING id, status, last_lat, last_lng, last_location_at, true AS applied`,
        [riderId, input.lat, input.lng],
      );

  if (updateRes.rowCount === 0) {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  }

  const row = updateRes.rows[0];

  if (row.applied && row.status === 'ONLINE') {
    await seedRiderLocationInRedis(riderId, row.last_lat, row.last_lng);

    // Publish rider location (+ throttled ETA) only to orders assigned to this rider.
    // Uses existing partial/composite index idx_orders_rider_status.
    const activeOrders = await pool.query<{
      id: string;
      status: string;
      delivery_lat: number | null;
      delivery_lng: number | null;
      restaurant_lat: number | null;
      restaurant_lng: number | null;
      db_now: Date;
    }>(
      `SELECT
         o.id,
         o.status,
         o.delivery_lat,
         o.delivery_lng,
         rt.lat AS restaurant_lat,
         rt.lng AS restaurant_lng,
         clock_timestamp() AS db_now
       FROM orders o
       LEFT JOIN restaurants rt ON rt.id = o.restaurant_id
       WHERE o.assigned_rider_id = $1
         AND o.status IN ('READY', 'PICKED_UP')`,
      [riderId],
    );

    if ((activeOrders.rowCount ?? 0) > 0) {
      const nowIso = new Date().toISOString();
      const locTimestamp = row.last_location_at.toISOString();
      await Promise.all(
        activeOrders.rows.map(async (order) => {
          await publishTrackingEvent(order.id, 'rider_location', {
            order_id: order.id,
            rider_id: riderId,
            lat: row.last_lat,
            lng: row.last_lng,
            location_updated_at: locTimestamp,
            timestamp: nowIso,
          });
          const eta = maybeComputeEtaUpdate({
            orderId: order.id,
            status: order.status,
            assignedRiderId: riderId,
            riderLat: row.last_lat,
            riderLng: row.last_lng,
            riderLastLocationAt: row.last_location_at,
            restaurantLat: order.restaurant_lat,
            restaurantLng: order.restaurant_lng,
            deliveryLat: order.delivery_lat,
            deliveryLng: order.delivery_lng,
            nowMs: order.db_now.getTime(),
          });
          if (eta) {
            await publishTrackingEvent(order.id, 'eta_update', eta);
          }
        }),
      );
    }
  } else if (row.applied && row.status === 'OFFLINE') {
    await removeRiderFromRedis(riderId);
  }

  return {
    id: row.id,
    status: row.status,
    lat: row.last_lat,
    lng: row.last_lng,
    last_location_at: row.last_location_at,
    ignored: !row.applied,
  };
}

/**
 * Mark riders without a GPS update for RIDER_OFFLINE_AFTER_SECONDS as OFFLINE
 * and prune them from Redis GEO.
 */
export async function markStaleRidersOffline(
  offlineAfterSeconds: number = env.RIDER_OFFLINE_AFTER_SECONDS,
): Promise<string[]> {
  const res = await pool.query<{ id: string }>(
    `UPDATE riders
     SET status = 'OFFLINE'
     WHERE status = 'ONLINE'
       AND (
         last_location_at IS NULL
         OR last_location_at <= clock_timestamp() - make_interval(secs => $1)
       )
     RETURNING id`,
    [offlineAfterSeconds],
  );

  const offlineIds = res.rows.map((r) => r.id);
  if (offlineIds.length > 0) {
    await ensureRedisConnected(redis);
    const pipeline = redis.pipeline();
    pipeline.zrem(ridersGeoKey(), ...offlineIds);
    for (const id of offlineIds) {
      pipeline.del(riderHeartbeatKey(id));
    }
    await pipeline.exec();
  }

  return offlineIds;
}

/**
 * Query nearby ONLINE riders from Redis GEO, pruning any riders whose heartbeat expired.
 */
export async function findNearbyGeoRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  count: number = 50,
): Promise<Array<{ riderId: string; distanceMeters: number }>> {
  await ensureRedisConnected(redis);

  // ioredis geosearch returns [ [member, distance], ... ] when WITHDIST is specified
  const raw = (await redis.geosearch(
    ridersGeoKey(),
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    count,
    'WITHDIST',
  )) as Array<[string, string]>;

  if (!raw || raw.length === 0) {
    return [];
  }

  const candidateIds = raw.map(([id]) => id);
  const hbKeys = candidateIds.map((id) => riderHeartbeatKey(id));
  const heartbeats = await redis.mget(...hbKeys);

  const alive: Array<{ riderId: string; distanceMeters: number }> = [];
  const staleIds: string[] = [];

  for (let i = 0; i < raw.length; i++) {
    const [riderId, distKmStr] = raw[i];
    if (heartbeats[i] !== null) {
      alive.push({
        riderId,
        distanceMeters: Number(distKmStr) * 1000,
      });
    } else {
      staleIds.push(riderId);
    }
  }

  if (staleIds.length > 0) {
    await redis.zrem(ridersGeoKey(), ...staleIds);
    await pool.query(
      `UPDATE riders
       SET status = 'OFFLINE'
       WHERE id = ANY($1::uuid[])
         AND status = 'ONLINE'
         AND (
           last_location_at IS NULL
           OR last_location_at <= clock_timestamp() - make_interval(secs => $2)
         )`,
      [staleIds, env.RIDER_OFFLINE_AFTER_SECONDS],
    );
  }

  return alive;
}
