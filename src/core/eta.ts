import { DELIVERY_SPEED_KMH, MIN_TRAVEL_MINUTES, type Coordinates } from "./constants";

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine great-circle distance in kilometers between two lat/lng points.
 */
export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_KM * c;
}

export function computeTravelMinutes(distanceKm: number): number {
  const rawMinutes = (distanceKm / DELIVERY_SPEED_KMH) * 60;
  return Math.max(MIN_TRAVEL_MINUTES, Math.ceil(rawMinutes));
}

export function computePrepMinutesForDishes(prepMinutesList: readonly number[]): number {
  if (prepMinutesList.length === 0) return 0;
  return Math.max(...prepMinutesList);
}

export function computeEta(
  restaurantCoords: Coordinates,
  userCoords: Coordinates,
  prepMinutesList: readonly number[],
): { distance_km: number; travel_minutes: number; prep_minutes: number; eta_minutes: number } {
  const distanceKm = haversineDistanceKm(restaurantCoords, userCoords);
  const roundedDistanceKm = Math.round(distanceKm * 100) / 100;
  const travelMinutes = computeTravelMinutes(distanceKm);
  const prepMinutes = computePrepMinutesForDishes(prepMinutesList);
  return {
    distance_km: roundedDistanceKm,
    travel_minutes: travelMinutes,
    prep_minutes: prepMinutes,
    eta_minutes: prepMinutes + travelMinutes,
  };
}
