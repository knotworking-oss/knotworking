CREATE TABLE "customer_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"revision" integer NOT NULL,
	"include_delivery" boolean DEFAULT false NOT NULL,
	"token_hash" text NOT NULL,
	"issued_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"accepted_at" timestamp with time zone,
	"accepted_by_name" text,
	"accepted_evidence" jsonb,
	CONSTRAINT "customer_links_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "customer_links_kind_check" CHECK ("customer_links"."kind" in ('service-quote', 'sales-quote', 'invoice', 'order-status', 'service-status')),
	CONSTRAINT "customer_links_expiry_check" CHECK ("customer_links"."expires_at" > "customer_links"."created_at"),
	CONSTRAINT "customer_links_acceptance_check" CHECK (("customer_links"."accepted_at" is null and "customer_links"."accepted_by_name" is null and "customer_links"."accepted_evidence" is null) or ("customer_links"."kind" in ('sales-quote', 'service-quote') and "customer_links"."accepted_at" is not null and "customer_links"."accepted_by_name" is not null and "customer_links"."accepted_evidence" is not null))
);
--> statement-breakpoint
ALTER TABLE "customer_links" ADD CONSTRAINT "customer_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_links" ADD CONSTRAINT "customer_links_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_links" ADD CONSTRAINT "customer_links_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_links" ADD CONSTRAINT "customer_links_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_links_record_idx" ON "customer_links" USING btree ("workspace_id","kind","record_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_links_acceptance_idx" ON "customer_links" USING btree ("workspace_id","kind","record_id","revision") WHERE "customer_links"."accepted_at" is not null;