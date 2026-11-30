CREATE TABLE "retail_records" (
	"workspace_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"kind" text NOT NULL,
	"request_hash" text NOT NULL,
	"review" jsonb NOT NULL,
	"movement_ids" uuid[] NOT NULL,
	"actor_id" uuid,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_at" timestamp with time zone,
	"reversed_by" uuid,
	"reversal_reason" text,
	"reversal_movement_ids" uuid[],
	CONSTRAINT "retail_records_workspace_id_id_pk" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "retail_records_kind_check" CHECK ("retail_records"."kind" in ('waste', 'pos_import', 'count'))
);
--> statement-breakpoint
CREATE TABLE "retail_sale_keys" (
	"workspace_id" uuid NOT NULL,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "retail_sale_keys_workspace_id_source_external_id_pk" PRIMARY KEY("workspace_id","source","external_id")
);
--> statement-breakpoint
ALTER TABLE "retail_records" ADD CONSTRAINT "retail_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retail_records" ADD CONSTRAINT "retail_records_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retail_records" ADD CONSTRAINT "retail_records_reversed_by_users_id_fk" FOREIGN KEY ("reversed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retail_sale_keys" ADD CONSTRAINT "retail_sale_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "retail_records_history_idx" ON "retail_records" USING btree ("workspace_id","kind","applied_at","id");