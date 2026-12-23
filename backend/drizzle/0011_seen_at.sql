ALTER TABLE "agents" ADD COLUMN "seen_at" timestamp with time zone;--> statement-breakpoint
UPDATE agents SET seen_at = now();
