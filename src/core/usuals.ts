import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { Database } from "@/db";
import { dishes, orderItems, orders, profiles, restaurants } from "@/db/schema";
import { checkDishAllergens, getUntrackedAllergens } from "./allergens";
import type { Diet } from "./constants";
import {
  resolveEffectiveConstraints,
  type EffectiveConstraints,
  type RequestConstraints,
} from "./constraints";
import { dishMatchesDiet } from "./diet";
import { computeEta } from "./eta";
import { CoreError } from "./users";

export interface UsualItemDTO {
  dish_id: string;
  dish_name: string;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  current_price_inr: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  eta_minutes: number;
  order_count: number;
  total_quantity: number;
  last_quantity: number;
  last_ordered_at: string;
}

export interface GetUsualsResult {
  has_history: boolean;
  usuals: UsualItemDTO[];
  filtered_out_count: number;
  effective_constraints: EffectiveConstraints;
  constraints_clamped: boolean;
  untracked_allergens: string[];
  warnings: string[];
}

/**
 * Derive a user's "usuals" from past non-cancelled orders, re-checked against
 * current profile diet, allergens, city, restaurant open status, and live prices.
 * Read-only: only suggests safe, currently orderable items.
 */
export async function getUsuals(
  db: Database,
  userId: string,
  params: { restaurant_query?: string; limit?: number } & RequestConstraints = {},
): Promise<GetUsualsResult> {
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
        max_total: params.max_total,
        max_eta: params.max_eta,
      },
    },
  );

  const untracked = getUntrackedAllergens(effective.allergens);
  const warnings: string[] = [];
  if (untracked.length > 0) {
    warnings.push(
      `Cannot verify dishes for untracked allergen(s): ${untracked.join(", ")}. Returning zero safe usuals (fail closed).`,
    );
  }

  const pastOrders = await db
    .select({
      id: orders.id,
      restaurantId: orders.restaurantId,
      placedAt: orders.placedAt,
    })
    .from(orders)
    .where(and(eq(orders.userId, userId), ne(orders.status, "CANCELLED")))
    .orderBy(desc(orders.placedAt));

  if (pastOrders.length === 0) {
    return {
      has_history: false,
      usuals: [],
      filtered_out_count: 0,
      effective_constraints: effective,
      constraints_clamped: constraintsClamped,
      untracked_allergens: untracked,
      warnings,
    };
  }

  const orderIds = pastOrders.map((o) => o.id);
  const orderById = new Map(pastOrders.map((o) => [o.id, o]));
  const pastItems = await db
    .select({
      orderId: orderItems.orderId,
      dishId: orderItems.dishId,
      quantity: orderItems.quantity,
    })
    .from(orderItems)
    .where(inArray(orderItems.orderId, orderIds));

  // Aggregate per dish_id across non-cancelled orders.
  const aggMap = new Map<
    string,
    {
      dishId: string;
      orderIds: Set<string>;
      totalQuantity: number;
      lastQuantity: number;
      lastOrderedAt: Date;
    }
  >();

  for (const item of pastItems) {
    const ord = orderById.get(item.orderId);
    if (!ord) continue;
    const prev = aggMap.get(item.dishId);
    if (!prev) {
      aggMap.set(item.dishId, {
        dishId: item.dishId,
        orderIds: new Set([item.orderId]),
        totalQuantity: item.quantity,
        lastQuantity: item.quantity,
        lastOrderedAt: ord.placedAt,
      });
    } else {
      prev.orderIds.add(item.orderId);
      prev.totalQuantity += item.quantity;
      if (ord.placedAt.getTime() > prev.lastOrderedAt.getTime()) {
        prev.lastOrderedAt = ord.placedAt;
        prev.lastQuantity = item.quantity;
      }
    }
  }

  const dishIds = Array.from(aggMap.keys());
  if (dishIds.length === 0) {
    return {
      has_history: false,
      usuals: [],
      filtered_out_count: 0,
      effective_constraints: effective,
      constraints_clamped: constraintsClamped,
      untracked_allergens: untracked,
      warnings,
    };
  }

  const liveDishes = await db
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
    })
    .from(dishes)
    .where(inArray(dishes.id, dishIds));

  const restIds = Array.from(new Set(liveDishes.map((d) => d.restaurantId)));
  // Explicit projection: NEVER select restaurants.description.
  const liveRestaurants = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      isOpen: restaurants.isOpen,
    })
    .from(restaurants)
    .where(inArray(restaurants.id, restIds));

  const restMap = new Map(liveRestaurants.map((r) => [r.id, r]));
  const restQueryLower = params.restaurant_query?.trim().toLowerCase() ?? "";
  const userCoords = { lat: profile.addressLat, lng: profile.addressLng };

  let filteredOutCount = 0;
  const candidates: UsualItemDTO[] = [];

  for (const d of liveDishes) {
    const agg = aggMap.get(d.id);
    const rest = restMap.get(d.restaurantId);
    if (!agg || !rest) {
      filteredOutCount += 1;
      continue;
    }
    if (restQueryLower && !rest.name.toLowerCase().includes(restQueryLower)) {
      continue;
    }
    if (rest.city !== profile.city || !rest.isOpen) {
      filteredOutCount += 1;
      continue;
    }
    if (!dishMatchesDiet({ vegType: d.vegType, jainFriendly: d.jainFriendly }, effective.diet)) {
      filteredOutCount += 1;
      continue;
    }
    if (!checkDishAllergens({ name: d.name, allergens: d.allergens }, effective.allergens).safe) {
      filteredOutCount += 1;
      continue;
    }

    const eta = computeEta({ lat: rest.lat, lng: rest.lng }, userCoords, [d.prepMinutes]).eta_minutes;
    if (effective.max_eta_minutes !== null && eta > effective.max_eta_minutes) {
      filteredOutCount += 1;
      continue;
    }
    if (effective.max_total_inr !== null && d.price > effective.max_total_inr) {
      filteredOutCount += 1;
      continue;
    }

    candidates.push({
      dish_id: d.id,
      dish_name: d.name,
      restaurant_id: rest.id,
      restaurant_name: rest.name,
      cuisine: rest.cuisine,
      current_price_inr: d.price,
      veg_type: d.vegType,
      jain_friendly: d.jainFriendly,
      spice_level: d.spiceLevel,
      allergens: d.allergens,
      eta_minutes: eta,
      order_count: agg.orderIds.size,
      total_quantity: agg.totalQuantity,
      last_quantity: agg.lastQuantity,
      last_ordered_at: agg.lastOrderedAt.toISOString(),
    });
  }

  candidates.sort((a, b) => {
    if (b.order_count !== a.order_count) return b.order_count - a.order_count;
    const tDiff = Date.parse(b.last_ordered_at) - Date.parse(a.last_ordered_at);
    if (tDiff !== 0) return tDiff;
    return b.total_quantity - a.total_quantity;
  });

  const limit = Math.min(10, Math.max(1, params.limit ?? 5));
  return {
    has_history: true,
    usuals: candidates.slice(0, limit),
    filtered_out_count: filteredOutCount,
    effective_constraints: effective,
    constraints_clamped: constraintsClamped,
    untracked_allergens: untracked,
    warnings,
  };
}
