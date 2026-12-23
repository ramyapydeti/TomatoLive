const EARTH_RADIUS_METERS = 6371000;

export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_METERS * c;
}

export function isValidCoordinates(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function parseDispatchRadiiKm(raw: string): number[] {
  const parsed = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (parsed.length === 0) {
    return [3, 6, 12];
  }
  return Array.from(new Set(parsed)).sort((a, b) => a - b);
}

export interface EtaEstimate {
  distance_meters: number;
  eta_seconds: number;
  eta_minutes: number;
  estimated_arrival_at: string;
  method: 'haversine_straight_line' | 'haversine_straight_line_two_leg';
}

/**
 * Approximate straight-line ETA based on Haversine distance and average city speed.
 * Does not account for road network routing or live traffic conditions.
 */
export function estimateEta(params: {
  fromLat: number;
  fromLng: number;
  toLat: number;
  toLng: number;
  avgSpeedKmph: number;
  nowMs?: number;
}): EtaEstimate {
  const distanceMeters = Math.round(
    haversineDistanceMeters(params.fromLat, params.fromLng, params.toLat, params.toLng),
  );
  const speedMetersPerSec = (Math.max(params.avgSpeedKmph, 1) * 1000) / 3600;
  const etaSeconds = Math.max(0, Math.round(distanceMeters / speedMetersPerSec));
  const nowMs = params.nowMs ?? Date.now();
  return {
    distance_meters: distanceMeters,
    eta_seconds: etaSeconds,
    eta_minutes: Math.max(0, Math.ceil(etaSeconds / 60)),
    estimated_arrival_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    method: 'haversine_straight_line',
  };
}

/**
 * Approximate two-leg straight-line ETA before pickup:
 *   rider -> restaurant + restaurant -> customer
 * Does not account for road network routing, prep/pickup wait, or live traffic.
 */
export function estimateTwoLegEta(params: {
  riderLat: number;
  riderLng: number;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  avgSpeedKmph: number;
  nowMs?: number;
}): EtaEstimate {
  const leg1 = haversineDistanceMeters(
    params.riderLat,
    params.riderLng,
    params.restaurantLat,
    params.restaurantLng,
  );
  const leg2 = haversineDistanceMeters(
    params.restaurantLat,
    params.restaurantLng,
    params.deliveryLat,
    params.deliveryLng,
  );
  const distanceMeters = Math.round(leg1 + leg2);
  const speedMetersPerSec = (Math.max(params.avgSpeedKmph, 1) * 1000) / 3600;
  const etaSeconds = Math.max(0, Math.round(distanceMeters / speedMetersPerSec));
  const nowMs = params.nowMs ?? Date.now();
  return {
    distance_meters: distanceMeters,
    eta_seconds: etaSeconds,
    eta_minutes: Math.max(0, Math.ceil(etaSeconds / 60)),
    estimated_arrival_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    method: 'haversine_straight_line_two_leg',
  };
}
