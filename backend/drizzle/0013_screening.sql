CREATE TABLE "screenings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message_id" text,
	"task_id" uuid,
	"task_run_id" uuid,
	"tool_call_id" text NOT NULL,
	"tool_name" text NOT NULL,
	"source" text NOT NULL,
	"verdict" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"failed" boolean DEFAULT false NOT NULL,
	"chunks" integer DEFAULT 1 NOT NULL,
	"flagged_chunk" integer,
	"chunk_verdicts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output" jsonb,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost" numeric(12, 6),
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "screening" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "screener_provider" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "screener_model" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "screening_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "screening_id" uuid;--> statement-breakpoint
ALTER TABLE "screenings" ADD CONSTRAINT "screenings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "screenings" ADD CONSTRAINT "screenings_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "screenings_agent_created_idx" ON "screenings" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "screenings_tool_call_idx" ON "screenings" USING btree ("tool_call_id");