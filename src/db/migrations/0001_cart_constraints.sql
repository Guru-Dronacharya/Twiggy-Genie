ALTER TABLE "carts" ADD COLUMN "constraint_diet" text;--> statement-breakpoint
ALTER TABLE "carts" ADD COLUMN "constraint_allergens" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "carts" ADD COLUMN "constraint_max_total_inr" integer;--> statement-breakpoint
ALTER TABLE "carts" ADD COLUMN "constraint_max_eta_minutes" integer;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_constraint_diet_valid" CHECK ("carts"."constraint_diet" IS NULL OR "carts"."constraint_diet" IN ('veg','jain','eggetarian','nonveg'));--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_constraint_max_total_positive" CHECK ("carts"."constraint_max_total_inr" IS NULL OR "carts"."constraint_max_total_inr" > 0);--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_constraint_max_eta_positive" CHECK ("carts"."constraint_max_eta_minutes" IS NULL OR "carts"."constraint_max_eta_minutes" > 0);