import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/db";
import { agentSessions, cartItems, carts, dishes, profiles, restaurants } from "@/db/schema";
import { checkDishAllergens } from "./allergens";
import {
  DELIVERY_FEE_INR,
  MAX_ITEM_QUANTITY,
  type Diet,
} from "./constants";
import {
  resolveEffectiveConstraints,
  tightenCartConstraints,
  type EffectiveConstraints,
  type PersistedCartConstraints,
  type RequestConstraints,
} from "./constraints";
import { dishMatchesDiet } from "./diet";
import { computeEta } from "./eta";
import { CoreError } from "./users";

export interface CartItemDTO {
  dish_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[] | null;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
  prep_minutes: number;
  rating: number;
}

export interface CartDTO {
  cart_id: string | null;
  version: number;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    is_open: boolean;
    rating: number;
    open_hours: string;
    price_band: number;
    distance_km: number;
    travel_minutes: number;
  } | null;
  items: CartItemDTO[];
  item_count: number;
  subtotal_inr: number;
  delivery_fee_inr: number;
  total_inr: number;
  prep_minutes: number;
  eta_minutes: number | null;
  persisted_constraints: {
    diet: Diet | null;
    allergens: string[];
    max_total_inr: number | null;
    max_eta_minutes: number | null;
  };
  effective_constraints: EffectiveConstraints;
  constraints_clamped: boolean;
}

export type TxOrDb = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

export function readPersistedConstraints(cart: typeof carts.$inferSelect): PersistedCartConstraints {
  return {
    constraintDiet: (cart.constraintDiet as Diet | null) ?? null,
    constraintAllergens: cart.constraintAllergens ?? [],
    constraintMaxTotalInr: cart.constraintMaxTotalInr ?? null,
    constraintMaxEtaMinutes: cart.constraintMaxEtaMinutes ?? null,
  };
}

export function clearedConstraintColumns() {
  return {
    restaurantId: null,
    constraintDiet: null,
    constraintAllergens: [] as string[],
    constraintMaxTotalInr: null,
    constraintMaxEtaMinutes: null,
  };
}

/**
 * Race-safe creation + row lock for a user's single active cart.
 * Two simultaneous first adds will hit ON CONFLICT DO NOTHING on the partial
 * unique index, then serialize cleanly on SELECT ... FOR UPDATE.
 */
export async function ensureLockedActiveCart(
  tx: TxOrDb,
  userId: string,
): Promise<typeof carts.$inferSelect> {
  await tx.execute(
    sql`INSERT INTO carts (user_id, status, version) VALUES (${userId}, 'active', 1) ON CONFLICT (user_id) WHERE status = 'active' DO NOTHING`,
  );

  const [cart] = await tx
    .select()
    .from(carts)
    .where(and(eq(carts.userId, userId), eq(carts.status, "active")))
    .for("update")
    .limit(1);

  if (!cart) {
    throw new Error("Failed to acquire active cart lock.");
  }

  return cart;
}

export async function getLockedActiveCart(
  tx: TxOrDb,
  userId: string,
): Promise<typeof carts.$inferSelect | null> {
  const [cart] = await tx
    .select()
    .from(carts)
    .where(and(eq(carts.userId, userId), eq(carts.status, "active")))
    .for("update")
    .limit(1);

  return cart ?? null;
}

export function assertRestaurantInProfileCity(
  restaurant: { id: string; name: string; city: string },
  profileCity: string,
): void {
  if (restaurant.city !== profileCity) {
    throw new CoreError(
      "CITY_MISMATCH",
      `Restaurant "${restaurant.name}" is in ${restaurant.city}, outside your profile city (${profileCity}).`,
      409,
      {
        restaurant_id: restaurant.id,
        restaurant_city: restaurant.city,
        profile_city: profileCity,
      },
    );
  }
}

export function assertDishAndRestaurantSafe(
  restaurant: { id: string; name: string; isOpen: boolean },
  dish: { id: string; name: string; vegType: string; jainFriendly: boolean; allergens: string[] | null },
  effective: EffectiveConstraints,
): void {
  if (!restaurant.isOpen) {
    throw new CoreError(
      "RESTAURANT_CLOSED",
      `Restaurant "${restaurant.name}" is currently closed and cannot take orders.`,
      409,
      { restaurant_id: restaurant.id },
    );
  }

  if (!dishMatchesDiet({ vegType: dish.vegType, jainFriendly: dish.jainFriendly }, effective.diet)) {
    throw new CoreError(
      "DIET_VIOLATION",
      `Dish "${dish.name}" (${dish.vegType}, jain_friendly=${dish.jainFriendly}) violates the active diet constraint "${effective.diet}".`,
      409,
      { dish_id: dish.id, dish_name: dish.name, diet: effective.diet },
    );
  }

  const allergenCheck = checkDishAllergens(
    { name: dish.name, allergens: dish.allergens },
    effective.allergens,
  );
  if (!allergenCheck.safe) {
    throw new CoreError(allergenCheck.code, allergenCheck.reason, 409, {
      dish_id: dish.id,
      dish_name: dish.name,
      ...(allergenCheck.matchedAllergens ? { allergens: allergenCheck.matchedAllergens } : {}),
    });
  }
}

export function assertHardLimits(
  totalInr: number,
  etaMinutes: number,
  effective: EffectiveConstraints,
): void {
  if (effective.max_total_inr !== null && totalInr > effective.max_total_inr) {
    throw new CoreError(
      "MAX_TOTAL_EXCEEDED",
      `Order total ₹${totalInr} exceeds the stated maximum limit of ₹${effective.max_total_inr}.`,
      409,
      { total_inr: totalInr, max_total_inr: effective.max_total_inr },
    );
  }

  if (effective.max_eta_minutes !== null && etaMinutes > effective.max_eta_minutes) {
    throw new CoreError(
      "MAX_ETA_EXCEEDED",
      `Estimated delivery time ${etaMinutes} min exceeds the stated maximum limit of ${effective.max_eta_minutes} min.`,
      409,
      { eta_minutes: etaMinutes, max_eta_minutes: effective.max_eta_minutes },
    );
  }
}

async function buildCartDTO(
  tx: TxOrDb,
  profile: { diet: string; allergens: string[]; addressLat: number; addressLng: number },
  cart: typeof carts.$inferSelect | null,
  constraintsClamped: boolean = false,
): Promise<CartDTO> {
  const persisted = cart
    ? readPersistedConstraints(cart)
    : {
        constraintDiet: null,
        constraintAllergens: [],
        constraintMaxTotalInr: null,
        constraintMaxEtaMinutes: null,
      };

  const { effective } = resolveEffectiveConstraints(
    { diet: profile.diet as Diet, allergens: profile.allergens },
    { cart: persisted },
  );

  if (!cart) {
    return {
      cart_id: null,
      version: 0,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal_inr: 0,
      delivery_fee_inr: DELIVERY_FEE_INR,
      total_inr: 0,
      prep_minutes: 0,
      eta_minutes: null,
      persisted_constraints: {
        diet: null,
        allergens: [],
        max_total_inr: null,
        max_eta_minutes: null,
      },
      effective_constraints: effective,
      constraints_clamped: constraintsClamped,
    };
  }

  const itemRows = await tx
    .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
    .from(cartItems)
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(cartItems.dishId);

  if (itemRows.length === 0 || !cart.restaurantId) {
    return {
      cart_id: cart.id,
      version: cart.version,
      restaurant: null,
      items: [],
      item_count: 0,
      subtotal_inr: 0,
      delivery_fee_inr: DELIVERY_FEE_INR,
      total_inr: 0,
      prep_minutes: 0,
      eta_minutes: null,
      persisted_constraints: {
        diet: persisted.constraintDiet,
        allergens: persisted.constraintAllergens,
        max_total_inr: persisted.constraintMaxTotalInr,
        max_eta_minutes: persisted.constraintMaxEtaMinutes,
      },
      effective_constraints: effective,
      constraints_clamped: constraintsClamped,
    };
  }

  // Explicit projection: NEVER select restaurants.description.
  const [restaurant] = await tx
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
    .where(eq(restaurants.id, cart.restaurantId))
    .limit(1);

  const dishIds = itemRows.map((i) => i.dishId);
  const dishRows = await tx
    .select({
      id: dishes.id,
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
    .where(inArray(dishes.id, dishIds));

  const dishMap = new Map(dishRows.map((d) => [d.id, d]));

  const items: CartItemDTO[] = [];
  let subtotal = 0;
  let itemCount = 0;
  const prepList: number[] = [];

  for (const row of itemRows) {
    const d = dishMap.get(row.dishId);
    if (!d) continue;
    const lineTotal = d.price * row.quantity;
    subtotal += lineTotal;
    itemCount += row.quantity;
    prepList.push(d.prepMinutes);
    items.push({
      dish_id: d.id,
      name: d.name,
      veg_type: d.vegType,
      jain_friendly: d.jainFriendly,
      spice_level: d.spiceLevel,
      allergens: d.allergens,
      unit_price_inr: d.price,
      quantity: row.quantity,
      line_total_inr: lineTotal,
      prep_minutes: d.prepMinutes,
      rating: d.rating,
    });
  }

  const etaInfo = restaurant
    ? computeEta(
        { lat: restaurant.lat, lng: restaurant.lng },
        { lat: profile.addressLat, lng: profile.addressLng },
        prepList,
      )
    : null;

  return {
    cart_id: cart.id,
    version: cart.version,
    restaurant: restaurant
      ? {
          id: restaurant.id,
          name: restaurant.name,
          city: restaurant.city,
          cuisine: restaurant.cuisine,
          is_open: restaurant.isOpen,
          rating: restaurant.rating,
          open_hours: restaurant.openHours,
          price_band: restaurant.priceBand,
          distance_km: etaInfo!.distance_km,
          travel_minutes: etaInfo!.travel_minutes,
        }
      : null,
    items,
    item_count: itemCount,
    subtotal_inr: subtotal,
    delivery_fee_inr: DELIVERY_FEE_INR,
    total_inr: subtotal + DELIVERY_FEE_INR,
    prep_minutes: etaInfo?.prep_minutes ?? 0,
    eta_minutes: etaInfo?.eta_minutes ?? null,
    persisted_constraints: {
      diet: persisted.constraintDiet,
      allergens: persisted.constraintAllergens,
      max_total_inr: persisted.constraintMaxTotalInr,
      max_eta_minutes: persisted.constraintMaxEtaMinutes,
    },
    effective_constraints: effective,
    constraints_clamped: constraintsClamped,
  };
}

export async function viewCart(db: Database, userId: string): Promise<CartDTO> {
  const [profile] = await db
    .select({
      diet: profiles.diet,
      allergens: profiles.allergens,
      addressLat: profiles.addressLat,
      addressLng: profiles.addressLng,
    })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  if (!profile) {
    throw new CoreError("NOT_FOUND", "Profile not found.", 404);
  }

  const [cart] = await db
    .select()
    .from(carts)
    .where(and(eq(carts.userId, userId), eq(carts.status, "active")))
    .limit(1);

  return buildCartDTO(db, profile, cart ?? null, false);
}

const GUARDRAIL_ERROR_CODES = new Set([
  "CITY_MISMATCH",
  "RESTAURANT_CLOSED",
  "DIET_VIOLATION",
  "ALLERGEN_CONFLICT",
  "FISH_NAME_MATCH",
  "ALLERGEN_DATA_MISSING",
  "UNTRACKED_ALLERGEN",
  "DIFFERENT_RESTAURANT",
  "MAX_TOTAL_EXCEEDED",
  "MAX_ETA_EXCEEDED",
]);

function isGuardrailError(err: unknown): err is CoreError {
  return err instanceof CoreError && GUARDRAIL_ERROR_CODES.has(err.code);
}

async function persistTightenedConstraintsOnly(
  tx: TxOrDb,
  cartId: string,
  next: PersistedCartConstraints,
): Promise<void> {
  await tx
    .update(carts)
    .set({
      constraintDiet: next.constraintDiet,
      constraintAllergens: next.constraintAllergens,
      constraintMaxTotalInr: next.constraintMaxTotalInr,
      constraintMaxEtaMinutes: next.constraintMaxEtaMinutes,
      updatedAt: new Date(),
    })
    .where(eq(carts.id, cartId));
}

export async function addToCart(
  db: Database,
  userId: string,
  input: { dish_id: string; quantity: number } & RequestConstraints,
): Promise<CartDTO> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_ITEM_QUANTITY) {
    throw new CoreError(
      "QUANTITY_LIMIT_EXCEEDED",
      `Quantity must be an integer between 1 and ${MAX_ITEM_QUANTITY}.`,
      400,
    );
  }

  const outcome = await db.transaction(
    async (tx): Promise<{ cart: CartDTO } | { rejected: CoreError }> => {
      // Lock order: profile (FOR SHARE) -> cart (FOR UPDATE)
      const [profile] = await tx
        .select({
          city: profiles.city,
          diet: profiles.diet,
          allergens: profiles.allergens,
          addressLat: profiles.addressLat,
          addressLng: profiles.addressLng,
        })
        .from(profiles)
        .where(eq(profiles.userId, userId))
        .for("share")
        .limit(1);

      if (!profile) {
        throw new CoreError("NOT_FOUND", "Profile not found.", 404);
      }

      const cart = await ensureLockedActiveCart(tx, userId);

      const [dish] = await tx
        .select({
          id: dishes.id,
          restaurantId: dishes.restaurantId,
          name: dishes.name,
          vegType: dishes.vegType,
          jainFriendly: dishes.jainFriendly,
          allergens: dishes.allergens,
          price: dishes.price,
          prepMinutes: dishes.prepMinutes,
        })
        .from(dishes)
        .where(eq(dishes.id, input.dish_id))
        .limit(1);

      if (!dish) {
        throw new CoreError("NOT_FOUND", `Dish "${input.dish_id}" not found.`, 404);
      }

      // Explicit projection: NEVER select restaurants.description.
      const [restaurant] = await tx
        .select({
          id: restaurants.id,
          name: restaurants.name,
          city: restaurants.city,
          lat: restaurants.lat,
          lng: restaurants.lng,
          isOpen: restaurants.isOpen,
        })
        .from(restaurants)
        .where(eq(restaurants.id, dish.restaurantId))
        .limit(1);

      if (!restaurant) {
        throw new CoreError("NOT_FOUND", `Restaurant "${dish.restaurantId}" not found.`, 404);
      }

      const persistedBefore = readPersistedConstraints(cart);
      const tightened = tightenCartConstraints(persistedBefore, input);
      const { effective, constraintsClamped } = resolveEffectiveConstraints(
        { diet: profile.diet as Diet, allergens: profile.allergens },
        { cart: persistedBefore, request: input },
      );

      try {
        assertRestaurantInProfileCity(restaurant, profile.city);

        if (cart.restaurantId !== null && cart.restaurantId !== dish.restaurantId) {
          throw new CoreError(
            "DIFFERENT_RESTAURANT",
            "Your cart already contains items from another restaurant. Clear the cart first before switching restaurants.",
            409,
            { cart_restaurant_id: cart.restaurantId, dish_restaurant_id: dish.restaurantId },
          );
        }

        const existingItems = await tx
          .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
          .from(cartItems)
          .where(eq(cartItems.cartId, cart.id));

        const existingMap = new Map(existingItems.map((i) => [i.dishId, i.quantity]));
        const nextQty = (existingMap.get(dish.id) ?? 0) + input.quantity;
        if (nextQty > MAX_ITEM_QUANTITY) {
          throw new CoreError(
            "QUANTITY_LIMIT_EXCEEDED",
            `Total quantity for "${dish.name}" cannot exceed ${MAX_ITEM_QUANTITY} (currently ${existingMap.get(dish.id) ?? 0}, attempted +${input.quantity}).`,
            400,
            { dish_id: dish.id, max_quantity: MAX_ITEM_QUANTITY },
          );
        }
        existingMap.set(dish.id, nextQty);

        const allDishIds = Array.from(existingMap.keys());
        const allDishes = await tx
          .select({
            id: dishes.id,
            restaurantId: dishes.restaurantId,
            name: dishes.name,
            vegType: dishes.vegType,
            jainFriendly: dishes.jainFriendly,
            allergens: dishes.allergens,
            price: dishes.price,
            prepMinutes: dishes.prepMinutes,
          })
          .from(dishes)
          .where(inArray(dishes.id, allDishIds));

        if (allDishes.length !== allDishIds.length) {
          throw new CoreError("DISH_UNAVAILABLE", "One or more cart dishes are no longer available.", 409);
        }

        let subtotal = 0;
        const prepList: number[] = [];
        for (const d of allDishes) {
          if (d.restaurantId !== restaurant.id) {
            throw new CoreError("DISH_UNAVAILABLE", "A cart dish no longer belongs to this restaurant.", 409);
          }
          assertDishAndRestaurantSafe(restaurant, d, effective);
          subtotal += d.price * (existingMap.get(d.id) ?? 0);
          prepList.push(d.prepMinutes);
        }

        const etaInfo = computeEta(
          { lat: restaurant.lat, lng: restaurant.lng },
          { lat: profile.addressLat, lng: profile.addressLng },
          prepList,
        );
        assertHardLimits(subtotal + DELIVERY_FEE_INR, etaInfo.eta_minutes, effective);

        await tx
          .insert(cartItems)
          .values({ cartId: cart.id, dishId: dish.id, quantity: nextQty })
          .onConflictDoUpdate({
            target: [cartItems.cartId, cartItems.dishId],
            set: { quantity: nextQty },
          });

        const [updatedCart] = await tx
          .update(carts)
          .set({
            restaurantId: restaurant.id,
            version: cart.version + 1,
            constraintDiet: tightened.next.constraintDiet,
            constraintAllergens: tightened.next.constraintAllergens,
            constraintMaxTotalInr: tightened.next.constraintMaxTotalInr,
            constraintMaxEtaMinutes: tightened.next.constraintMaxEtaMinutes,
            updatedAt: new Date(),
          })
          .where(eq(carts.id, cart.id))
          .returning();

        await tx
          .update(agentSessions)
          .set({ pendingConfirmation: null, updatedAt: new Date() })
          .where(eq(agentSessions.userId, userId));

        return {
          cart: await buildCartDTO(
            tx,
            profile,
            updatedCart ?? cart,
            constraintsClamped || tightened.clamped,
          ),
        };
      } catch (err) {
        if (isGuardrailError(err)) {
          // Commit tightened constraints while leaving cart items and restaurant_id untouched.
          await persistTightenedConstraintsOnly(tx, cart.id, tightened.next);
          return { rejected: err };
        }
        throw err;
      }
    },
  );

  if ("rejected" in outcome) {
    throw outcome.rejected;
  }
  return outcome.cart;
}

export async function updateCartItem(
  db: Database,
  userId: string,
  input: { dish_id: string; quantity: number } & RequestConstraints,
): Promise<CartDTO> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_ITEM_QUANTITY) {
    throw new CoreError(
      "QUANTITY_LIMIT_EXCEEDED",
      `Quantity must be an integer between 1 and ${MAX_ITEM_QUANTITY}.`,
      400,
    );
  }

  const outcome = await db.transaction(
    async (tx): Promise<{ cart: CartDTO } | { rejected: CoreError }> => {
      // Lock order: profile (FOR SHARE) -> cart (FOR UPDATE)
      const [profile] = await tx
        .select({
          city: profiles.city,
          diet: profiles.diet,
          allergens: profiles.allergens,
          addressLat: profiles.addressLat,
          addressLng: profiles.addressLng,
        })
        .from(profiles)
        .where(eq(profiles.userId, userId))
        .for("share")
        .limit(1);

      if (!profile) {
        throw new CoreError("NOT_FOUND", "Profile not found.", 404);
      }

      const cart = await getLockedActiveCart(tx, userId);
      if (!cart || !cart.restaurantId) {
        throw new CoreError("NOT_FOUND", `Dish "${input.dish_id}" is not in your cart.`, 404);
      }

      const existingItems = await tx
        .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
        .from(cartItems)
        .where(eq(cartItems.cartId, cart.id));

      const existingMap = new Map(existingItems.map((i) => [i.dishId, i.quantity]));
      if (!existingMap.has(input.dish_id)) {
        throw new CoreError("NOT_FOUND", `Dish "${input.dish_id}" is not in your cart.`, 404);
      }
      existingMap.set(input.dish_id, input.quantity);

      // Explicit projection: NEVER select restaurants.description.
      const [restaurant] = await tx
        .select({
          id: restaurants.id,
          name: restaurants.name,
          city: restaurants.city,
          lat: restaurants.lat,
          lng: restaurants.lng,
          isOpen: restaurants.isOpen,
        })
        .from(restaurants)
        .where(eq(restaurants.id, cart.restaurantId))
        .limit(1);

      if (!restaurant) {
        throw new CoreError("RESTAURANT_CLOSED", "Restaurant is no longer available.", 409);
      }

      const persistedBefore = readPersistedConstraints(cart);
      const tightened = tightenCartConstraints(persistedBefore, input);
      const { effective, constraintsClamped } = resolveEffectiveConstraints(
        { diet: profile.diet as Diet, allergens: profile.allergens },
        { cart: persistedBefore, request: input },
      );

      try {
        assertRestaurantInProfileCity(restaurant, profile.city);
        const allDishIds = Array.from(existingMap.keys());
        const allDishes = await tx
          .select({
            id: dishes.id,
            restaurantId: dishes.restaurantId,
            name: dishes.name,
            vegType: dishes.vegType,
            jainFriendly: dishes.jainFriendly,
            allergens: dishes.allergens,
            price: dishes.price,
            prepMinutes: dishes.prepMinutes,
          })
          .from(dishes)
          .where(inArray(dishes.id, allDishIds));

        if (allDishes.length !== allDishIds.length) {
          throw new CoreError("DISH_UNAVAILABLE", "One or more cart dishes are no longer available.", 409);
        }

        let subtotal = 0;
        const prepList: number[] = [];
        for (const d of allDishes) {
          if (d.restaurantId !== restaurant.id) {
            throw new CoreError("DISH_UNAVAILABLE", "A cart dish no longer belongs to this restaurant.", 409);
          }
          assertDishAndRestaurantSafe(restaurant, d, effective);
          subtotal += d.price * (existingMap.get(d.id) ?? 0);
          prepList.push(d.prepMinutes);
        }

        const etaInfo = computeEta(
          { lat: restaurant.lat, lng: restaurant.lng },
          { lat: profile.addressLat, lng: profile.addressLng },
          prepList,
        );
        assertHardLimits(subtotal + DELIVERY_FEE_INR, etaInfo.eta_minutes, effective);

        await tx
          .update(cartItems)
          .set({ quantity: input.quantity })
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, input.dish_id)));

        const [updatedCart] = await tx
          .update(carts)
          .set({
            version: cart.version + 1,
            constraintDiet: tightened.next.constraintDiet,
            constraintAllergens: tightened.next.constraintAllergens,
            constraintMaxTotalInr: tightened.next.constraintMaxTotalInr,
            constraintMaxEtaMinutes: tightened.next.constraintMaxEtaMinutes,
            updatedAt: new Date(),
          })
          .where(eq(carts.id, cart.id))
          .returning();

        await tx
          .update(agentSessions)
          .set({ pendingConfirmation: null, updatedAt: new Date() })
          .where(eq(agentSessions.userId, userId));

        return {
          cart: await buildCartDTO(
            tx,
            profile,
            updatedCart ?? cart,
            constraintsClamped || tightened.clamped,
          ),
        };
      } catch (err) {
        if (isGuardrailError(err)) {
          // Commit tightened constraints while leaving cart items untouched.
          await persistTightenedConstraintsOnly(tx, cart.id, tightened.next);
          return { rejected: err };
        }
        throw err;
      }
    },
  );

  if ("rejected" in outcome) {
    throw outcome.rejected;
  }
  return outcome.cart;
}

export async function removeFromCart(
  db: Database,
  userId: string,
  dishId: string,
  constraints: RequestConstraints = {},
): Promise<CartDTO> {
  return await db.transaction(async (tx) => {
    // Lock order: profile (FOR SHARE) -> cart (FOR UPDATE)
    const [profile] = await tx
      .select({
        diet: profiles.diet,
        allergens: profiles.allergens,
        addressLat: profiles.addressLat,
        addressLng: profiles.addressLng,
      })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for("share")
      .limit(1);

    if (!profile) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    const cart = await getLockedActiveCart(tx, userId);
    if (!cart) {
      throw new CoreError("NOT_FOUND", `Dish "${dishId}" is not in your cart.`, 404);
    }

    const persistedBefore = readPersistedConstraints(cart);
    const tightened = tightenCartConstraints(persistedBefore, constraints);

    const deleted = await tx
      .delete(cartItems)
      .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.dishId, dishId)))
      .returning({ dishId: cartItems.dishId });

    if (deleted.length === 0) {
      throw new CoreError("NOT_FOUND", `Dish "${dishId}" is not in your cart.`, 404);
    }

    const remaining = await tx
      .select({ dishId: cartItems.dishId })
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .limit(1);

    const isNowEmpty = remaining.length === 0;
    const [updatedCart] = await tx
      .update(carts)
      .set({
        // Removing the last item resets ONLY restaurant_id; persisted constraints stay.
        ...(isNowEmpty ? { restaurantId: null } : {}),
        constraintDiet: tightened.next.constraintDiet,
        constraintAllergens: tightened.next.constraintAllergens,
        constraintMaxTotalInr: tightened.next.constraintMaxTotalInr,
        constraintMaxEtaMinutes: tightened.next.constraintMaxEtaMinutes,
        version: cart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id))
      .returning();

    await tx
      .update(agentSessions)
      .set({ pendingConfirmation: null, updatedAt: new Date() })
      .where(eq(agentSessions.userId, userId));

    return buildCartDTO(tx, profile, updatedCart ?? cart, tightened.clamped);
  });
}

/**
 * Set a cart item's quantity, removing it when quantity is 0.
 * Used by MCP update_cart_item (REST PATCH keeps quantity >= 1).
 */
export async function setCartItemQuantity(
  db: Database,
  userId: string,
  input: { dish_id: string; quantity: number } & RequestConstraints,
): Promise<CartDTO> {
  if (input.quantity === 0) {
    return removeFromCart(db, userId, input.dish_id, input);
  }
  return updateCartItem(db, userId, input);
}

export async function clearCart(db: Database, userId: string): Promise<CartDTO> {
  return await db.transaction(async (tx) => {
    // Lock order: profile (FOR SHARE) -> cart (FOR UPDATE)
    const [profile] = await tx
      .select({
        diet: profiles.diet,
        allergens: profiles.allergens,
        addressLat: profiles.addressLat,
        addressLng: profiles.addressLng,
      })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for("share")
      .limit(1);

    if (!profile) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    const cart = await getLockedActiveCart(tx, userId);
    if (!cart) {
      return buildCartDTO(tx, profile, null, false);
    }

    await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));

    const [updatedCart] = await tx
      .update(carts)
      .set({
        ...clearedConstraintColumns(),
        version: cart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id))
      .returning();

    // Clearing the cart cancels pending confirmation and resets spoken constraints.
    await tx
      .update(agentSessions)
      .set({ pendingConfirmation: null, spokenConstraints: {}, updatedAt: new Date() })
      .where(eq(agentSessions.userId, userId));

    return buildCartDTO(tx, profile, updatedCart ?? cart, false);
  });
}
