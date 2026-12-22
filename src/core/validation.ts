import { z } from "zod";
import { DIETS, MAX_ITEM_QUANTITY, normalizeCity, type City } from "./constants";

const citySchema = z
  .string()
  .trim()
  .min(1, "city is required")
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

const latSchema = z.number().finite().min(-90).max(90);
const lngSchema = z.number().finite().min(-180).max(180);

export const signupSchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email("Valid email is required")),
    password: z.string().min(8, "Password must be at least 8 characters").max(200),
    display_name: z.string().trim().min(1).max(120).optional(),
    city: citySchema,
    address_text: z.string().trim().min(1).max(300).optional(),
    address_lat: latSchema.optional(),
    address_lng: lngSchema.optional(),
    diet: z.enum(DIETS).default("veg"),
    allergens: z.array(z.string()).default([]),
    default_budget_inr: z.number().int().positive().nullable().optional(),
  })
  .refine(
    (data) => (data.address_lat === undefined) === (data.address_lng === undefined),
    {
      message: "Both address_lat and address_lng must be provided together, or both omitted.",
      path: ["address_lat"],
    },
  );

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("Valid email is required")),
  password: z.string().min(1, "Password is required").max(200),
});

export const updateProfileSchema = z
  .object({
    display_name: z.string().trim().min(1).max(120).nullable().optional(),
    city: citySchema.optional(),
    address_text: z.string().trim().min(1).max(300).optional(),
    address_lat: latSchema.optional(),
    address_lng: lngSchema.optional(),
    diet: z.enum(DIETS).optional(),
    allergens: z.array(z.string()).optional(),
    default_budget_inr: z.number().int().positive().nullable().optional(),
  })
  .refine(
    (data) => (data.address_lat === undefined) === (data.address_lng === undefined),
    {
      message: "Both address_lat and address_lng must be provided together, or both omitted.",
      path: ["address_lat"],
    },
  );

/**
 * Exact contract for POST /api/eval/token:
 * {"diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500}
 * - missing allergens defaults to []
 * - omitted or null budget means NULL
 * - city is case-insensitive and accepts "Bangalore"
 */
export const evalTokenSchema = z.object({
  diet: z.enum(DIETS),
  allergens: z.array(z.string()).optional().default([]),
  city: citySchema,
  budget: z.number().int().positive().nullable().optional(),
});

export const createMcpTokenSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
});

const optionalBoolQuery = z
  .enum(["true", "false"])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === "true"));

const allergensQuerySchema = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  );

export const searchRestaurantsQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  city: citySchema.optional(),
  cuisine: z.string().trim().min(1).max(100).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: allergensQuerySchema,
  min_price: z.coerce.number().int().min(0).optional(),
  max_price: z.coerce.number().int().positive().optional(),
  min_rating: z.coerce.number().min(0).max(5).optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_eta: z.coerce.number().int().positive().optional(),
  only_open: optionalBoolQuery,
  price_band: z.coerce.number().int().min(1).max(4).optional(),
  sample_dish_limit: z.coerce.number().int().min(1).max(5).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

export const menuQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: allergensQuerySchema,
  min_price: z.coerce.number().int().min(0).optional(),
  max_price: z.coerce.number().int().positive().optional(),
  min_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_spice: z.coerce.number().int().min(0).max(5).optional(),
  max_eta: z.coerce.number().int().positive().optional(),
});

const requestConstraintBodyShape = {
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string()).optional(),
  max_total: z.number().int().positive().optional(),
  max_eta: z.number().int().positive().optional(),
};

export const addCartItemSchema = z.object({
  dish_id: z.string().trim().min(1),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY).default(1),
  ...requestConstraintBodyShape,
});

export const updateCartItemSchema = z.object({
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY),
  ...requestConstraintBodyShape,
});

export const previewOrderSchema = z.object({
  ...requestConstraintBodyShape,
});

export const placeOrderSchema = z.object({
  confirmation_id: z.uuid("confirmation_id must be a valid UUID"),
  confirm_high_value: z.boolean().optional(),
  confirm_over_budget: z.boolean().optional(),
  ...requestConstraintBodyShape,
});

export const uuidParamSchema = z.uuid("Invalid id");

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type EvalTokenInput = z.infer<typeof evalTokenSchema>;
export type CreateMcpTokenInput = z.infer<typeof createMcpTokenSchema>;
