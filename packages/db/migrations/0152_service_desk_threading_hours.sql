CREATE TABLE "service_desk_pauses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_by" uuid,
	"ended_at" timestamp with time zone,
	"ended_by" uuid,
	CONSTRAINT "service_desk_pauses_order_check" CHECK ("service_desk_pauses"."ended_at" is null or "service_desk_pauses"."ended_at" >= "service_desk_pauses"."started_at")
);
--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD COLUMN "email_delivery_key" text;--> statement-breakpoint
ALTER TABLE "service_desk_queues" ADD COLUMN "schedule" jsonb;--> statement-breakpoint
ALTER TABLE "service_desk_queues" ADD COLUMN "reply_address" text;--> statement-breakpoint
ALTER TABLE "service_desk_pauses" ADD CONSTRAINT "service_desk_pauses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_pauses" ADD CONSTRAINT "service_desk_pauses_task_id_service_desk_tickets_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."service_desk_tickets"("task_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_pauses" ADD CONSTRAINT "service_desk_pauses_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_pauses" ADD CONSTRAINT "service_desk_pauses_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_desk_pauses_ticket_idx" ON "service_desk_pauses" USING btree ("task_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "service_desk_pauses_open_key" ON "service_desk_pauses" USING btree ("task_id") WHERE "service_desk_pauses"."ended_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "service_desk_messages_delivery_key" ON "service_desk_messages" USING btree ("workspace_id","email_delivery_key") WHERE "service_desk_messages"."email_delivery_key" is not null;