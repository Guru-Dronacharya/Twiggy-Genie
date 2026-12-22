import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash"),
    isEval: boolean("is_eval").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_email_lower_uidx").on(sql`lower(${t.email})`),
    check(
      "users_password_required_unless_eval",
      sql`${t.isEval} = true OR ${t.passwordHash} IS NOT NULL`,
    ),
  ],
);

export const profiles = pgTable(
  "profiles",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    displayName: text("display_name"),
    city: text("city").notNull(),
    addressText: text("address_text").notNull(),
    addressLat: doublePrecision("address_lat").notNull(),
    addressLng: doublePrecision("address_lng").notNull(),
    diet: text("diet").notNull(),
    allergens: text("allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    defaultBudgetInr: integer("default_budget_inr"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "profiles_city_valid",
      sql`${t.city} IN ('Bengaluru','Chennai','Delhi','Hyderabad','Mumbai','Pune')`,
    ),
    check("profiles_address_lat_range", sql`${t.addressLat} BETWEEN -90 AND 90`),
    check("profiles_address_lng_range", sql`${t.addressLng} BETWEEN -180 AND 180`),
    check("profiles_diet_valid", sql`${t.diet} IN ('veg','jain','eggetarian','nonveg')`),
    check(
      "profiles_budget_positive",
      sql`${t.defaultBudgetInr} IS NULL OR ${t.defaultBudgetInr} > 0`,
    ),
  ],
);

export const tokens = pgTable(
  "tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    kind: text("kind").notNull(),
    label: text("label"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("tokens_kind_valid", sql`${t.kind} IN ('session','mcp','eval')`),
    index("tokens_user_kind_idx").on(t.userId, t.kind),
    index("tokens_active_hash_idx")
      .on(t.tokenHash)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

export const restaurants = pgTable(
  "restaurants",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city").notNull(),
    cuisine: text("cuisine").notNull(),
    description: text("description").notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    rating: doublePrecision("rating").notNull(),
    openHours: text("open_hours").notNull(),
    isOpen: boolean("is_open").notNull(),
    priceBand: integer("price_band").notNull(),
  },
  (t) => [
    check("restaurants_id_format", sql`${t.id} ~ '^R[0-9]{3}$'`),
    check("restaurants_lat_range", sql`${t.lat} BETWEEN -90 AND 90`),
    check("restaurants_lng_range", sql`${t.lng} BETWEEN -180 AND 180`),
    check("restaurants_rating_range", sql`${t.rating} BETWEEN 0 AND 5`),
    check("restaurants_price_band_range", sql`${t.priceBand} BETWEEN 1 AND 4`),
    index("restaurants_city_open_idx").on(t.city, t.isOpen),
    index("restaurants_city_cuisine_idx").on(t.city, t.cuisine),
    index("restaurants_city_rating_idx").on(t.city, t.rating),
  ],
);

export const dishes = pgTable(
  "dishes",
  {
    id: text("id").primaryKey(),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    vegType: text("veg_type").notNull(),
    jainFriendly: boolean("jain_friendly").notNull(),
    spiceLevel: integer("spice_level").notNull(),
    // Nullable on purpose: NULL means unknown/unverified allergen data (fail closed);
    // '{}' means explicitly listed as having none of the tracked allergens.
    allergens: text("allergens").array(),
    price: integer("price").notNull(),
    prepMinutes: integer("prep_minutes").notNull(),
    rating: doublePrecision("rating").notNull(),
  },
  (t) => [
    check("dishes_id_format", sql`${t.id} ~ '^D[0-9]{4}$'`),
    check("dishes_veg_type_valid", sql`${t.vegType} IN ('veg','egg','nonveg')`),
    check("dishes_jain_requires_veg", sql`NOT ${t.jainFriendly} OR ${t.vegType} = 'veg'`),
    check("dishes_spice_level_range", sql`${t.spiceLevel} BETWEEN 0 AND 5`),
    check("dishes_price_positive", sql`${t.price} > 0`),
    check("dishes_prep_minutes_positive", sql`${t.prepMinutes} > 0`),
    check("dishes_rating_range", sql`${t.rating} BETWEEN 0 AND 5`),
    index("dishes_restaurant_idx").on(t.restaurantId),
    index("dishes_veg_jain_idx").on(t.vegType, t.jainFriendly),
    index("dishes_price_idx").on(t.price),
    index("dishes_allergens_gin_idx").using("gin", t.allergens),
  ],
);

export const carts = pgTable(
  "carts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    restaurantId: text("restaurant_id").references(() => restaurants.id),
    status: text("status").notNull().default("active"),
    version: integer("version").notNull().default(1),
    constraintDiet: text("constraint_diet"),
    constraintAllergens: text("constraint_allergens")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    constraintMaxTotalInr: integer("constraint_max_total_inr"),
    constraintMaxEtaMinutes: integer("constraint_max_eta_minutes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("carts_status_valid", sql`${t.status} IN ('active','checked_out')`),
    check("carts_version_positive", sql`${t.version} > 0`),
    check(
      "carts_constraint_diet_valid",
      sql`${t.constraintDiet} IS NULL OR ${t.constraintDiet} IN ('veg','jain','eggetarian','nonveg')`,
    ),
    check(
      "carts_constraint_max_total_positive",
      sql`${t.constraintMaxTotalInr} IS NULL OR ${t.constraintMaxTotalInr} > 0`,
    ),
    check(
      "carts_constraint_max_eta_positive",
      sql`${t.constraintMaxEtaMinutes} IS NULL OR ${t.constraintMaxEtaMinutes} > 0`,
    ),
    uniqueIndex("carts_one_active_per_user_uidx")
      .on(t.userId)
      .where(sql`${t.status} = 'active'`),
  ],
);

export const cartItems = pgTable(
  "cart_items",
  {
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id),
    quantity: integer("quantity").notNull(),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.cartId, t.dishId] }),
    check("cart_items_quantity_positive", sql`${t.quantity} > 0`),
  ],
);

export const confirmations = pgTable(
  "confirmations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    cartId: uuid("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    cartVersion: integer("cart_version").notNull(),
    snapshotJson: jsonb("snapshot_json").notNull(),
    totalInr: integer("total_inr").notNull(),
    requiresHighValueConfirm: boolean("requires_high_value_confirm").notNull().default(false),
    highValueConfirmed: boolean("high_value_confirmed").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("confirmations_cart_version_positive", sql`${t.cartVersion} > 0`),
    check("confirmations_total_nonnegative", sql`${t.totalInr} >= 0`),
    index("confirmations_user_created_idx").on(t.userId, t.createdAt),
    index("confirmations_unconsumed_cart_idx")
      .on(t.cartId)
      .where(sql`${t.consumedAt} IS NULL`),
  ],
);

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    restaurantId: text("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "restrict" }),
    confirmationId: uuid("confirmation_id")
      .notNull()
      .unique()
      .references(() => confirmations.id, { onDelete: "restrict" }),
    status: text("status").notNull().default("PLACED"),
    subtotalInr: integer("subtotal_inr").notNull(),
    deliveryFeeInr: integer("delivery_fee_inr").notNull().default(0),
    totalInr: integer("total_inr").notNull(),
    etaMinutes: integer("eta_minutes").notNull(),
    deliveryAddressText: text("delivery_address_text").notNull(),
    deliveryLat: doublePrecision("delivery_lat").notNull(),
    deliveryLng: doublePrecision("delivery_lng").notNull(),
    placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "orders_status_valid",
      sql`${t.status} IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')`,
    ),
    check("orders_subtotal_nonnegative", sql`${t.subtotalInr} >= 0`),
    check("orders_delivery_fee_nonnegative", sql`${t.deliveryFeeInr} >= 0`),
    check("orders_total_matches", sql`${t.totalInr} = ${t.subtotalInr} + ${t.deliveryFeeInr}`),
    check("orders_eta_nonnegative", sql`${t.etaMinutes} >= 0`),
    index("orders_user_placed_idx").on(t.userId, t.placedAt),
    index("orders_status_idx").on(t.status),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    dishId: text("dish_id")
      .notNull()
      .references(() => dishes.id),
    dishNameSnapshot: text("dish_name_snapshot").notNull(),
    unitPriceInr: integer("unit_price_inr").notNull(),
    quantity: integer("quantity").notNull(),
    lineTotalInr: integer("line_total_inr").notNull(),
  },
  (t) => [
    check("order_items_unit_price_positive", sql`${t.unitPriceInr} > 0`),
    check("order_items_quantity_positive", sql`${t.quantity} > 0`),
    check(
      "order_items_line_total_matches",
      sql`${t.lineTotalInr} = ${t.unitPriceInr} * ${t.quantity}`,
    ),
  ],
);

export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    turnIndex: integer("turn_index").notNull().default(0),
    spokenConstraints: jsonb("spoken_constraints")
      .notNull()
      .default(sql`'{}'::jsonb`),
    pendingConfirmation: jsonb("pending_confirmation"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("agent_sessions_turn_index_nonnegative", sql`${t.turnIndex} >= 0`),
    index("agent_sessions_user_updated_idx").on(t.userId, t.updatedAt),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type ProfileRow = typeof profiles.$inferSelect;
export type TokenRow = typeof tokens.$inferSelect;
export type RestaurantRow = typeof restaurants.$inferSelect;
export type DishRow = typeof dishes.$inferSelect;
export type CartRow = typeof carts.$inferSelect;
export type CartItemRow = typeof cartItems.$inferSelect;
export type ConfirmationRow = typeof confirmations.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type OrderItemRow = typeof orderItems.$inferSelect;
export type AgentSessionRow = typeof agentSessions.$inferSelect;
