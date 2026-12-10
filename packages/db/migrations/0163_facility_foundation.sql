CREATE TABLE "member_facility_access" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"facility_id" uuid NOT NULL,
	"cap" text DEFAULT 'full' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "facilities" uuid[];--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "facility_id" uuid;--> statement-breakpoint
ALTER TABLE "sync_changes" ADD COLUMN "facility_id" uuid;--> statement-breakpoint
ALTER TABLE "teams" ADD COLUMN "facility_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD COLUMN "facility_scope" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD COLUMN "default_facility_id" uuid;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "primary_facility_id" uuid;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "facility_noun" text;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "kind" text DEFAULT 'other' NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "time_zone" text;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "member_facility_access" ADD CONSTRAINT "member_facility_access_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_facility_access" ADD CONSTRAINT "member_facility_access_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_facility_access" ADD CONSTRAINT "member_facility_access_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "member_facility_access_key" ON "member_facility_access" USING btree ("workspace_id","user_id","facility_id");--> statement-breakpoint
CREATE INDEX "member_facility_access_facility_idx" ON "member_facility_access" USING btree ("facility_id");--> statement-breakpoint
ALTER TABLE "teams" ADD CONSTRAINT "teams_facility_id_facilities_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_default_facility_id_facilities_id_fk" FOREIGN KEY ("default_facility_id") REFERENCES "public"."facilities"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Every workspace has at least one facility and a primary one (docs/plans/multi-site.md, section 7).
-- A workspace without facilities gets MAIN, named after the workspace. One that has some keeps them,
-- and its oldest (ids are UUIDv7, so ordered by creation) becomes the primary.
INSERT INTO "facilities" ("id", "workspace_id", "code", "name")
SELECT gen_random_uuid(), w."id", 'MAIN', w."name"
FROM "workspaces" w
WHERE NOT EXISTS (SELECT 1 FROM "facilities" f WHERE f."workspace_id" = w."id");--> statement-breakpoint
UPDATE "workspaces" w SET "primary_facility_id" = (
  SELECT f."id" FROM "facilities" f WHERE f."workspace_id" = w."id" ORDER BY f."id" LIMIT 1
);--> statement-breakpoint
ALTER TABLE "workspaces" ALTER COLUMN "primary_facility_id" SET NOT NULL;--> statement-breakpoint
-- Deferred, so a new workspace's row can name its MAIN facility before the trigger below creates it.
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_primary_facility_id_facilities_id_fk" FOREIGN KEY ("primary_facility_id") REFERENCES "public"."facilities"("id") ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
-- Report grants are replaced by the member's facility scope. Every member is now `all`
-- (the column default), so everyone who held a grant keeps seeing that facility's reports.
DROP TABLE "facility_view_grants" CASCADE;--> statement-breakpoint
-- New workspaces: an id for the primary facility when the insert gives none (raw SQL inserts),
-- then the MAIN facility with that id, named after the workspace.
CREATE FUNCTION "workspaces_primary_facility_id"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."primary_facility_id" IS NULL THEN
    NEW."primary_facility_id" := gen_random_uuid();
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER "workspaces_primary_facility_id" BEFORE INSERT ON "workspaces"
FOR EACH ROW EXECUTE FUNCTION "workspaces_primary_facility_id"();--> statement-breakpoint
CREATE FUNCTION "workspaces_main_facility"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO "facilities" ("id", "workspace_id", "code", "name")
  VALUES (NEW."primary_facility_id", NEW."id", 'MAIN', NEW."name")
  ON CONFLICT ("id") DO NOTHING;
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "workspaces_main_facility" AFTER INSERT ON "workspaces"
FOR EACH ROW EXECUTE FUNCTION "workspaces_main_facility"();
