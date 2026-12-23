CREATE TABLE "agent_computers" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'stopped' NOT NULL,
	"error" text,
	"container_id" text,
	"subnet" text NOT NULL,
	"token" text NOT NULL,
	"workspace_private" boolean DEFAULT false NOT NULL,
	"workspace_locked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_computers_subnet_unique" UNIQUE("subnet")
);
--> statement-breakpoint
ALTER TABLE "agent_computers" ADD CONSTRAINT "agent_computers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;