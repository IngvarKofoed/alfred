CREATE TABLE "compactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"through_created_at" timestamp with time zone NOT NULL,
	"summary" text NOT NULL,
	"saved" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost" numeric(12, 6),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"path" text NOT NULL,
	"new_path" text,
	"action" text NOT NULL,
	"before" text,
	"after" text,
	"source" text NOT NULL,
	"message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_files" (
	"agent_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_files_agent_id_path_pk" PRIMARY KEY("agent_id","path")
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "context_tokens" integer;--> statement-breakpoint
ALTER TABLE "compactions" ADD CONSTRAINT "compactions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_events" ADD CONSTRAINT "memory_events_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_files" ADD CONSTRAINT "memory_files_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "compactions_agent_created_idx" ON "compactions" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "memory_events_agent_created_idx" ON "memory_events" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "messages_content_fts_idx" ON "messages" USING gin (to_tsvector('simple', "content"));--> statement-breakpoint
-- Every agent has a MEMORY.md, so it always has a place to write.
INSERT INTO "memory_files" ("agent_id", "path", "content") SELECT "id", '/memories/MEMORY.md', '' FROM "agents" ON CONFLICT DO NOTHING;
