CREATE TABLE "booking_resources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"asset_id" uuid,
	"capacity" integer,
	"location" text,
	"description" text,
	"status" text DEFAULT 'active' NOT NULL,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"min_duration_minutes" integer,
	"max_duration_minutes" integer,
	"max_advance_days" integer,
	"buffer_minutes" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "booking_resources_capacity_check" CHECK ("booking_resources"."capacity" is null or "booking_resources"."capacity" > 0),
	CONSTRAINT "booking_resources_buffer_check" CHECK ("booking_resources"."buffer_minutes" >= 0),
	CONSTRAINT "booking_resources_duration_check" CHECK ("booking_resources"."min_duration_minutes" is null or "booking_resources"."max_duration_minutes" is null or "booking_resources"."min_duration_minutes" <= "booking_resources"."max_duration_minutes")
);
--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"resource_id" uuid NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"booked_by" uuid,
	"created_by" uuid,
	"attendee_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"notes" text,
	"meeting_id" uuid,
	"status" text DEFAULT 'confirmed' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancel_reason" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "bookings_time_check" CHECK ("bookings"."ends_at" > "bookings"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "booking_resources" ADD CONSTRAINT "booking_resources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_resources" ADD CONSTRAINT "booking_resources_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_resources" ADD CONSTRAINT "booking_resources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_resource_id_booking_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."booking_resources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_booked_by_users_id_fk" FOREIGN KEY ("booked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "booking_resources_workspace_idx" ON "booking_resources" USING btree ("workspace_id","kind","status","name");--> statement-breakpoint
CREATE UNIQUE INDEX "booking_resources_asset_key" ON "booking_resources" USING btree ("asset_id") WHERE "booking_resources"."deleted_at" is null and "booking_resources"."asset_id" is not null;--> statement-breakpoint
CREATE INDEX "bookings_resource_start_idx" ON "bookings" USING btree ("resource_id","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_workspace_start_idx" ON "bookings" USING btree ("workspace_id","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_booked_by_idx" ON "bookings" USING btree ("booked_by","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_workspace_status_idx" ON "bookings" USING btree ("workspace_id","status","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_meeting_idx" ON "bookings" USING btree ("meeting_id");--> statement-breakpoint
CREATE FUNCTION "bookings_no_overlap"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  clash uuid;
BEGIN
  IF NEW."status" NOT IN ('pending', 'confirmed') OR NEW."deleted_at" IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND OLD."resource_id" = NEW."resource_id"
    AND OLD."starts_at" = NEW."starts_at"
    AND OLD."ends_at" = NEW."ends_at"
    AND OLD."status" IN ('pending', 'confirmed')
    AND OLD."deleted_at" IS NULL THEN
    RETURN NEW;
  END IF;
  -- Serialise writers per resource so two transactions cannot both pass the check.
  PERFORM pg_advisory_xact_lock(hashtextextended('knotworking:bookings:' || NEW."resource_id"::text, 0));
  SELECT b."id" INTO clash FROM "bookings" b
  WHERE b."resource_id" = NEW."resource_id"
    AND b."id" <> NEW."id"
    AND b."status" IN ('pending', 'confirmed')
    AND b."deleted_at" IS NULL
    AND b."starts_at" < NEW."ends_at"
    AND b."ends_at" > NEW."starts_at"
  LIMIT 1;
  IF clash IS NOT NULL THEN
    RAISE EXCEPTION 'booking overlaps booking %', clash
      USING ERRCODE = 'exclusion_violation', CONSTRAINT = 'bookings_no_overlap';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "bookings_no_overlap" BEFORE INSERT OR UPDATE ON "bookings"
FOR EACH ROW EXECUTE FUNCTION "bookings_no_overlap"();
