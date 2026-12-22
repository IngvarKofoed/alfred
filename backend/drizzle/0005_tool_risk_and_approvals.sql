CREATE TABLE "approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"tool_call_id" text NOT NULL,
	"paused_answer_id" uuid,
	"agent_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message_id" text,
	"task_id" uuid,
	"task_run_id" uuid,
	"tool_name" text NOT NULL,
	"input" jsonb,
	"summary" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "paused_answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message_id" text,
	"task_id" uuid,
	"task_run_id" uuid,
	"messages" jsonb NOT NULL,
	"parts" jsonb NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"context_tokens" integer,
	"cost" numeric(12, 6),
	"steps" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "tool_risk" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "status" text DEFAULT 'done' NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_paused_answer_id_paused_answers_id_fk" FOREIGN KEY ("paused_answer_id") REFERENCES "public"."paused_answers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paused_answers" ADD CONSTRAINT "paused_answers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paused_answers" ADD CONSTRAINT "paused_answers_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paused_answers" ADD CONSTRAINT "paused_answers_task_run_id_task_runs_id_fk" FOREIGN KEY ("task_run_id") REFERENCES "public"."task_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approvals_status_created_idx" ON "approvals" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "approvals_paused_idx" ON "approvals" USING btree ("paused_answer_id");--> statement-breakpoint
CREATE INDEX "approvals_tool_call_idx" ON "approvals" USING btree ("tool_call_id");--> statement-breakpoint
CREATE INDEX "paused_answers_agent_idx" ON "paused_answers" USING btree ("agent_id");