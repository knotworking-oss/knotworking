CREATE TABLE "contracts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"title" text NOT NULL,
	"type" text DEFAULT 'other' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"customer_id" uuid,
	"supplier_id" uuid,
	"party_name" text,
	"owner_id" uuid,
	"start_date" date NOT NULL,
	"end_date" date,
	"auto_renew" boolean DEFAULT false NOT NULL,
	"notice_period_days" integer,
	"value" numeric(14, 2),
	"currency" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"previous_id" uuid,
	"terminated_on" date,
	"terminated_at" timestamp with time zone,
	"terminated_by" uuid,
	"termination_reason" text,
	"renewed_at" timestamp with time zone,
	"renewed_by" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	CONSTRAINT "contracts_status_check" CHECK ("contracts"."status" in ('draft', 'active', 'terminated', 'renewed')),
	CONSTRAINT "contracts_type_check" CHECK ("contracts"."type" in ('sales', 'supply', 'service', 'lease', 'licence', 'nda', 'partnership', 'other')),
	CONSTRAINT "contracts_party_check" CHECK ("contracts"."customer_id" is not null or "contracts"."supplier_id" is not null or "contracts"."party_name" is not null),
	CONSTRAINT "contracts_dates_check" CHECK ("contracts"."end_date" is null or "contracts"."end_date" >= "contracts"."start_date"),
	CONSTRAINT "contracts_value_check" CHECK ("contracts"."value" is null or "contracts"."value" >= 0),
	CONSTRAINT "contracts_notice_check" CHECK ("contracts"."notice_period_days" is null or "contracts"."notice_period_days" between 0 and 3650),
	CONSTRAINT "contracts_terminated_check" CHECK (("contracts"."status" = 'terminated') = ("contracts"."terminated_at" is not null and "contracts"."terminated_on" is not null)),
	CONSTRAINT "contracts_renewed_check" CHECK (("contracts"."status" = 'renewed') = ("contracts"."renewed_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_supplier_id_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_previous_id_contracts_id_fk" FOREIGN KEY ("previous_id") REFERENCES "public"."contracts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_terminated_by_users_id_fk" FOREIGN KEY ("terminated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_renewed_by_users_id_fk" FOREIGN KEY ("renewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contracts_workspace_reference_key" ON "contracts" USING btree ("workspace_id","reference");--> statement-breakpoint
CREATE UNIQUE INDEX "contracts_previous_key" ON "contracts" USING btree ("previous_id") WHERE "contracts"."previous_id" is not null and "contracts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "contracts_workspace_status_idx" ON "contracts" USING btree ("workspace_id","status","end_date");--> statement-breakpoint
CREATE INDEX "contracts_workspace_customer_idx" ON "contracts" USING btree ("workspace_id","customer_id");--> statement-breakpoint
CREATE INDEX "contracts_workspace_supplier_idx" ON "contracts" USING btree ("workspace_id","supplier_id");--> statement-breakpoint
CREATE INDEX "contracts_workspace_owner_idx" ON "contracts" USING btree ("workspace_id","owner_id");