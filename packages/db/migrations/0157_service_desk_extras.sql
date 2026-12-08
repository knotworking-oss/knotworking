CREATE TABLE "service_desk_canned_replies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"queue_id" uuid,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"revision" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "service_desk_customer_targets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"customer_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"targets" jsonb NOT NULL,
	CONSTRAINT "service_desk_customer_targets_customer_id_unique" UNIQUE("customer_id")
);
--> statement-breakpoint
CREATE TABLE "service_desk_surveys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	"requester_version" integer NOT NULL,
	"rating" text,
	"comment" text,
	"responded_at" timestamp with time zone,
	CONSTRAINT "service_desk_surveys_rating_check" CHECK ("service_desk_surveys"."rating" in ('good', 'okay', 'bad'))
);
--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD COLUMN "survey_id" uuid;--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD COLUMN "email_payload_hash" text;--> statement-breakpoint
ALTER TABLE "service_desk_queues" ADD COLUMN "satisfaction_survey" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "service_desk_canned_replies" ADD CONSTRAINT "service_desk_canned_replies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_canned_replies" ADD CONSTRAINT "service_desk_canned_replies_queue_id_service_desk_queues_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."service_desk_queues"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_customer_targets" ADD CONSTRAINT "service_desk_customer_targets_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_customer_targets" ADD CONSTRAINT "service_desk_customer_targets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_surveys" ADD CONSTRAINT "service_desk_surveys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_desk_surveys" ADD CONSTRAINT "service_desk_surveys_task_id_service_desk_tickets_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."service_desk_tickets"("task_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "service_desk_canned_replies_scope_idx" ON "service_desk_canned_replies" USING btree ("workspace_id","queue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "service_desk_surveys_resolution_idx" ON "service_desk_surveys" USING btree ("task_id","completed_at");--> statement-breakpoint
ALTER TABLE "service_desk_messages" ADD CONSTRAINT "service_desk_messages_survey_id_service_desk_surveys_id_fk" FOREIGN KEY ("survey_id") REFERENCES "public"."service_desk_surveys"("id") ON DELETE cascade ON UPDATE no action;