CREATE TABLE "cart_items" (
	"cart_id" uuid NOT NULL,
	"dish_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_items_cart_id_dish_id_pk" PRIMARY KEY("cart_id","dish_id"),
	CONSTRAINT "cart_items_quantity_positive" CHECK ("cart_items"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "carts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"restaurant_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "carts_status_valid" CHECK ("carts"."status" IN ('active','checked_out')),
	CONSTRAINT "carts_version_positive" CHECK ("carts"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"cart_id" uuid NOT NULL,
	"cart_version" integer NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"total_inr" integer NOT NULL,
	"requires_high_value_confirm" boolean DEFAULT false NOT NULL,
	"high_value_confirmed" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "confirmations_cart_version_positive" CHECK ("confirmations"."cart_version" > 0),
	CONSTRAINT "confirmations_total_nonnegative" CHECK ("confirmations"."total_inr" >= 0)
);
--> statement-breakpoint
CREATE TABLE "dishes" (
	"id" text PRIMARY KEY NOT NULL,
	"restaurant_id" text NOT NULL,
	"name" text NOT NULL,
	"veg_type" text NOT NULL,
	"jain_friendly" boolean NOT NULL,
	"spice_level" integer NOT NULL,
	"allergens" text[],
	"price" integer NOT NULL,
	"prep_minutes" integer NOT NULL,
	"rating" double precision NOT NULL,
	CONSTRAINT "dishes_id_format" CHECK ("dishes"."id" ~ '^D[0-9]{4}$'),
	CONSTRAINT "dishes_veg_type_valid" CHECK ("dishes"."veg_type" IN ('veg','egg','nonveg')),
	CONSTRAINT "dishes_jain_requires_veg" CHECK (NOT "dishes"."jain_friendly" OR "dishes"."veg_type" = 'veg'),
	CONSTRAINT "dishes_spice_level_range" CHECK ("dishes"."spice_level" BETWEEN 0 AND 5),
	CONSTRAINT "dishes_price_positive" CHECK ("dishes"."price" > 0),
	CONSTRAINT "dishes_prep_minutes_positive" CHECK ("dishes"."prep_minutes" > 0),
	CONSTRAINT "dishes_rating_range" CHECK ("dishes"."rating" BETWEEN 0 AND 5)
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"dish_id" text NOT NULL,
	"dish_name_snapshot" text NOT NULL,
	"unit_price_inr" integer NOT NULL,
	"quantity" integer NOT NULL,
	"line_total_inr" integer NOT NULL,
	CONSTRAINT "order_items_unit_price_positive" CHECK ("order_items"."unit_price_inr" > 0),
	CONSTRAINT "order_items_quantity_positive" CHECK ("order_items"."quantity" > 0),
	CONSTRAINT "order_items_line_total_matches" CHECK ("order_items"."line_total_inr" = "order_items"."unit_price_inr" * "order_items"."quantity")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"restaurant_id" text NOT NULL,
	"confirmation_id" uuid NOT NULL,
	"status" text DEFAULT 'PLACED' NOT NULL,
	"subtotal_inr" integer NOT NULL,
	"delivery_fee_inr" integer DEFAULT 0 NOT NULL,
	"total_inr" integer NOT NULL,
	"eta_minutes" integer NOT NULL,
	"delivery_address_text" text NOT NULL,
	"delivery_lat" double precision NOT NULL,
	"delivery_lng" double precision NOT NULL,
	"placed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	CONSTRAINT "orders_confirmation_id_unique" UNIQUE("confirmation_id"),
	CONSTRAINT "orders_status_valid" CHECK ("orders"."status" IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
	CONSTRAINT "orders_subtotal_nonnegative" CHECK ("orders"."subtotal_inr" >= 0),
	CONSTRAINT "orders_delivery_fee_nonnegative" CHECK ("orders"."delivery_fee_inr" >= 0),
	CONSTRAINT "orders_total_matches" CHECK ("orders"."total_inr" = "orders"."subtotal_inr" + "orders"."delivery_fee_inr"),
	CONSTRAINT "orders_eta_nonnegative" CHECK ("orders"."eta_minutes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"display_name" text,
	"city" text NOT NULL,
	"address_text" text NOT NULL,
	"address_lat" double precision NOT NULL,
	"address_lng" double precision NOT NULL,
	"diet" text NOT NULL,
	"allergens" text[] DEFAULT '{}'::text[] NOT NULL,
	"default_budget_inr" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profiles_city_valid" CHECK ("profiles"."city" IN ('Bengaluru','Chennai','Delhi','Hyderabad','Mumbai','Pune')),
	CONSTRAINT "profiles_address_lat_range" CHECK ("profiles"."address_lat" BETWEEN -90 AND 90),
	CONSTRAINT "profiles_address_lng_range" CHECK ("profiles"."address_lng" BETWEEN -180 AND 180),
	CONSTRAINT "profiles_diet_valid" CHECK ("profiles"."diet" IN ('veg','jain','eggetarian','nonveg')),
	CONSTRAINT "profiles_budget_positive" CHECK ("profiles"."default_budget_inr" IS NULL OR "profiles"."default_budget_inr" > 0)
);
--> statement-breakpoint
CREATE TABLE "restaurants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"cuisine" text NOT NULL,
	"description" text NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"rating" double precision NOT NULL,
	"open_hours" text NOT NULL,
	"is_open" boolean NOT NULL,
	"price_band" integer NOT NULL,
	CONSTRAINT "restaurants_id_format" CHECK ("restaurants"."id" ~ '^R[0-9]{3}$'),
	CONSTRAINT "restaurants_lat_range" CHECK ("restaurants"."lat" BETWEEN -90 AND 90),
	CONSTRAINT "restaurants_lng_range" CHECK ("restaurants"."lng" BETWEEN -180 AND 180),
	CONSTRAINT "restaurants_rating_range" CHECK ("restaurants"."rating" BETWEEN 0 AND 5),
	CONSTRAINT "restaurants_price_band_range" CHECK ("restaurants"."price_band" BETWEEN 1 AND 4)
);
--> statement-breakpoint
CREATE TABLE "tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "tokens_kind_valid" CHECK ("tokens"."kind" IN ('session','mcp','eval'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"is_eval" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_password_required_unless_eval" CHECK ("users"."is_eval" = true OR "users"."password_hash" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_dish_id_dishes_id_fk" FOREIGN KEY ("dish_id") REFERENCES "public"."dishes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "carts" ADD CONSTRAINT "carts_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "confirmations" ADD CONSTRAINT "confirmations_cart_id_carts_id_fk" FOREIGN KEY ("cart_id") REFERENCES "public"."carts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dishes" ADD CONSTRAINT "dishes_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_dish_id_dishes_id_fk" FOREIGN KEY ("dish_id") REFERENCES "public"."dishes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_restaurant_id_restaurants_id_fk" FOREIGN KEY ("restaurant_id") REFERENCES "public"."restaurants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_confirmation_id_confirmations_id_fk" FOREIGN KEY ("confirmation_id") REFERENCES "public"."confirmations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tokens" ADD CONSTRAINT "tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "carts_one_active_per_user_uidx" ON "carts" USING btree ("user_id") WHERE "carts"."status" = 'active';--> statement-breakpoint
CREATE INDEX "confirmations_user_created_idx" ON "confirmations" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "confirmations_unconsumed_cart_idx" ON "confirmations" USING btree ("cart_id") WHERE "confirmations"."consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "dishes_restaurant_idx" ON "dishes" USING btree ("restaurant_id");--> statement-breakpoint
CREATE INDEX "dishes_veg_jain_idx" ON "dishes" USING btree ("veg_type","jain_friendly");--> statement-breakpoint
CREATE INDEX "dishes_price_idx" ON "dishes" USING btree ("price");--> statement-breakpoint
CREATE INDEX "dishes_allergens_gin_idx" ON "dishes" USING gin ("allergens");--> statement-breakpoint
CREATE INDEX "orders_user_placed_idx" ON "orders" USING btree ("user_id","placed_at");--> statement-breakpoint
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("status");--> statement-breakpoint
CREATE INDEX "restaurants_city_open_idx" ON "restaurants" USING btree ("city","is_open");--> statement-breakpoint
CREATE INDEX "restaurants_city_cuisine_idx" ON "restaurants" USING btree ("city","cuisine");--> statement-breakpoint
CREATE INDEX "restaurants_city_rating_idx" ON "restaurants" USING btree ("city","rating");--> statement-breakpoint
CREATE INDEX "tokens_user_kind_idx" ON "tokens" USING btree ("user_id","kind");--> statement-breakpoint
CREATE INDEX "tokens_active_hash_idx" ON "tokens" USING btree ("token_hash") WHERE "tokens"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_uidx" ON "users" USING btree (lower("email"));