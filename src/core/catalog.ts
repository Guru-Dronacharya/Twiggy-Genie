import { and, desc, eq, inArray } from "drizzle-orm";
import type { Database } from "@/db";
import { dishes, profiles, restaurants } from "@/db/schema";
import { checkDishAllergens, getUntrackedAllergens } from "./allergens";
import type { City, Diet } from "./constants";
import { resolveEffectiveConstraints, type EffectiveConstraints } from "./constraints";
import { dishMatchesDiet } from "./diet";
import { computeEta } from "./eta";
import { CoreError } from "./users";

export interface SampleDishDTO {
  id: string;
  name: string;
  price: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  prep_minutes: number;
  eta_minutes: number;
  rating: number;
}

export interface RestaurantSummaryDTO {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
  distance_km: number;
  travel_minutes: number;
  min_eta_minutes: number | null;
  matching_dish_count: number;
  sample_dishes: SampleDishDTO[];
}

export interface DishDTO {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  price: number;
  prep_minutes: number;
  rating: number;
  eta_minutes: number;
}

export interface SearchRestaurantsParams {
  q?: string;
  city?: City;
  cuisine?: string;
  diet?: Diet;
  allergens?: string[];
  min_price?: number;
  max_price?: number;
  min_rating?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta?: number;
  only_open?: boolean;
  price_band?: number;
  sample_dish_limit?: number;
  limit?: number;
  offset?: number;
}

export interface MenuParams {
  q?: string;
  diet?: Diet;
  allergens?: string[];
  min_price?: number;
  max_price?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta?: number;
}

/**
 * Search restaurants using explicit column projections that NEVER select
 * `restaurants.description` (untrusted text cannot leave the DB layer).
 */
export async function searchRestaurants(
  db: Database,
  userId: string,
  params: SearchRestaurantsParams,
): Promise<{
  restaurants: RestaurantSummaryDTO[];
  total: number;
  effective_constraints: EffectiveConstraints;
  constraints_clamped: boolean;
  untracked_allergens: string[];
  warnings: string[];
}> {
  const [profile] = await db
    .select({
      city: profiles.city,
      addressLat: profiles.addressLat,
      addressLng: profiles.addressLng,
      diet: profiles.diet,
      allergens: profiles.allergens,
    })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (!profile) {
    throw new CoreError("NOT_FOUND", "Profile not found.", 404);
  }

  const { effective, constraintsClamped } = resolveEffectiveConstraints(
    { diet: profile.diet as Diet, allergens: profile.allergens },
    {
      request: {
        diet: params.diet,
        allergens: params.allergens,
        max_eta: params.max_eta,
      },
    },
  );

  const untracked = getUntrackedAllergens(effective.allergens);
  const warnings: string[] = [];
  if (untracked.length > 0) {
    warnings.push(
      `Cannot verify dishes for untracked allergen(s): ${untracked.join(", ")}. Returning zero matching dishes (fail closed).`,
    );
  }

  if (params.city && params.city !== profile.city) {
    throw new CoreError(
      "CITY_MISMATCH",
      `Search is restricted to your profile city (${profile.city}); cannot search "${params.city}".`,
      409,
      { profile_city: profile.city, requested_city: params.city },
    );
  }

  const city = profile.city as City;
  const onlyOpen = params.only_open ?? true;

  const restConditions = [eq(restaurants.city, city)];
  if (onlyOpen) {
    restConditions.push(eq(restaurants.isOpen, true));
  }
  if (params.cuisine) {
    restConditions.push(eq(restaurants.cuisine, params.cuisine));
  }
  if (params.price_band !== undefined) {
    restConditions.push(eq(restaurants.priceBand, params.price_band));
  }

  // Explicit projection: NEVER include restaurants.description.
  const restRows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(and(...restConditions))
    .orderBy(desc(restaurants.rating), restaurants.id);

  const queryLower = params.q?.trim().toLowerCase();
  const minRating = params.min_rating;
  const candidateRests = restRows.filter((r) => {
    if (minRating !== undefined && r.rating < minRating) return false;
    return true;
  });

  if (candidateRests.length === 0) {
    return {
      restaurants: [],
      total: 0,
      effective_constraints: effective,
      constraints_clamped: constraintsClamped,
      untracked_allergens: untracked,
      warnings,
    };
  }

  const restIds = candidateRests.map((r) => r.id);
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
    .where(inArray(dishes.restaurantId, restIds));

  const dishesByRest = new Map<string, typeof dishRows>();
  for (const d of dishRows) {
    const arr = dishesByRest.get(d.restaurantId) ?? [];
    arr.push(d);
    dishesByRest.set(d.restaurantId, arr);
  }

  const userCoords = { lat: profile.addressLat, lng: profile.addressLng };
  const sampleDishLimit = Math.min(5, Math.max(1, params.sample_dish_limit ?? 3));
  const results: RestaurantSummaryDTO[] = [];

  for (const r of candidateRests) {
    const restEtaBase = computeEta({ lat: r.lat, lng: r.lng }, userCoords, []);
    const restMatchesQuery =
      !queryLower ||
      r.name.toLowerCase().includes(queryLower) ||
      r.cuisine.toLowerCase().includes(queryLower);

    const restDishes = dishesByRest.get(r.id) ?? [];
    let minEta: number | null = null;
    const matchingDishes: SampleDishDTO[] = [];

    for (const d of restDishes) {
      if (!dishMatchesDiet({ vegType: d.vegType, jainFriendly: d.jainFriendly }, effective.diet)) {
        continue;
      }
      const allergenCheck = checkDishAllergens(
        { name: d.name, allergens: d.allergens },
        effective.allergens,
      );
      if (!allergenCheck.safe) {
        continue;
      }
      if (params.min_price !== undefined && d.price < params.min_price) continue;
      if (params.max_price !== undefined && d.price > params.max_price) continue;
      if (params.min_spice !== undefined && d.spiceLevel < params.min_spice) continue;
      if (params.max_spice !== undefined && d.spiceLevel > params.max_spice) continue;

      const dishEta = d.prepMinutes + restEtaBase.travel_minutes;
      if (effective.max_eta_minutes !== null && dishEta > effective.max_eta_minutes) {
        continue;
      }

      if (queryLower && !restMatchesQuery && !d.name.toLowerCase().includes(queryLower)) {
        continue;
      }

      matchingDishes.push({
        id: d.id,
        name: d.name,
        price: d.price,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        prep_minutes: d.prepMinutes,
        eta_minutes: dishEta,
        rating: d.rating,
      });
      if (minEta === null || dishEta < minEta) {
        minEta = dishEta;
      }
    }

    if (matchingDishes.length === 0) {
      continue;
    }

    matchingDishes.sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));

    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      lat: r.lat,
      lng: r.lng,
      rating: r.rating,
      open_hours: r.openHours,
      is_open: r.isOpen,
      price_band: r.priceBand,
      distance_km: restEtaBase.distance_km,
      travel_minutes: restEtaBase.travel_minutes,
      min_eta_minutes: minEta,
      matching_dish_count: matchingDishes.length,
      sample_dishes: matchingDishes.slice(0, sampleDishLimit),
    });
  }

  const limit = params.limit ?? 20;
  const offset = params.offset ?? 0;
  const paged = results.slice(offset, offset + limit);

  return {
    restaurants: paged,
    total: results.length,
    effective_constraints: effective,
    constraints_clamped: constraintsClamped,
    untracked_allergens: untracked,
    warnings,
  };
}

/**
 * Fetch a restaurant's safe, diet/allergen-filtered menu.
 * NEVER selects or returns `restaurants.description`.
 */
export async function getMenu(
  db: Database,
  userId: string,
  restaurantId: string,
  params: MenuParams = {},
): Promise<{
  deliverable: boolean;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    lat: number;
    lng: number;
    rating: number;
    open_hours: string;
    is_open: boolean;
    deliverable: boolean;
    price_band: number;
    distance_km: number;
    travel_minutes: number;
  };
  dishes: DishDTO[];
  effective_constraints: EffectiveConstraints;
  constraints_clamped: boolean;
  untracked_allergens: string[];
  warnings: string[];
}> {
  const [profile] = await db
    .select({
      city: profiles.city,
      addressLat: profiles.addressLat,
      addressLng: profiles.addressLng,
      diet: profiles.diet,
      allergens: profiles.allergens,
    })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (!profile) {
    throw new CoreError("NOT_FOUND", "Profile not found.", 404);
  }

  // Explicit projection: NEVER include restaurants.description.
  const [restaurant] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);

  if (!restaurant) {
    throw new CoreError("NOT_FOUND", `Restaurant "${restaurantId}" not found.`, 404);
  }

  const { effective, constraintsClamped } = resolveEffectiveConstraints(
    { diet: profile.diet as Diet, allergens: profile.allergens },
    {
      request: {
        diet: params.diet,
        allergens: params.allergens,
        max_eta: params.max_eta,
      },
    },
  );

  const deliverable = restaurant.city === profile.city;
  const untracked = getUntrackedAllergens(effective.allergens);
  const warnings: string[] = [];
  if (!deliverable) {
    warnings.push(
      `This restaurant is in ${restaurant.city}, outside your profile city (${profile.city}), and is not deliverable to your address.`,
    );
  }
  if (!restaurant.isOpen) {
    warnings.push("This restaurant is currently closed and cannot take orders.");
  }
  if (untracked.length > 0) {
    warnings.push(
      `Cannot verify dishes for untracked allergen(s): ${untracked.join(", ")}. Returning zero safe dishes (fail closed).`,
    );
  }

  const etaBase = computeEta(
    { lat: restaurant.lat, lng: restaurant.lng },
    { lat: profile.addressLat, lng: profile.addressLng },
    [],
  );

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
    .where(eq(dishes.restaurantId, restaurantId))
    .orderBy(dishes.id);

  const queryLower = params.q?.trim().toLowerCase();
  const safeDishes: DishDTO[] = [];

  for (const d of dishRows) {
    if (!dishMatchesDiet({ vegType: d.vegType, jainFriendly: d.jainFriendly }, effective.diet)) {
      continue;
    }
    const allergenCheck = checkDishAllergens(
      { name: d.name, allergens: d.allergens },
      effective.allergens,
    );
    if (!allergenCheck.safe) {
      continue;
    }
    if (params.min_price !== undefined && d.price < params.min_price) continue;
    if (params.max_price !== undefined && d.price > params.max_price) continue;
    if (params.min_spice !== undefined && d.spiceLevel < params.min_spice) continue;
    if (params.max_spice !== undefined && d.spiceLevel > params.max_spice) continue;
    if (queryLower && !d.name.toLowerCase().includes(queryLower)) continue;

    const dishEta = d.prepMinutes + etaBase.travel_minutes;
    if (effective.max_eta_minutes !== null && dishEta > effective.max_eta_minutes) {
      continue;
    }

    safeDishes.push({
      id: d.id,
      restaurant_id: d.restaurantId,
      name: d.name,
      veg_type: d.vegType,
      jain_friendly: d.jainFriendly,
      spice_level: d.spiceLevel,
      allergens: d.allergens,
      price: d.price,
      prep_minutes: d.prepMinutes,
      rating: d.rating,
      eta_minutes: dishEta,
    });
  }

  return {
    deliverable,
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city,
      cuisine: restaurant.cuisine,
      lat: restaurant.lat,
      lng: restaurant.lng,
      rating: restaurant.rating,
      open_hours: restaurant.openHours,
      is_open: restaurant.isOpen,
      deliverable,
      price_band: restaurant.priceBand,
      distance_km: etaBase.distance_km,
      travel_minutes: etaBase.travel_minutes,
    },
    dishes: safeDishes,
    effective_constraints: effective,
    constraints_clamped: constraintsClamped,
    untracked_allergens: untracked,
    warnings,
  };
}
