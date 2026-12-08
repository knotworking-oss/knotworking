CREATE TABLE "risk_register_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"risk_id" uuid NOT NULL,
	"description" text NOT NULL,
	"completed_at" timestamp with time zone,
	"task_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_register_activity" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"risk_id" uuid NOT NULL,
	"actor_id" uuid,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"subject_id" uuid,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_register_controls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"risk_id" uuid NOT NULL,
	"description" text NOT NULL,
	"owner_id" uuid,
	"type" text NOT NULL,
	"effectiveness" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_register_matrix" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid NOT NULL,
	"matrix" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid
);
--> statement-breakpoint
CREATE TABLE "risk_register_references" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"risk_id" uuid NOT NULL,
	"objective_id" uuid,
	"hse_record_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "risk_register_reference_one_target" CHECK (num_nonnulls("risk_register_references"."objective_id", "risk_register_references"."hse_record_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "risk_register_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"risk_id" uuid NOT NULL,
	"actor_id" uuid,
	"reviewed_on" date NOT NULL,
	"next_review_on" date NOT NULL,
	"scores" jsonb NOT NULL,
	"notes" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "risk_register_risks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"title" text NOT NULL,
	"category" text NOT NULL,
	"owner_id" uuid,
	"description" text NOT NULL,
	"cause" text NOT NULL,
	"consequence" text NOT NULL,
	"inherent" jsonb NOT NULL,
	"residual" jsonb NOT NULL,
	"review_every_days" integer NOT NULL,
	"next_review_on" date NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "risk_register_actions" ADD CONSTRAINT "risk_register_actions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_actions" ADD CONSTRAINT "risk_register_actions_risk_id_risk_register_risks_id_fk" FOREIGN KEY ("risk_id") REFERENCES "public"."risk_register_risks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_actions" ADD CONSTRAINT "risk_register_actions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_activity" ADD CONSTRAINT "risk_register_activity_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_activity" ADD CONSTRAINT "risk_register_activity_risk_id_risk_register_risks_id_fk" FOREIGN KEY ("risk_id") REFERENCES "public"."risk_register_risks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_activity" ADD CONSTRAINT "risk_register_activity_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_controls" ADD CONSTRAINT "risk_register_controls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_controls" ADD CONSTRAINT "risk_register_controls_risk_id_risk_register_risks_id_fk" FOREIGN KEY ("risk_id") REFERENCES "public"."risk_register_risks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_controls" ADD CONSTRAINT "risk_register_controls_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_matrix" ADD CONSTRAINT "risk_register_matrix_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_matrix" ADD CONSTRAINT "risk_register_matrix_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_references" ADD CONSTRAINT "risk_register_references_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_references" ADD CONSTRAINT "risk_register_references_risk_id_risk_register_risks_id_fk" FOREIGN KEY ("risk_id") REFERENCES "public"."risk_register_risks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_references" ADD CONSTRAINT "risk_register_references_objective_id_governance_objectives_id_fk" FOREIGN KEY ("objective_id") REFERENCES "public"."governance_objectives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_references" ADD CONSTRAINT "risk_register_references_hse_record_id_hse_records_id_fk" FOREIGN KEY ("hse_record_id") REFERENCES "public"."hse_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_reviews" ADD CONSTRAINT "risk_register_reviews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_reviews" ADD CONSTRAINT "risk_register_reviews_risk_id_risk_register_risks_id_fk" FOREIGN KEY ("risk_id") REFERENCES "public"."risk_register_risks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_reviews" ADD CONSTRAINT "risk_register_reviews_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_risks" ADD CONSTRAINT "risk_register_risks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_register_risks" ADD CONSTRAINT "risk_register_risks_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "risk_register_actions_risk_idx" ON "risk_register_actions" USING btree ("workspace_id","risk_id");--> statement-breakpoint
CREATE INDEX "risk_register_activity_risk_idx" ON "risk_register_activity" USING btree ("workspace_id","risk_id","created_at","id");--> statement-breakpoint
CREATE INDEX "risk_register_controls_risk_idx" ON "risk_register_controls" USING btree ("workspace_id","risk_id");--> statement-breakpoint
CREATE UNIQUE INDEX "risk_register_reference_objective_key" ON "risk_register_references" USING btree ("risk_id","objective_id");--> statement-breakpoint
CREATE UNIQUE INDEX "risk_register_reference_hse_key" ON "risk_register_references" USING btree ("risk_id","hse_record_id");--> statement-breakpoint
CREATE INDEX "risk_register_reviews_risk_idx" ON "risk_register_reviews" USING btree ("workspace_id","risk_id","created_at","id");--> statement-breakpoint
CREATE INDEX "risk_register_risks_due_idx" ON "risk_register_risks" USING btree ("workspace_id","next_review_on") WHERE "risk_register_risks"."status" <> 'closed';--> statement-breakpoint
CREATE INDEX "risk_register_risks_list_idx" ON "risk_register_risks" USING btree ("workspace_id","updated_at","id");