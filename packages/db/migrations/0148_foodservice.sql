CREATE TABLE "food_menus" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"dishes" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kitchen_days" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"opening_id" uuid,
	"closing_id" uuid,
	CONSTRAINT "kitchen_days_workspace_day_key" UNIQUE("workspace_id","day")
);
--> statement-breakpoint
CREATE TABLE "kitchen_probes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"subject" text NOT NULL,
	"celsius" numeric(6, 2) NOT NULL,
	"measured_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recorded_by" uuid,
	"recorded_by_name" text NOT NULL,
	"note" text
);
--> statement-breakpoint
CREATE TABLE "kitchen_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"evidence" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_by" uuid,
	"reviewed_by_name" text NOT NULL,
	"note" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "food_menus" ADD CONSTRAINT "food_menus_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_days" ADD CONSTRAINT "kitchen_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_days" ADD CONSTRAINT "kitchen_days_opening_id_site_checklist_checks_id_fk" FOREIGN KEY ("opening_id") REFERENCES "public"."site_checklist_checks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_days" ADD CONSTRAINT "kitchen_days_closing_id_site_checklist_checks_id_fk" FOREIGN KEY ("closing_id") REFERENCES "public"."site_checklist_checks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_probes" ADD CONSTRAINT "kitchen_probes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_probes" ADD CONSTRAINT "kitchen_probes_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_reviews" ADD CONSTRAINT "kitchen_reviews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kitchen_reviews" ADD CONSTRAINT "kitchen_reviews_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "food_menus_workspace_name_idx" ON "food_menus" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "kitchen_probes_workspace_day_idx" ON "kitchen_probes" USING btree ("workspace_id","day");--> statement-breakpoint
CREATE INDEX "kitchen_reviews_workspace_day_idx" ON "kitchen_reviews" USING btree ("workspace_id","day","reviewed_at");