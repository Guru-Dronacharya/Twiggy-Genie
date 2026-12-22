import { z } from "zod";
import { DIETS, normalizeCity, type City } from "./constants";

const citySchema = z
  .string()
  .trim()
  .min(1, "city is required")
  .transform((val, ctx): City => {
    const normalized = normalizeCity(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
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
    email: z.string().trim().toLowerCase().email("Valid email is required"),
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
  email: z.string().trim().toLowerCase().email("Valid email is required"),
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

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type EvalTokenInput = z.infer<typeof evalTokenSchema>;
