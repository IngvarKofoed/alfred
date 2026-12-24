ALTER TABLE "agents" ADD COLUMN "second_provider" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "second_model" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "second_level" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "quote" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "quote_found" boolean;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "quote_at" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "quote_len" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_provider" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_model" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_level" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_verdict" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_reason" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_quote" text;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_quote_at" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_quote_len" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_failed" boolean;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_cost" numeric(12, 6);--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_input_tokens" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_output_tokens" integer;--> statement-breakpoint
ALTER TABLE "screenings" ADD COLUMN "second_duration_ms" integer;