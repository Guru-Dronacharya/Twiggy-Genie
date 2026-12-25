import { z } from "zod";
import { DIETS, MAX_ITEM_QUANTITY, ORDER_STATUSES, normalizeCity, type City } from "@/core/constants";

const cityInputSchema = z
  .string()
  .trim()
  .min(1)
  .transform((val, ctx): City => {
    const normalized = normalizeCity(val);
    if (!normalized) {
      ctx.addIssue({
        code: "custom",
        message: `Unsupported city "${val}". Expected one of: Bengaluru (or Bangalore), Chennai, Delhi, Hyderabad, Mumbai, Pune.`,
      });
      return z.NEVER;
    }
    return normalized;
  });

const effectiveConstraintsOutputSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string()),
  max_total_inr: z.number().int().nullable(),
  max_eta_minutes: z.number().int().nullable(),
});

const persistedConstraintsOutputSchema = z.object({
  diet: z.enum(DIETS).nullable(),
  allergens: z.array(z.string()),
  max_total_inr: z.number().int().nullable(),
  max_eta_minutes: z.number().int().nullable(),
});

const sampleDishOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.number().int(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  allergens: z.array(z.string()).nullable(),
  prep_minutes: z.number().int(),
  eta_minutes: z.number().int(),
  rating: z.number(),
});

const dishOutputSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  allergens: z.array(z.string()).nullable(),
  price: z.number().int(),
  prep_minutes: z.number().int(),
  rating: z.number(),
  eta_minutes: z.number().int(),
});

const cartItemOutputSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  allergens: z.array(z.string()).nullable(),
  unit_price_inr: z.number().int(),
  quantity: z.number().int(),
  line_total_inr: z.number().int(),
  prep_minutes: z.number().int(),
  rating: z.number(),
});

export const cartOutputSchema = z.object({
  cart_id: z.string().nullable(),
  version: z.number().int(),
  restaurant: z
    .object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      cuisine: z.string(),
      is_open: z.boolean(),
      rating: z.number(),
      open_hours: z.string(),
      price_band: z.number().int(),
      distance_km: z.number(),
      travel_minutes: z.number().int(),
    })
    .nullable(),
  items: z.array(cartItemOutputSchema),
  item_count: z.number().int(),
  subtotal_inr: z.number().int(),
  delivery_fee_inr: z.number().int(),
  total_inr: z.number().int(),
  prep_minutes: z.number().int(),
  eta_minutes: z.number().int().nullable(),
  persisted_constraints: persistedConstraintsOutputSchema,
  effective_constraints: effectiveConstraintsOutputSchema,
  constraints_clamped: z.boolean(),
});

const snapshotItemOutputSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  unit_price_inr: z.number().int(),
  quantity: z.number().int(),
  line_total_inr: z.number().int(),
  prep_minutes: z.number().int(),
});

export const previewOrderOutputSchema = z.object({
  confirmation_id: z.string(),
  cart_id: z.string(),
  cart_version: z.number().int(),
  expires_at: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  items: z.array(snapshotItemOutputSchema),
  subtotal_inr: z.number().int(),
  delivery_fee_inr: z.number().int(),
  total_inr: z.number().int(),
  prep_minutes: z.number().int(),
  travel_minutes: z.number().int(),
  distance_km: z.number(),
  eta_minutes: z.number().int(),
  delivery_address_text: z.string(),
  delivery_lat: z.number(),
  delivery_lng: z.number(),
  default_budget_inr: z.number().int().nullable(),
  high_value_threshold_inr: z.number().int(),
  requires_high_value_confirm: z.boolean(),
  requires_budget_confirm: z.boolean(),
  effective_constraints: effectiveConstraintsOutputSchema,
  constraints_clamped: z.boolean(),
  warnings: z.array(z.string()),
});

export const orderOutputSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  confirmation_id: z.string(),
  status: z.enum(ORDER_STATUSES),
  subtotal_inr: z.number().int(),
  delivery_fee_inr: z.number().int(),
  total_inr: z.number().int(),
  eta_minutes: z.number().int(),
  delivery_address_text: z.string(),
  delivery_lat: z.number(),
  delivery_lng: z.number(),
  placed_at: z.string(),
  updated_at: z.string(),
  cancelled_at: z.string().nullable(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      unit_price_inr: z.number().int(),
      quantity: z.number().int(),
      line_total_inr: z.number().int(),
    }),
  ),
  timeline: z.array(
    z.object({
      status: z.enum(ORDER_STATUSES),
      reached: z.boolean(),
      expected_at: z.string().nullable(),
    }),
  ),
});

export const searchRestaurantsInputSchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  city: cityInputSchema.optional(),
  cuisine: z.string().trim().min(1).max(100).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string()).optional(),
  min_price: z.number().int().min(0).optional(),
  max_price: z.number().int().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  max_eta: z.number().int().positive().optional(),
  only_open: z.boolean().optional(),
  price_band: z.number().int().min(1).max(4).optional(),
  sample_dish_limit: z.number().int().min(1).max(5).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
});

export const searchRestaurantsOutputSchema = z.object({
  restaurants: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      cuisine: z.string(),
      lat: z.number(),
      lng: z.number(),
      rating: z.number(),
      open_hours: z.string(),
      is_open: z.boolean(),
      price_band: z.number().int(),
      distance_km: z.number(),
      travel_minutes: z.number().int(),
      min_eta_minutes: z.number().int().nullable(),
      matching_dish_count: z.number().int(),
      sample_dishes: z.array(sampleDishOutputSchema),
    }),
  ),
  total: z.number().int(),
  effective_constraints: effectiveConstraintsOutputSchema,
  constraints_clamped: z.boolean(),
  untracked_allergens: z.array(z.string()),
  warnings: z.array(z.string()),
});

export const getMenuInputSchema = z.object({
  restaurant_id: z.string().trim().min(1),
  q: z.string().trim().min(1).max(200).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string()).optional(),
  min_price: z.number().int().min(0).optional(),
  max_price: z.number().int().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  max_eta: z.number().int().positive().optional(),
});

export const getMenuOutputSchema = z.object({
  deliverable: z.boolean(),
  restaurant: z.object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    cuisine: z.string(),
    lat: z.number(),
    lng: z.number(),
    rating: z.number(),
    open_hours: z.string(),
    is_open: z.boolean(),
    deliverable: z.boolean(),
    price_band: z.number().int(),
    distance_km: z.number(),
    travel_minutes: z.number().int(),
  }),
  dishes: z.array(dishOutputSchema),
  effective_constraints: effectiveConstraintsOutputSchema,
  constraints_clamped: z.boolean(),
  untracked_allergens: z.array(z.string()),
  warnings: z.array(z.string()),
});

const constraintFields = {
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string()).optional(),
  max_total: z.number().int().positive().optional(),
  max_eta: z.number().int().positive().optional(),
};

export const addToCartInputSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY).default(1),
  ...constraintFields,
});

export const updateCartItemInputSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(0).max(MAX_ITEM_QUANTITY),
  ...constraintFields,
});

export const emptyInputSchema = z.object({});

export const previewOrderInputSchema = z.object({
  ...constraintFields,
});

export const placeOrderInputSchema = z.object({
  confirmation_id: z.uuid("confirmation_id must be a valid UUID"),
  confirm_high_value: z.boolean().optional(),
  confirm_over_budget: z.boolean().optional(),
  ...constraintFields,
});

export const orderIdInputSchema = z.object({
  order_id: z.uuid("order_id must be a valid UUID"),
});

export const getUsualsInputSchema = z.object({
  restaurant_query: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(10).default(5),
  ...constraintFields,
});

export const getUsualsOutputSchema = z.object({
  has_history: z.boolean(),
  usuals: z.array(
    z.object({
      dish_id: z.string(),
      dish_name: z.string(),
      restaurant_id: z.string(),
      restaurant_name: z.string(),
      cuisine: z.string(),
      current_price_inr: z.number().int(),
      veg_type: z.string(),
      jain_friendly: z.boolean(),
      spice_level: z.number().int(),
      allergens: z.array(z.string()).nullable(),
      eta_minutes: z.number().int(),
      order_count: z.number().int(),
      total_quantity: z.number().int(),
      last_quantity: z.number().int(),
      last_ordered_at: z.string(),
    }),
  ),
  filtered_out_count: z.number().int(),
  effective_constraints: effectiveConstraintsOutputSchema,
  constraints_clamped: z.boolean(),
  untracked_allergens: z.array(z.string()),
  warnings: z.array(z.string()),
});
