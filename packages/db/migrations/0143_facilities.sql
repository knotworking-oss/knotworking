CREATE TABLE "facilities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facility_production_lines" (
	"line_id" uuid PRIMARY KEY NOT NULL,
	"facility_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facility_stock_locations" (
	"location_id" uuid PRIMARY KEY NOT NULL,
	"facility_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facility_view_grants" (
	"facility_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	CONSTRAINT "facility_view_grants_facility_id_member_id_pk" PRIMARY KEY("facility_id","member_id")
);
--> statement-breakpoint
ALTER TABLE "facilities" ADD CONSTRAINT "facilities_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_production_lines" ADD CONSTRAINT "facility_production_lines_line_id_production_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."production_lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_production_lines" ADD CONSTRAINT "facility_production_lines_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_stock_locations" ADD CONSTRAINT "facility_stock_locations_location_id_stock_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."stock_locations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_stock_locations" ADD CONSTRAINT "facility_stock_locations_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_view_grants" ADD CONSTRAINT "facility_view_grants_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "facility_view_grants" ADD CONSTRAINT "facility_view_grants_member_id_workspace_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."workspace_members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "facilities_workspace_code_key" ON "facilities" USING btree ("workspace_id","code");--> statement-breakpoint
CREATE INDEX "facility_production_lines_facility_idx" ON "facility_production_lines" USING btree ("facility_id");--> statement-breakpoint
CREATE INDEX "facility_stock_locations_facility_idx" ON "facility_stock_locations" USING btree ("facility_id");--> statement-breakpoint
CREATE INDEX "facility_view_grants_member_idx" ON "facility_view_grants" USING btree ("member_id");