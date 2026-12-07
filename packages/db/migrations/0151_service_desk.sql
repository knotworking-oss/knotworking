CREATE TABLE "service_desk_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"author_id" uuid,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"email_to" text,
	"email_requester_version" integer,
	"email_state" text DEFAULT 'none' NOT NULL,
	"email_attempts" integer DEFAULT 0 NOT NULL,
	"email_next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"email_lease_until" timestamp with time zone,
	"email_lease_token" uuid,
	"email_sent_at" timestamp with time zone,
	"email_last_error" text,
	CONSTRAINT "service_desk_messages_direction_check" CHECK ("service_desk_messages"."direction" in ('outbound', 'inbound')),
	CONSTRAINT "service_desk_messages_email_state_check" CHECK ("service_desk_messages"."email_state" in ('none', 'pending', 'sent', 'skipped', 'failed')),
	CONSTRAINT "service_desk_messages_email_check" CHECK (("service_desk_messages"."email_state" = 'none' and "service_desk_messages"."email_to" is null) or ("service_desk_messages"."direction" = 'outbound' and "service_desk_messages"."email_to" is not null))
);
--> statement-breakpoint
CREATE TABLE "service_desk_queues" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean NOT NULL,
	"targets" jsonb NOT NULL,
	"revision" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "service_desk_tickets" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"queue_id" uuid NOT NULL,
	"requester_email" text,
	"requester_name" text,
	"customer_id" uuid,
	"access_nonce" text NOT NULL,
	"requester_version" integer DEFAULT 0 NOT NULL,
	"first_responded_at" timestamp with time zone,
	"opened_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD CONSTRAINT "service_desk_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD CONSTRAINT "service_desk_messages_task_id_service_desk_tickets_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."service_desk_tickets"("task_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD CONSTRAINT "service_desk_messages_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_queues" ADD CONSTRAINT "service_desk_queues_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_queues" ADD CONSTRAINT "service_desk_queues_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_tickets" ADD CONSTRAINT "service_desk_tickets_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_tickets" ADD CONSTRAINT "service_desk_tickets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_tickets" ADD CONSTRAINT "service_desk_tickets_queue_id_service_desk_queues_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."service_desk_queues"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_tickets" ADD CONSTRAINT "service_desk_tickets_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_tickets" ADD CONSTRAINT "service_desk_tickets_opened_by_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_desk_messages_ticket_idx" ON "service_desk_messages" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "service_desk_messages_outbox_idx" ON "service_desk_messages" USING btree ("email_next_attempt_at") WHERE "service_desk_messages"."email_state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "service_desk_queues_team_key" ON "service_desk_queues" USING btree ("workspace_id","team_id") WHERE "service_desk_queues"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "service_desk_tickets_created_idx" ON "service_desk_tickets" USING btree ("workspace_id","created_at","task_id");--> statement-breakpoint
CREATE INDEX "service_desk_tickets_queue_idx" ON "service_desk_tickets" USING btree ("workspace_id","queue_id","created_at","task_id");