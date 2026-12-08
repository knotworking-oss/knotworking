CREATE TABLE "expense_claims" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"claimant_id" uuid NOT NULL,
	"title" text NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" uuid NOT NULL,
	"submitted_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	"reviewed_on" date,
	"reviewed_by" uuid,
	"rejection_reason" text,
	"paid_at" timestamp with time zone,
	"paid_by" uuid,
	"payment_reference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "expense_claims_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "expense_claims_status_check" CHECK ("expense_claims"."status" in ('draft', 'submitted', 'approved', 'rejected', 'paid')),
	CONSTRAINT "expense_claims_review_actor_check" CHECK ("expense_claims"."reviewed_by" <> "expense_claims"."claimant_id")
);
--> statement-breakpoint
CREATE TABLE "expense_lines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"claim_id" uuid NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"category_id" uuid NOT NULL,
	"category_name" text NOT NULL,
	"tax_rate" numeric(7, 4) NOT NULL,
	"account_code" text NOT NULL,
	"amount" numeric(16, 4) NOT NULL,
	"tax" numeric(16, 4) NOT NULL,
	"description" text NOT NULL,
	"project_id" uuid,
	"customer_id" uuid,
	"vehicle" text,
	"distance" numeric(8, 3),
	"mileage_unit" text,
	"mileage_rate" numeric(8, 4),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "expense_lines_amount_check" CHECK ("expense_lines"."amount" > 0 and "expense_lines"."tax" >= 0),
	CONSTRAINT "expense_lines_mileage_check" CHECK (("expense_lines"."kind" = 'expense' and "expense_lines"."vehicle" is null and "expense_lines"."distance" is null and "expense_lines"."mileage_unit" is null and "expense_lines"."mileage_rate" is null)
        or ("expense_lines"."kind" = 'mileage' and "expense_lines"."vehicle" is not null and "expense_lines"."distance" is not null and "expense_lines"."distance" > 0 and "expense_lines"."mileage_unit" in ('mi', 'km') and "expense_lines"."mileage_unit" is not null and "expense_lines"."mileage_rate" is not null and "expense_lines"."mileage_rate" > 0))
);
--> statement-breakpoint
CREATE TABLE "expense_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid NOT NULL,
	"settings" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_claimant_id_users_id_fk" FOREIGN KEY ("claimant_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_claims" ADD CONSTRAINT "expense_claims_paid_by_users_id_fk" FOREIGN KEY ("paid_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_lines" ADD CONSTRAINT "expense_lines_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_lines" ADD CONSTRAINT "expense_lines_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_lines" ADD CONSTRAINT "expense_lines_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_lines" ADD CONSTRAINT "expense_lines_claim_fk" FOREIGN KEY ("workspace_id","claim_id") REFERENCES "public"."expense_claims"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expense_settings" ADD CONSTRAINT "expense_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expense_claims_claimant_idx" ON "expense_claims" USING btree ("workspace_id","claimant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "expense_claims_status_idx" ON "expense_claims" USING btree ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "expense_lines_claim_idx" ON "expense_lines" USING btree ("workspace_id","claim_id","created_at","id");--> statement-breakpoint
CREATE INDEX "expense_lines_report_idx" ON "expense_lines" USING btree ("workspace_id","date");