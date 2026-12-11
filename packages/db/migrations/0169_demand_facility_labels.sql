-- Demand lines may carry an optional facility label for planning and filtering. Existing
-- unlabelled rows stay null and valid; labels never restrict row visibility or stamp sync.
DROP INDEX "demand_lines_key";--> statement-breakpoint
ALTER TABLE "demand_history" ADD COLUMN "facility_id" uuid;--> statement-breakpoint
ALTER TABLE "demand_lines" ADD COLUMN "facility_id" uuid;--> statement-breakpoint
ALTER TABLE "demand_history" ADD CONSTRAINT "demand_history_workspace_facility_fk" FOREIGN KEY ("workspace_id","facility_id") REFERENCES "public"."facilities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demand_lines" ADD CONSTRAINT "demand_lines_workspace_facility_fk" FOREIGN KEY ("workspace_id","facility_id") REFERENCES "public"."facilities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "demand_lines_workspace_facility_period_idx" ON "demand_lines" USING btree ("workspace_id","facility_id","period_start");--> statement-breakpoint
CREATE UNIQUE INDEX "demand_lines_key" ON "demand_lines" USING btree ("workspace_id","item_id","period_start",lower(coalesce("customer", '')),coalesce("facility_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "demand_lines"."deleted_at" is null;
