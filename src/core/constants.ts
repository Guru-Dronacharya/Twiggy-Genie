export const CITIES = [
  "Bengaluru",
  "Chennai",
  "Delhi",
  "Hyderabad",
  "Mumbai",
  "Pune",
] as const;

export type City = (typeof CITIES)[number];

export interface Coordinates {
  lat: number;
  lng: number;
}

/**
 * Default ETA reference coordinates per city, computed as the rounded mean
 * centroid of the 20 restaurants in each city from data/restaurants.json.
 */
export const DEFAULT_CITY_COORDS: Record<City, Coordinates> = {
  Bengaluru: { lat: 12.968, lng: 77.5871 },
  Chennai: { lat: 13.0689, lng: 80.2747 },
  Delhi: { lat: 28.6225, lng: 77.2146 },
  Hyderabad: { lat: 17.3892, lng: 78.4804 },
  Mumbai: { lat: 19.059, lng: 72.8782 },
  Pune: { lat: 18.5116, lng: 73.8745 },
};

const CITY_LOOKUP: Record<string, City> = {
  bengaluru: "Bengaluru",
  bangalore: "Bengaluru",
  chennai: "Chennai",
  delhi: "Delhi",
  hyderabad: "Hyderabad",
  mumbai: "Mumbai",
  pune: "Pune",
};

/**
 * Case-insensitive city normaliser that accepts "Bangalore" as an alias for "Bengaluru".
 * Returns null if the city is not one of the 6 supported Twiggy cities.
 */
export function normalizeCity(input: string): City | null {
  const key = input.trim().toLowerCase();
  return CITY_LOOKUP[key] ?? null;
}

export function getDefaultAddressForCity(city: City): {
  addressText: string;
  addressLat: number;
  addressLng: number;
} {
  const coords = DEFAULT_CITY_COORDS[city];
  return {
    addressText: `Default ${city} Centre`,
    addressLat: coords.lat,
    addressLng: coords.lng,
  };
}

export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const TOKEN_KINDS = ["session", "mcp", "eval"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const TRACKED_ALLERGENS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;
export type TrackedAllergen = (typeof TRACKED_ALLERGENS)[number];

export const SESSION_COOKIE_NAME = "twiggy_session";

export const TOKEN_TTL_SECONDS: Record<TokenKind, number> = {
  session: 7 * 24 * 60 * 60,
  mcp: 30 * 24 * 60 * 60,
  eval: 24 * 60 * 60,
};

export const MAX_ITEM_QUANTITY = 50;
export const HIGH_VALUE_THRESHOLD_INR = 2000;
export const DELIVERY_FEE_INR = 0;
export const DELIVERY_SPEED_KMH = 20;
export const MIN_TRAVEL_MINUTES = 5;
export const CONFIRMATION_TTL_SECONDS = 10 * 60;

export const ORDER_SIMULATOR_THRESHOLDS_SECONDS = {
  ACCEPTED: 30,
  PREPARING: 120,
  OUT_FOR_DELIVERY: 240,
  DELIVERED: 420,
} as const;

export function getOrderSimulatorSpeed(): number {
  const raw = process.env.ORDER_SIMULATOR_SPEED;
  if (!raw || raw.trim() === "") return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return parsed;
}
