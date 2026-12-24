ALTER TABLE "agents" ADD COLUMN "screen_outgoing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "zone_defaults_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "memory_events" ADD COLUMN "after_web" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "direction" text DEFAULT 'in' NOT NULL;