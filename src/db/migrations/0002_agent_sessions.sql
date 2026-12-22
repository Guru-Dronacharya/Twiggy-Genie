CREATE TABLE "agent_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"turn_index" integer DEFAULT 0 NOT NULL,
	"spoken_constraints" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pending_confirmation" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_sessions_turn_index_nonnegative" CHECK ("agent_sessions"."turn_index" >= 0)
);
--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_sessions_user_updated_idx" ON "agent_sessions" USING btree ("user_id","updated_at");