import { pool } from '../../config/db';
import { AppError } from '../../common/errors';
import { AuthUser } from '../../common/middleware/auth';
import { env } from '../../config/env';
import { estimateEta, estimateTwoLegEta } from '../../common/utils/geo';

export interface TrackingSnapshot {
  order_id: string;
  customer_id: string;
  status: string;
  assigned_rider_id: string | null;
  delivery_lat: number | null;
  delivery_lng: number | null;
  restaurant_lat: number | null;
  restaurant_lng: number | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  updated_at: Date;
  rider_lat: number | null;
  rider_lng: number | null;
  rider_last_location_at: Date | null;
}

export async function getAuthorizedTrackingSnapshot(
  user: AuthUser,
  orderId: string,
): Promise<TrackingSnapshot> {
  const res = await pool.query<TrackingSnapshot>(
    `SELECT
       o.id AS order_id,
       o.customer_id,
       o.status,
       o.assigned_rider_id,
       o.delivery_lat,
       o.delivery_lng,
       rt.lat AS restaurant_lat,
       rt.lng AS restaurant_lng,
       o.delivered_at,
       o.cancelled_at,
       o.updated_at,
       r.last_lat AS rider_lat,
       r.last_lng AS rider_lng,
       r.last_location_at AS rider_last_location_at
     FROM orders o
     LEFT JOIN restaurants rt ON rt.id = o.restaurant_id
     LEFT JOIN riders r ON r.id = o.assigned_rider_id
     WHERE o.id = $1`,
    [orderId],
  );

  if (res.rowCount === 0) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const snapshot = res.rows[0];

  const allowed =
    user.role === 'ADMIN' ||
    (user.role === 'CUSTOMER' && snapshot.customer_id === user.actor_id);

  if (!allowed) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'You are not authorized to track this order',
    );
  }

  return snapshot;
}

export function buildSnapshotEta(snapshot: TrackingSnapshot) {
  if (
    !snapshot.assigned_rider_id ||
    snapshot.rider_lat === null ||
    snapshot.rider_lng === null ||
    snapshot.delivery_lat === null ||
    snapshot.delivery_lng === null ||
    snapshot.status === 'DELIVERED' ||
    snapshot.status === 'CANCELLED'
  ) {
    return null;
  }

  // Before pickup (READY + assigned rider), compute two-leg straight-line ETA
  // (rider -> restaurant + restaurant -> customer) when restaurant coords exist.
  if (
    snapshot.status === 'READY' &&
    snapshot.restaurant_lat !== null &&
    snapshot.restaurant_lng !== null
  ) {
    return {
      order_id: snapshot.order_id,
      ...estimateTwoLegEta({
        riderLat: snapshot.rider_lat,
        riderLng: snapshot.rider_lng,
        restaurantLat: snapshot.restaurant_lat,
        restaurantLng: snapshot.restaurant_lng,
        deliveryLat: snapshot.delivery_lat,
        deliveryLng: snapshot.delivery_lng,
        avgSpeedKmph: env.ETA_AVG_SPEED_KMPH,
      }),
      timestamp: new Date().toISOString(),
    };
  }

  return {
    order_id: snapshot.order_id,
    ...estimateEta({
      fromLat: snapshot.rider_lat,
      fromLng: snapshot.rider_lng,
      toLat: snapshot.delivery_lat,
      toLng: snapshot.delivery_lng,
      avgSpeedKmph: env.ETA_AVG_SPEED_KMPH,
    }),
    timestamp: new Date().toISOString(),
  };
}
