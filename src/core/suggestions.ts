import { and, eq, inArray } from "drizzle-orm";
import type { Database } from "@/db";
import { dishes, profiles, restaurants } from "@/db/schema";
import { checkDishAllergens, getUntrackedAllergens } from "./allergens";
import { DEFAULT_CITY_COORDS, type City, type Diet } from "./constants";
import { dishMatchesDiet } from "./diet";
import { computeEta } from "./eta";
import { CoreError } from "./users";

export type TimeSlot = "breakfast" | "lunch" | "snack" | "dinner" | "late_night";
export type WeatherCondition = "hot" | "rainy" | "mild";

export interface WeatherSnapshot {
  temperature_c: number;
  weather_code: number;
  condition: WeatherCondition;
}

export interface SuggestionItemDTO {
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  price_inr: number;
  eta_minutes: number;
  reason: string;
}

export interface SuggestionsResult {
  time_slot: TimeSlot;
  weather: WeatherSnapshot | null;
  suggestions: SuggestionItemDTO[];
}

const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000;
const WEATHER_TIMEOUT_MS = 1500;
const weatherCache = new Map<string, { expiresAt: number; value: WeatherSnapshot }>();

const RAINY_WMO_CODES = new Set([
  51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99,
]);

export function clearWeatherCache(): void {
  weatherCache.clear();
}

export function getIstHour(now: Date = new Date()): number {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    hour12: false,
  }).format(now);
  const hour = Number(formatted);
  return Number.isFinite(hour) ? hour % 24 : 12;
}

export function getIstTimeSlot(now: Date = new Date()): TimeSlot {
  const hour = getIstHour(now);
  if (hour >= 5 && hour < 11) return "breakfast";
  if (hour >= 11 && hour < 15) return "lunch";
  if (hour >= 15 && hour < 18) return "snack";
  if (hour >= 18 && hour < 23) return "dinner";
  return "late_night";
}

export function classifyWeather(temperatureC: number, weatherCode: number): WeatherCondition {
  if (RAINY_WMO_CODES.has(weatherCode)) return "rainy";
  if (temperatureC >= 30) return "hot";
  return "mild";
}

export async function fetchCityWeather(
  city: City,
  opts: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    now?: Date;
    bypassCache?: boolean;
  } = {},
): Promise<WeatherSnapshot | null> {
  const nowMs = (opts.now ?? new Date()).getTime();
  if (!opts.bypassCache) {
    const cached = weatherCache.get(city);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }
  }

  const coords = DEFAULT_CITY_COORDS[city];
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lng}&current=temperature_2m,weather_code`;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? WEATHER_TIMEOUT_MS;

  try {
    const res = await fetchFn(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      current?: { temperature_2m?: unknown; weather_code?: unknown };
    };
    const temp = Number(json?.current?.temperature_2m);
    const code = Number(json?.current?.weather_code);
    if (!Number.isFinite(temp) || !Number.isFinite(code)) {
      return null;
    }

    const snapshot: WeatherSnapshot = {
      temperature_c: Math.round(temp * 10) / 10,
      weather_code: Math.trunc(code),
      condition: classifyWeather(temp, Math.trunc(code)),
    };
    if (!opts.bypassCache) {
      weatherCache.set(city, { expiresAt: nowMs + WEATHER_CACHE_TTL_MS, value: snapshot });
    }
    return snapshot;
  } catch {
    return null;
  }
}

const TIME_LABELS: Record<TimeSlot, string> = {
  breakfast: "breakfast",
  lunch: "lunch",
  snack: "evening snack",
  dinner: "dinner",
  late_night: "late-night craving",
};

const TIME_CUISINE_BOOSTS: Record<TimeSlot, Set<string>> = {
  breakfast: new Set(["South Indian", "Healthy", "Cafe"]),
  lunch: new Set(["North Indian", "South Indian", "Biryani", "Healthy"]),
  snack: new Set(["Street Food", "Desserts", "Healthy", "Fast Food"]),
  dinner: new Set(["North Indian", "Chinese", "Biryani", "Seafood"]),
  late_night: new Set(["Fast Food", "Biryani", "Street Food", "Chinese"]),
};

const TIME_KEYWORDS: Record<TimeSlot, RegExp> = {
  breakfast: /\b(dosa|idli|upma|poha|paratha|vada|coffee|tea|chai|oats|salad|pancake)\b/i,
  lunch: /\b(biryani|thali|rice|curry|paneer|dal|roti|naan|bowl|khichdi|meal)\b/i,
  snack: /\b(chaat|samosa|puri|vada|pakora|kathi|roll|momo|sandwich|brownie|ice cream|custard|cake|shake)\b/i,
  dinner: /\b(paneer|curry|biryani|masala|tikka|noodles|fried rice|butter|dal|korma|roti)\b/i,
  late_night: /\b(roll|biryani|noodles|burger|pizza|wrap|momo|kathi|fried rice|maggi)\b/i,
};

const HOT_WEATHER_RE =
  /\b(salad|raita|lassi|ice cream|custard|juice|shake|cold|curd|yogurt|fruit|dessert|falooda)\b/i;
const RAINY_WEATHER_RE =
  /\b(soup|chai|tea|coffee|pakora|samosa|noodles|khichdi|biryani|masala|curry|hot|manchow|bhaji)\b/i;

export function scoreSuggestionCandidate(params: {
  dishName: string;
  cuisine: string;
  spiceLevel: number;
  rating: number;
  timeSlot: TimeSlot;
  weather: WeatherSnapshot | null;
}): { score: number; reason: string } {
  const { dishName, cuisine, spiceLevel, rating, timeSlot, weather } = params;
  let score = rating * 2;
  let timeMatched = false;
  let weatherMatched: "hot" | "rainy" | null = null;

  if (TIME_CUISINE_BOOSTS[timeSlot].has(cuisine)) {
    score += 3;
    timeMatched = true;
  }
  if (TIME_KEYWORDS[timeSlot].test(dishName)) {
    score += 4;
    timeMatched = true;
  }
  if (timeSlot === "breakfast" && spiceLevel <= 2) {
    score += 1.5;
  }

  if (weather?.condition === "hot") {
    if (cuisine === "Desserts" || cuisine === "Healthy" || HOT_WEATHER_RE.test(dishName)) {
      score += 5;
      weatherMatched = "hot";
    } else if (spiceLevel >= 4) {
      score -= 2;
    }
  } else if (weather?.condition === "rainy") {
    if (RAINY_WEATHER_RE.test(dishName) || spiceLevel >= 2) {
      score += 5;
      weatherMatched = "rainy";
    }
  }

  const timeLabel = TIME_LABELS[timeSlot];
  let reason: string;
  if (weatherMatched === "hot" && weather) {
    reason = `Cooling ${timeLabel} pick (${weather.temperature_c}°C)`;
  } else if (weatherMatched === "rainy") {
    reason = `Warm ${timeLabel} pick for rainy weather`;
  } else if (timeMatched) {
    reason = `Great for ${timeLabel}`;
  } else {
    reason = `Top-rated ${cuisine} pick for ${timeLabel}`;
  }

  return { score, reason };
}

/**
 * Derive up to 3 safe, currently orderable dish suggestions using IST time of day
 * and optional Open-Meteo weather (fails gracefully to time-only on API error).
 * Zero LLM calls.
 */
export async function getSuggestions(
  db: Database,
  userId: string,
  opts: {
    now?: Date;
    fetchFn?: typeof fetch;
    weatherTimeoutMs?: number;
    bypassWeatherCache?: boolean;
  } = {},
): Promise<SuggestionsResult> {
  const now = opts.now ?? new Date();
  const timeSlot = getIstTimeSlot(now);

  const [profile] = await db
    .select({
      city: profiles.city,
      addressLat: profiles.addressLat,
      addressLng: profiles.addressLng,
      diet: profiles.diet,
      allergens: profiles.allergens,
      defaultBudgetInr: profiles.defaultBudgetInr,
    })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (!profile) {
    throw new CoreError("NOT_FOUND", "Profile not found.", 404);
  }

  const city = profile.city as City;
  const weather = await fetchCityWeather(city, {
    fetchFn: opts.fetchFn,
    timeoutMs: opts.weatherTimeoutMs,
    now,
    bypassCache: opts.bypassWeatherCache,
  });

  // Fail closed on untracked allergens.
  if (getUntrackedAllergens(profile.allergens).length > 0) {
    return { time_slot: timeSlot, weather, suggestions: [] };
  }

  // Explicit projection: NEVER select restaurants.description.
  const openRests = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
    })
    .from(restaurants)
    .where(and(eq(restaurants.city, city), eq(restaurants.isOpen, true)));

  if (openRests.length === 0) {
    return { time_slot: timeSlot, weather, suggestions: [] };
  }

  const restById = new Map(openRests.map((r) => [r.id, r]));
  const dishRows = await db
    .select({
      id: dishes.id,
      restaurantId: dishes.restaurantId,
      name: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      spiceLevel: dishes.spiceLevel,
      allergens: dishes.allergens,
      price: dishes.price,
      prepMinutes: dishes.prepMinutes,
      rating: dishes.rating,
    })
    .from(dishes)
    .where(inArray(dishes.restaurantId, openRests.map((r) => r.id)));

  const userCoords = { lat: profile.addressLat, lng: profile.addressLng };
  const scored: Array<SuggestionItemDTO & { score: number }> = [];

  for (const d of dishRows) {
    const rest = restById.get(d.restaurantId);
    if (!rest) continue;
    if (!dishMatchesDiet({ vegType: d.vegType, jainFriendly: d.jainFriendly }, profile.diet as Diet)) {
      continue;
    }
    if (!checkDishAllergens({ name: d.name, allergens: d.allergens }, profile.allergens).safe) {
      continue;
    }
    if (profile.defaultBudgetInr !== null && d.price > profile.defaultBudgetInr) {
      continue;
    }

    const eta = computeEta({ lat: rest.lat, lng: rest.lng }, userCoords, [d.prepMinutes]).eta_minutes;
    const { score, reason } = scoreSuggestionCandidate({
      dishName: d.name,
      cuisine: rest.cuisine,
      spiceLevel: d.spiceLevel,
      rating: d.rating,
      timeSlot,
      weather,
    });

    scored.push({
      dish_id: d.id,
      dish_name: d.name,
      restaurant_id: rest.id,
      restaurant_name: rest.name,
      cuisine: rest.cuisine,
      price_inr: d.price,
      eta_minutes: eta,
      reason,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.dish_id.localeCompare(b.dish_id));

  // Pick up to 3 suggestions, preferring distinct restaurants first.
  const picked: SuggestionItemDTO[] = [];
  const usedRestaurants = new Set<string>();
  for (const item of scored) {
    if (picked.length >= 3) break;
    if (!usedRestaurants.has(item.restaurant_id)) {
      usedRestaurants.add(item.restaurant_id);
      const { score: _s, ...dto } = item;
      picked.push(dto);
    }
  }
  if (picked.length < 3) {
    const pickedIds = new Set(picked.map((p) => p.dish_id));
    for (const item of scored) {
      if (picked.length >= 3) break;
      if (!pickedIds.has(item.dish_id)) {
        const { score: _s, ...dto } = item;
        picked.push(dto);
      }
    }
  }

  return {
    time_slot: timeSlot,
    weather,
    suggestions: picked,
  };
}
