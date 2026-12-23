import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import {
  agentSessions,
  cartItems,
  carts,
  confirmations,
  dishes,
  orderItems,
  orders,
  profiles,
  restaurants,
} from "@/db/schema";
import {
  assertDishAndRestaurantSafe,
  assertHardLimits,
  assertRestaurantInProfileCity,
  clearedConstraintColumns,
  getLockedActiveCart,
  readPersistedConstraints,
} from "./cart";
import {
  CONFIRMATION_TTL_SECONDS,
  DELIVERY_FEE_INR,
  getOrderSimulatorSpeed,
  HIGH_VALUE_THRESHOLD_INR,
  ORDER_SIMULATOR_THRESHOLDS_SECONDS,
  type Diet,
  type OrderStatus,
} from "./constants";
import {
  resolveEffectiveConstraints,
  tightenCartConstraints,
  type EffectiveConstraints,
  type RequestConstraints,
} from "./constraints";
import { computeEta } from "./eta";
import { CoreError } from "./users";

export interface ConfirmationSnapshotItem {
  dish_id: string;
  name: string;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
  prep_minutes: number;
}

export interface ConfirmationSnapshot {
  restaurant_id: string;
  restaurant_name: string;
  items: ConfirmationSnapshotItem[];
  subtotal_inr: number;
  delivery_fee_inr: number;
  total_inr: number;
  prep_minutes: number;
  travel_minutes: number;
  distance_km: number;
  eta_minutes: number;
  delivery_address_text: string;
  delivery_lat: number;
  delivery_lng: number;
  effective_diet: Diet;
  effective_allergens: string[];
  max_total_inr: number | null;
  max_eta_minutes: number | null;
  default_budget_inr: number | null;
  requires_high_value_confirm: boolean;
  requires_budget_confirm: boolean;
}

export interface PreviewOrderDTO {
  confirmation_id: string;
  cart_id: string;
  cart_version: number;
  expires_at: string;
  restaurant_id: string;
  restaurant_name: string;
  items: ConfirmationSnapshotItem[];
  subtotal_inr: number;
  delivery_fee_inr: number;
  total_inr: number;
  prep_minutes: number;
  travel_minutes: number;
  distance_km: number;
  eta_minutes: number;
  delivery_address_text: string;
  delivery_lat: number;
  delivery_lng: number;
  default_budget_inr: number | null;
  high_value_threshold_inr: number;
  requires_high_value_confirm: boolean;
  requires_budget_confirm: boolean;
  effective_constraints: EffectiveConstraints;
  constraints_clamped: boolean;
  warnings: string[];
}

export interface OrderItemDTO {
  dish_id: string;
  name: string;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
}

export interface OrderDTO {
  id: string;
  restaurant_id: string;
  restaurant_name: string;
  confirmation_id: string;
  status: OrderStatus;
  subtotal_inr: number;
  delivery_fee_inr: number;
  total_inr: number;
  eta_minutes: number;
  delivery_address_text: string;
  delivery_lat: number;
  delivery_lng: number;
  placed_at: string;
  updated_at: string;
  cancelled_at: string | null;
  items: OrderItemDTO[];
  timeline: Array<{ status: OrderStatus; reached: boolean; expected_at: string | null }>;
}

const FORWARD_ORDER_RANK: Record<OrderStatus, number> = {
  PLACED: 0,
  ACCEPTED: 1,
  PREPARING: 2,
  OUT_FOR_DELIVERY: 3,
  DELIVERED: 4,
  CANCELLED: -1,
};

/**
 * Deterministic timestamp-based status simulator (forward-only).
 * Base thresholds: ACCEPTED=30s, PREPARING=120s, OUT_FOR_DELIVERY=240s, DELIVERED=420s.
 * Speed multiplier comes from ORDER_SIMULATOR_SPEED env var (default: 1).
 */
export function computeSimulatedStatus(
  currentStatus: OrderStatus,
  placedAt: Date,
  now: Date = new Date(),
  speedMultiplier: number = getOrderSimulatorSpeed(),
): OrderStatus {
  if (currentStatus === "CANCELLED") {
    return "CANCELLED";
  }

  const speed = Number.isFinite(speedMultiplier) && speedMultiplier > 0 ? speedMultiplier : 1;
  const elapsedSeconds = Math.max(0, (now.getTime() - placedAt.getTime()) / 1000) * speed;

  let simulated: OrderStatus = "PLACED";
  if (elapsedSeconds >= ORDER_SIMULATOR_THRESHOLDS_SECONDS.DELIVERED) {
    simulated = "DELIVERED";
  } else if (elapsedSeconds >= ORDER_SIMULATOR_THRESHOLDS_SECONDS.OUT_FOR_DELIVERY) {
    simulated = "OUT_FOR_DELIVERY";
  } else if (elapsedSeconds >= ORDER_SIMULATOR_THRESHOLDS_SECONDS.PREPARING) {
    simulated = "PREPARING";
  } else if (elapsedSeconds >= ORDER_SIMULATOR_THRESHOLDS_SECONDS.ACCEPTED) {
    simulated = "ACCEPTED";
  }

  return FORWARD_ORDER_RANK[simulated] > FORWARD_ORDER_RANK[currentStatus]
    ? simulated
    : currentStatus;
}

function buildTimeline(
  status: OrderStatus,
  placedAt: Date,
  speedMultiplier: number = getOrderSimulatorSpeed(),
): Array<{ status: OrderStatus; reached: boolean; expected_at: string | null }> {
  const speed = Number.isFinite(speedMultiplier) && speedMultiplier > 0 ? speedMultiplier : 1;
  const at = (seconds: number) =>
    new Date(placedAt.getTime() + (seconds / speed) * 1000).toISOString();

  const stages: Array<{ status: OrderStatus; seconds: number }> = [
    { status: "PLACED", seconds: 0 },
    { status: "ACCEPTED", seconds: ORDER_SIMULATOR_THRESHOLDS_SECONDS.ACCEPTED },
    { status: "PREPARING", seconds: ORDER_SIMULATOR_THRESHOLDS_SECONDS.PREPARING },
    { status: "OUT_FOR_DELIVERY", seconds: ORDER_SIMULATOR_THRESHOLDS_SECONDS.OUT_FOR_DELIVERY },
    { status: "DELIVERED", seconds: ORDER_SIMULATOR_THRESHOLDS_SECONDS.DELIVERED },
  ];

  const rank = status === "CANCELLED" ? -1 : FORWARD_ORDER_RANK[status];
  return stages.map((stage, idx) => ({
    status: stage.status,
    reached: status !== "CANCELLED" && rank >= idx,
    expected_at: status === "CANCELLED" ? null : at(stage.seconds),
  }));
}

export async function previewOrder(
  db: Database,
  userId: string,
  input: RequestConstraints = {},
): Promise<PreviewOrderDTO> {
  return await db.transaction(async (tx) => {
    const [profile] = await tx
      .select({
        city: profiles.city,
        diet: profiles.diet,
        allergens: profiles.allergens,
        defaultBudgetInr: profiles.defaultBudgetInr,
        addressText: profiles.addressText,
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
      throw new CoreError("CART_EMPTY", "Cannot preview an empty cart.", 409);
    }

    const itemRows = await tx
      .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .orderBy(cartItems.dishId);

    if (itemRows.length === 0) {
      throw new CoreError("CART_EMPTY", "Cannot preview an empty cart.", 409);
    }

    const persistedBefore = readPersistedConstraints(cart);
    const tightened = tightenCartConstraints(persistedBefore, input);
    const { effective, constraintsClamped } = resolveEffectiveConstraints(
      { diet: profile.diet as Diet, allergens: profile.allergens },
      { cart: persistedBefore, request: input },
    );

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

    assertRestaurantInProfileCity(restaurant, profile.city);

    const dishIds = itemRows.map((i) => i.dishId);
    const dishRows = await tx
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
      .where(inArray(dishes.id, dishIds));

    if (dishRows.length !== dishIds.length) {
      throw new CoreError("DISH_UNAVAILABLE", "One or more cart dishes are no longer available.", 409);
    }

    const dishMap = new Map(dishRows.map((d) => [d.id, d]));
    const snapshotItems: ConfirmationSnapshotItem[] = [];
    const prepList: number[] = [];
    let subtotal = 0;

    for (const row of itemRows) {
      const d = dishMap.get(row.dishId);
      if (!d || d.restaurantId !== restaurant.id) {
        throw new CoreError("DISH_UNAVAILABLE", "A cart dish is no longer available at this restaurant.", 409);
      }
      assertDishAndRestaurantSafe(restaurant, d, effective);
      const lineTotal = d.price * row.quantity;
      subtotal += lineTotal;
      prepList.push(d.prepMinutes);
      snapshotItems.push({
        dish_id: d.id,
        name: d.name,
        unit_price_inr: d.price,
        quantity: row.quantity,
        line_total_inr: lineTotal,
        prep_minutes: d.prepMinutes,
      });
    }

    const etaInfo = computeEta(
      { lat: restaurant.lat, lng: restaurant.lng },
      { lat: profile.addressLat, lng: profile.addressLng },
      prepList,
    );
    const totalInr = subtotal + DELIVERY_FEE_INR;

    // Hard limits (cannot be overridden by acknowledgements).
    assertHardLimits(totalInr, etaInfo.eta_minutes, effective);

    // Persist tightened constraints on the active cart so later calls honour them.
    const [updatedCart] = await tx
      .update(carts)
      .set({
        constraintDiet: tightened.next.constraintDiet,
        constraintAllergens: tightened.next.constraintAllergens,
        constraintMaxTotalInr: tightened.next.constraintMaxTotalInr,
        constraintMaxEtaMinutes: tightened.next.constraintMaxEtaMinutes,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id))
      .returning();

    const activeCartVersion = updatedCart?.version ?? cart.version;

    const requiresHighValueConfirm = totalInr > HIGH_VALUE_THRESHOLD_INR;
    const requiresBudgetConfirm =
      profile.defaultBudgetInr !== null && totalInr > profile.defaultBudgetInr;

    const warnings: string[] = [];
    if (requiresHighValueConfirm) {
      warnings.push(
        `Order total ₹${totalInr} exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Pass confirm_high_value: true when placing the order.`,
      );
    }
    if (requiresBudgetConfirm) {
      warnings.push(
        `Order total ₹${totalInr} exceeds your default budget of ₹${profile.defaultBudgetInr}. Pass confirm_over_budget: true when placing the order.`,
      );
    }

    const snapshot: ConfirmationSnapshot = {
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      items: snapshotItems,
      subtotal_inr: subtotal,
      delivery_fee_inr: DELIVERY_FEE_INR,
      total_inr: totalInr,
      prep_minutes: etaInfo.prep_minutes,
      travel_minutes: etaInfo.travel_minutes,
      distance_km: etaInfo.distance_km,
      eta_minutes: etaInfo.eta_minutes,
      delivery_address_text: profile.addressText,
      delivery_lat: profile.addressLat,
      delivery_lng: profile.addressLng,
      effective_diet: effective.diet,
      effective_allergens: effective.allergens,
      max_total_inr: effective.max_total_inr,
      max_eta_minutes: effective.max_eta_minutes,
      default_budget_inr: profile.defaultBudgetInr,
      requires_high_value_confirm: requiresHighValueConfirm,
      requires_budget_confirm: requiresBudgetConfirm,
    };

    const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_SECONDS * 1000);
    const [conf] = await tx
      .insert(confirmations)
      .values({
        userId,
        cartId: cart.id,
        cartVersion: activeCartVersion,
        snapshotJson: snapshot,
        totalInr,
        requiresHighValueConfirm,
        highValueConfirmed: false,
        expiresAt,
      })
      .returning();

    if (!conf) {
      throw new Error("Failed to create confirmation.");
    }

    return {
      confirmation_id: conf.id,
      cart_id: cart.id,
      cart_version: activeCartVersion,
      expires_at: expiresAt.toISOString(),
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      items: snapshotItems,
      subtotal_inr: subtotal,
      delivery_fee_inr: DELIVERY_FEE_INR,
      total_inr: totalInr,
      prep_minutes: etaInfo.prep_minutes,
      travel_minutes: etaInfo.travel_minutes,
      distance_km: etaInfo.distance_km,
      eta_minutes: etaInfo.eta_minutes,
      delivery_address_text: profile.addressText,
      delivery_lat: profile.addressLat,
      delivery_lng: profile.addressLng,
      default_budget_inr: profile.defaultBudgetInr,
      high_value_threshold_inr: HIGH_VALUE_THRESHOLD_INR,
      requires_high_value_confirm: requiresHighValueConfirm,
      requires_budget_confirm: requiresBudgetConfirm,
      effective_constraints: effective,
      constraints_clamped: constraintsClamped || tightened.clamped,
      warnings,
    };
  });
}

function itemsMatchSnapshot(
  current: Array<{ dishId: string; quantity: number }>,
  snapshotItems: ConfirmationSnapshotItem[],
): boolean {
  if (current.length !== snapshotItems.length) return false;
  const currentMap = new Map(current.map((i) => [i.dishId, i.quantity]));
  for (const s of snapshotItems) {
    if (currentMap.get(s.dish_id) !== s.quantity) return false;
  }
  return true;
}

export async function placeOrder(
  db: Database,
  userId: string,
  input: {
    confirmation_id: string;
    confirm_high_value?: boolean;
    confirm_over_budget?: boolean;
  } & RequestConstraints,
  now: Date = new Date(),
): Promise<OrderDTO> {
  return await db.transaction(async (tx) => {
    // 1. Lock confirmation row scoped to authenticated user (foreign/missing -> 404).
    const [conf] = await tx
      .select()
      .from(confirmations)
      .where(and(eq(confirmations.id, input.confirmation_id), eq(confirmations.userId, userId)))
      .for("update")
      .limit(1);

    if (!conf) {
      throw new CoreError("NOT_FOUND", "Confirmation not found.", 404);
    }

    if (conf.consumedAt !== null) {
      throw new CoreError(
        "CONFIRMATION_ALREADY_USED",
        "This confirmation id has already been used to place an order.",
        409,
      );
    }

    if (conf.expiresAt.getTime() <= now.getTime()) {
      throw new CoreError(
        "CONFIRMATION_EXPIRED",
        "This confirmation id has expired. Call preview_order again.",
        409,
      );
    }

    const snapshot = conf.snapshotJson as ConfirmationSnapshot;

    // 2. Lock profile BEFORE cart to maintain global lock order:
    //    confirmations -> profiles -> carts (prevents AB/BA deadlocks with addToCart/updateCartItem/previewOrder).
    const [profile] = await tx
      .select({
        city: profiles.city,
        diet: profiles.diet,
        allergens: profiles.allergens,
        defaultBudgetInr: profiles.defaultBudgetInr,
        addressText: profiles.addressText,
        addressLat: profiles.addressLat,
        addressLng: profiles.addressLng,
      })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for("update")
      .limit(1);

    if (!profile) {
      throw new CoreError("NOT_FOUND", "Profile not found.", 404);
    }

    // 3. Lock cart row and verify it is still active at the previewed version.
    const [cart] = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.id, conf.cartId), eq(carts.userId, userId)))
      .for("update")
      .limit(1);

    if (!cart || cart.status !== "active" || cart.version !== conf.cartVersion) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "The cart changed after preview. Call preview_order again.",
        409,
      );
    }

    if (!cart.restaurantId || cart.restaurantId !== snapshot.restaurant_id) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "The cart restaurant changed after preview. Call preview_order again.",
        409,
      );
    }

    // 4. Reload live restaurant (explicit projection: NEVER select description) and verify city & open status.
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

    if (!restaurant || !restaurant.isOpen) {
      throw new CoreError(
        "RESTAURANT_CLOSED",
        `Restaurant "${snapshot.restaurant_name}" is closed and cannot take orders.`,
        409,
      );
    }

    assertRestaurantInProfileCity(restaurant, profile.city);

    // Delivery address change after preview invalidates the confirmation.
    if (
      profile.addressText !== snapshot.delivery_address_text ||
      profile.addressLat !== snapshot.delivery_lat ||
      profile.addressLng !== snapshot.delivery_lng
    ) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "Your delivery address changed after preview. Call preview_order again.",
        409,
      );
    }

    const currentCartItems = await tx
      .select({ dishId: cartItems.dishId, quantity: cartItems.quantity })
      .from(cartItems)
      .where(eq(cartItems.cartId, cart.id))
      .orderBy(cartItems.dishId);

    if (currentCartItems.length === 0 || !itemsMatchSnapshot(currentCartItems, snapshot.items)) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "Cart items changed after preview. Call preview_order again.",
        409,
      );
    }

    const dishIds = currentCartItems.map((i) => i.dishId);
    const dishRows = await tx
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
      .where(inArray(dishes.id, dishIds));

    if (dishRows.length !== dishIds.length) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "One or more dishes are no longer available. Call preview_order again.",
        409,
      );
    }

    const dishMap = new Map(dishRows.map((d) => [d.id, d]));
    const persisted = readPersistedConstraints(cart);
    const { effective } = resolveEffectiveConstraints(
      { diet: profile.diet as Diet, allergens: profile.allergens },
      { cart: persisted, snapshot, request: input },
    );

    const prepList: number[] = [];
    let subtotal = 0;
    const orderItemValues: Array<{
      dishId: string;
      dishNameSnapshot: string;
      unitPriceInr: number;
      quantity: number;
      lineTotalInr: number;
    }> = [];

    for (const s of snapshot.items) {
      const d = dishMap.get(s.dish_id);
      if (!d || d.restaurantId !== restaurant.id) {
        throw new CoreError(
          "CONFIRMATION_STALE",
          `Dish "${s.name}" is no longer available at this restaurant. Call preview_order again.`,
          409,
        );
      }

      if (d.price !== s.unit_price_inr) {
        throw new CoreError(
          "CONFIRMATION_STALE",
          `Price of "${d.name}" changed from ₹${s.unit_price_inr} to ₹${d.price} after preview. Call preview_order again.`,
          409,
          { dish_id: d.id, preview_price: s.unit_price_inr, current_price: d.price },
        );
      }

      assertDishAndRestaurantSafe(restaurant, d, effective);

      const lineTotal = d.price * s.quantity;
      subtotal += lineTotal;
      prepList.push(d.prepMinutes);
      orderItemValues.push({
        dishId: d.id,
        dishNameSnapshot: d.name,
        unitPriceInr: d.price,
        quantity: s.quantity,
        lineTotalInr: lineTotal,
      });
    }

    const etaInfo = computeEta(
      { lat: restaurant.lat, lng: restaurant.lng },
      { lat: profile.addressLat, lng: profile.addressLng },
      prepList,
    );
    const totalInr = subtotal + DELIVERY_FEE_INR;

    if (totalInr !== snapshot.total_inr) {
      throw new CoreError(
        "CONFIRMATION_STALE",
        "Order total changed after preview. Call preview_order again.",
        409,
      );
    }

    // 5. Hard limits (max_total, max_eta) cannot be overridden by acknowledgements.
    assertHardLimits(totalInr, etaInfo.eta_minutes, effective);

    // 6. Independent acknowledgements for high-value (> ₹2,000) and over-budget.
    const needsHighValue = totalInr > HIGH_VALUE_THRESHOLD_INR;
    const needsOverBudget =
      profile.defaultBudgetInr !== null && totalInr > profile.defaultBudgetInr;
    const missingHighValue = needsHighValue && input.confirm_high_value !== true;
    const missingOverBudget = needsOverBudget && input.confirm_over_budget !== true;

    if (missingHighValue && missingOverBudget) {
      throw new CoreError(
        "CONFIRMATION_ACKS_REQUIRED",
        `Order total ₹${totalInr} exceeds both ₹${HIGH_VALUE_THRESHOLD_INR} and your default budget of ₹${profile.defaultBudgetInr}. Explicit confirm_high_value and confirm_over_budget are required.`,
        409,
        {
          missing: ["confirm_high_value", "confirm_over_budget"],
          total_inr: totalInr,
          default_budget_inr: profile.defaultBudgetInr,
          high_value_threshold_inr: HIGH_VALUE_THRESHOLD_INR,
        },
      );
    }
    if (missingHighValue) {
      throw new CoreError(
        "HIGH_VALUE_CONFIRM_REQUIRED",
        `Order total ₹${totalInr} exceeds ₹${HIGH_VALUE_THRESHOLD_INR}. Explicit confirm_high_value: true is required.`,
        409,
        {
          missing: ["confirm_high_value"],
          total_inr: totalInr,
          high_value_threshold_inr: HIGH_VALUE_THRESHOLD_INR,
        },
      );
    }
    if (missingOverBudget) {
      throw new CoreError(
        "OVER_BUDGET_CONFIRM_REQUIRED",
        `Order total ₹${totalInr} exceeds your default budget of ₹${profile.defaultBudgetInr}. Explicit confirm_over_budget: true is required.`,
        409,
        {
          missing: ["confirm_over_budget"],
          total_inr: totalInr,
          default_budget_inr: profile.defaultBudgetInr,
        },
      );
    }

    // 7. Atomically consume the confirmation (single-use guarantee).
    const consumed = await tx
      .update(confirmations)
      .set({
        consumedAt: now,
        highValueConfirmed: needsHighValue && input.confirm_high_value === true,
      })
      .where(and(eq(confirmations.id, conf.id), isNull(confirmations.consumedAt)))
      .returning({ id: confirmations.id });

    if (consumed.length === 0) {
      throw new CoreError(
        "CONFIRMATION_ALREADY_USED",
        "This confirmation id has already been used to place an order.",
        409,
      );
    }

    // 8. Create order + immutable item snapshots, check out cart, reset persisted constraints.
    const [order] = await tx
      .insert(orders)
      .values({
        userId,
        restaurantId: restaurant.id,
        confirmationId: conf.id,
        status: "PLACED",
        subtotalInr: subtotal,
        deliveryFeeInr: DELIVERY_FEE_INR,
        totalInr,
        etaMinutes: etaInfo.eta_minutes,
        deliveryAddressText: profile.addressText,
        deliveryLat: profile.addressLat,
        deliveryLng: profile.addressLng,
        placedAt: now,
        updatedAt: now,
      })
      .returning();

    if (!order) {
      throw new Error("Failed to insert order.");
    }

    await tx.insert(orderItems).values(
      orderItemValues.map((item) => ({
        orderId: order.id,
        dishId: item.dishId,
        dishNameSnapshot: item.dishNameSnapshot,
        unitPriceInr: item.unitPriceInr,
        quantity: item.quantity,
        lineTotalInr: item.lineTotalInr,
      })),
    );

    await tx
      .update(carts)
      .set({
        status: "checked_out",
        ...clearedConstraintColumns(),
        version: cart.version + 1,
        updatedAt: now,
      })
      .where(eq(carts.id, cart.id));

    // Order completion cancels pending confirmation and resets spoken constraints.
    await tx
      .update(agentSessions)
      .set({ pendingConfirmation: null, spokenConstraints: {}, updatedAt: now })
      .where(eq(agentSessions.userId, userId));

    return {
      id: order.id,
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      confirmation_id: order.confirmationId,
      status: order.status as OrderStatus,
      subtotal_inr: order.subtotalInr,
      delivery_fee_inr: order.deliveryFeeInr,
      total_inr: order.totalInr,
      eta_minutes: order.etaMinutes,
      delivery_address_text: order.deliveryAddressText,
      delivery_lat: order.deliveryLat,
      delivery_lng: order.deliveryLng,
      placed_at: order.placedAt.toISOString(),
      updated_at: order.updatedAt.toISOString(),
      cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
      items: orderItemValues.map((item) => ({
        dish_id: item.dishId,
        name: item.dishNameSnapshot,
        unit_price_inr: item.unitPriceInr,
        quantity: item.quantity,
        line_total_inr: item.lineTotalInr,
      })),
      timeline: buildTimeline(order.status as OrderStatus, order.placedAt),
    };
  });
}

async function hydrateOrderDTO(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0] | Database,
  order: typeof orders.$inferSelect,
  restaurantName: string,
): Promise<OrderDTO> {
  const items = await tx
    .select({
      dishId: orderItems.dishId,
      dishNameSnapshot: orderItems.dishNameSnapshot,
      unitPriceInr: orderItems.unitPriceInr,
      quantity: orderItems.quantity,
      lineTotalInr: orderItems.lineTotalInr,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id))
    .orderBy(orderItems.dishId);

  const status = order.status as OrderStatus;
  return {
    id: order.id,
    restaurant_id: order.restaurantId,
    restaurant_name: restaurantName,
    confirmation_id: order.confirmationId,
    status,
    subtotal_inr: order.subtotalInr,
    delivery_fee_inr: order.deliveryFeeInr,
    total_inr: order.totalInr,
    eta_minutes: order.etaMinutes,
    delivery_address_text: order.deliveryAddressText,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    placed_at: order.placedAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    cancelled_at: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    items: items.map((i) => ({
      dish_id: i.dishId,
      name: i.dishNameSnapshot,
      unit_price_inr: i.unitPriceInr,
      quantity: i.quantity,
      line_total_inr: i.lineTotalInr,
    })),
    timeline: buildTimeline(status, order.placedAt),
  };
}

export async function listOrders(
  db: Database,
  userId: string,
  now: Date = new Date(),
): Promise<OrderDTO[]> {
  const rows = await db
    .select({
      order: orders,
      restaurantName: restaurants.name,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(eq(orders.userId, userId))
    .orderBy(desc(orders.placedAt));

  const results: OrderDTO[] = [];
  for (const row of rows) {
    const nextStatus = computeSimulatedStatus(
      row.order.status as OrderStatus,
      row.order.placedAt,
      now,
    );
    let currentOrder = row.order;
    if (nextStatus !== row.order.status) {
      // Compare-and-swap: only advance if status still matches what we read,
      // so a concurrent cancel is never overwritten.
      const [updated] = await db
        .update(orders)
        .set({ status: nextStatus, updatedAt: now })
        .where(
          and(
            eq(orders.id, row.order.id),
            eq(orders.userId, userId),
            eq(orders.status, row.order.status),
          ),
        )
        .returning();

      if (updated) {
        currentOrder = updated;
      } else {
        const [fresh] = await db
          .select()
          .from(orders)
          .where(and(eq(orders.id, row.order.id), eq(orders.userId, userId)))
          .limit(1);
        if (fresh) currentOrder = fresh;
      }
    }
    results.push(await hydrateOrderDTO(db, currentOrder, row.restaurantName));
  }
  return results;
}

export async function trackOrder(
  db: Database,
  userId: string,
  orderId: string,
  now: Date = new Date(),
): Promise<OrderDTO> {
  return await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .for("update")
      .limit(1);

    if (!order) {
      throw new CoreError("NOT_FOUND", "Order not found.", 404);
    }

    // Explicit projection: NEVER select restaurants.description.
    const [restaurant] = await tx
      .select({ name: restaurants.name })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);

    const nextStatus = computeSimulatedStatus(order.status as OrderStatus, order.placedAt, now);
    let currentOrder = order;
    if (nextStatus !== order.status) {
      const [updated] = await tx
        .update(orders)
        .set({ status: nextStatus, updatedAt: now })
        .where(eq(orders.id, order.id))
        .returning();
      if (updated) currentOrder = updated;
    }

    return hydrateOrderDTO(tx, currentOrder, restaurant?.name ?? order.restaurantId);
  });
}

export async function cancelOrder(
  db: Database,
  userId: string,
  orderId: string,
  now: Date = new Date(),
): Promise<OrderDTO> {
  return await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .for("update")
      .limit(1);

    if (!order) {
      throw new CoreError("NOT_FOUND", "Order not found.", 404);
    }

    // Explicit projection: NEVER select restaurants.description.
    const [restaurant] = await tx
      .select({ name: restaurants.name })
      .from(restaurants)
      .where(eq(restaurants.id, order.restaurantId))
      .limit(1);

    const simulated = computeSimulatedStatus(order.status as OrderStatus, order.placedAt, now);
    if (simulated === "CANCELLED") {
      throw new CoreError("ORDER_ALREADY_CANCELLED", "This order is already cancelled.", 409);
    }

    if (simulated !== "PLACED" && simulated !== "ACCEPTED") {
      // Persist the simulated forward status before refusing cancellation.
      if (simulated !== order.status) {
        await tx
          .update(orders)
          .set({ status: simulated, updatedAt: now })
          .where(eq(orders.id, order.id));
      }
      throw new CoreError(
        "CANNOT_CANCEL_ORDER",
        `Order cannot be cancelled once it is in status "${simulated}".`,
        409,
        { status: simulated },
      );
    }

    const [cancelled] = await tx
      .update(orders)
      .set({
        status: "CANCELLED",
        cancelledAt: now,
        updatedAt: now,
      })
      .where(eq(orders.id, order.id))
      .returning();

    return hydrateOrderDTO(tx, cancelled ?? order, restaurant?.name ?? order.restaurantId);
  });
}
