CREATE TABLE "field_job_assets" (
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_job_assets_job_id_asset_id_pk" PRIMARY KEY("job_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "field_job_parts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"item_id" uuid,
	"item_code" text,
	"description" text NOT NULL,
	"quantity" numeric(14, 4) NOT NULL,
	"unit" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by" uuid,
	CONSTRAINT "field_job_parts_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "field_job_parts_quantity_check" CHECK ("field_job_parts"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "field_job_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"site_id" uuid,
	"type_id" uuid NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"contract_id" uuid,
	"every" integer NOT NULL,
	"unit" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date,
	"lead_days" integer DEFAULT 14 NOT NULL,
	"next_due_on" date NOT NULL,
	"last_generated_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_job_schedules_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "field_job_schedules_status_check" CHECK ("field_job_schedules"."status" in ('active', 'paused', 'ended')),
	CONSTRAINT "field_job_schedules_unit_check" CHECK ("field_job_schedules"."unit" in ('day', 'week', 'month')),
	CONSTRAINT "field_job_schedules_every_check" CHECK ("field_job_schedules"."every" between 1 and 365),
	CONSTRAINT "field_job_schedules_lead_check" CHECK ("field_job_schedules"."lead_days" between 0 and 365),
	CONSTRAINT "field_job_schedules_dates_check" CHECK ("field_job_schedules"."ends_on" is null or "field_job_schedules"."ends_on" >= "field_job_schedules"."starts_on"),
	CONSTRAINT "field_job_schedules_priority_check" CHECK ("field_job_schedules"."priority" in ('low', 'normal', 'high', 'urgent'))
);
--> statement-breakpoint
CREATE TABLE "field_job_technicians" (
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"assigned_by" uuid,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_job_technicians_job_id_user_id_pk" PRIMARY KEY("job_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "field_job_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"default_duration_minutes" integer DEFAULT 60 NOT NULL,
	"checklist_template_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_job_types_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "field_job_types_status_check" CHECK ("field_job_types"."status" in ('active', 'archived')),
	CONSTRAINT "field_job_types_duration_check" CHECK ("field_job_types"."default_duration_minutes" between 5 and 1440)
);
--> statement-breakpoint
CREATE TABLE "field_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"site_id" uuid,
	"site_name" text NOT NULL,
	"site_address" text NOT NULL,
	"contact_name" text,
	"contact_phone" text,
	"contact_email" text,
	"type_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"status" text DEFAULT 'unscheduled' NOT NULL,
	"due_on" date,
	"scheduled_start" timestamp with time zone,
	"scheduled_end" timestamp with time zone,
	"en_route_at" timestamp with time zone,
	"arrived_at" timestamp with time zone,
	"arrived_by" uuid,
	"departed_at" timestamp with time zone,
	"departed_by" uuid,
	"work_notes" text DEFAULT '' NOT NULL,
	"signed_name" text,
	"signature" text,
	"signed_off_at" timestamp with time zone,
	"signed_off_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	"contract_id" uuid,
	"schedule_id" uuid,
	"occurrence_on" date,
	"ticket_task_id" uuid,
	"task_id" uuid,
	"checklist_check_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "field_jobs_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "field_jobs_status_check" CHECK ("field_jobs"."status" in ('unscheduled', 'scheduled', 'en_route', 'on_site', 'completed', 'signed_off', 'cancelled')),
	CONSTRAINT "field_jobs_priority_check" CHECK ("field_jobs"."priority" in ('low', 'normal', 'high', 'urgent')),
	CONSTRAINT "field_jobs_window_check" CHECK (("field_jobs"."scheduled_start" is null) = ("field_jobs"."scheduled_end" is null) and ("field_jobs"."scheduled_end" is null or "field_jobs"."scheduled_end" > "field_jobs"."scheduled_start")),
	CONSTRAINT "field_jobs_scheduled_check" CHECK ("field_jobs"."status" in ('unscheduled', 'cancelled') or "field_jobs"."scheduled_start" is not null),
	CONSTRAINT "field_jobs_arrived_check" CHECK ("field_jobs"."status" not in ('on_site', 'completed', 'signed_off') or "field_jobs"."arrived_at" is not null),
	CONSTRAINT "field_jobs_departed_check" CHECK (("field_jobs"."status" in ('completed', 'signed_off')) = ("field_jobs"."departed_at" is not null) or "field_jobs"."status" = 'cancelled'),
	CONSTRAINT "field_jobs_signed_off_check" CHECK (("field_jobs"."status" = 'signed_off') = ("field_jobs"."signed_off_at" is not null and "field_jobs"."signed_name" is not null and "field_jobs"."signature" is not null)),
	CONSTRAINT "field_jobs_cancelled_check" CHECK (("field_jobs"."status" = 'cancelled') = ("field_jobs"."cancelled_at" is not null and "field_jobs"."cancel_reason" is not null)),
	CONSTRAINT "field_jobs_occurrence_check" CHECK (("field_jobs"."schedule_id" is null) = ("field_jobs"."occurrence_on" is null))
);
--> statement-breakpoint
ALTER TABLE "field_job_assets" ADD CONSTRAINT "field_job_assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_assets" ADD CONSTRAINT "field_job_assets_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_assets" ADD CONSTRAINT "field_job_assets_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."field_jobs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_parts" ADD CONSTRAINT "field_job_parts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_parts" ADD CONSTRAINT "field_job_parts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_parts" ADD CONSTRAINT "field_job_parts_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_parts" ADD CONSTRAINT "field_job_parts_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."field_jobs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_parts" ADD CONSTRAINT "field_job_parts_item_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."items"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_site_id_customer_delivery_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."customer_delivery_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_contract_id_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contracts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_schedules" ADD CONSTRAINT "field_job_schedules_type_fk" FOREIGN KEY ("workspace_id","type_id") REFERENCES "public"."field_job_types"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_technicians" ADD CONSTRAINT "field_job_technicians_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_technicians" ADD CONSTRAINT "field_job_technicians_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_technicians" ADD CONSTRAINT "field_job_technicians_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_technicians" ADD CONSTRAINT "field_job_technicians_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."field_jobs"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_types" ADD CONSTRAINT "field_job_types_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_types" ADD CONSTRAINT "field_job_types_checklist_template_id_site_checklist_templates_id_fk" FOREIGN KEY ("checklist_template_id") REFERENCES "public"."site_checklist_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_types" ADD CONSTRAINT "field_job_types_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_job_types" ADD CONSTRAINT "field_job_types_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_site_id_customer_delivery_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."customer_delivery_sites"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_arrived_by_users_id_fk" FOREIGN KEY ("arrived_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_departed_by_users_id_fk" FOREIGN KEY ("departed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_signed_off_by_users_id_fk" FOREIGN KEY ("signed_off_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_contract_id_contracts_id_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contracts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_ticket_task_id_tasks_id_fk" FOREIGN KEY ("ticket_task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_checklist_check_id_site_checklist_checks_id_fk" FOREIGN KEY ("checklist_check_id") REFERENCES "public"."site_checklist_checks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_type_fk" FOREIGN KEY ("workspace_id","type_id") REFERENCES "public"."field_job_types"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "field_jobs" ADD CONSTRAINT "field_jobs_schedule_fk" FOREIGN KEY ("workspace_id","schedule_id") REFERENCES "public"."field_job_schedules"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "field_job_assets_asset_idx" ON "field_job_assets" USING btree ("workspace_id","asset_id");--> statement-breakpoint
CREATE INDEX "field_job_parts_job_idx" ON "field_job_parts" USING btree ("workspace_id","job_id");--> statement-breakpoint
CREATE INDEX "field_job_schedules_due_idx" ON "field_job_schedules" USING btree ("workspace_id","status","next_due_on");--> statement-breakpoint
CREATE INDEX "field_job_technicians_user_idx" ON "field_job_technicians" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "field_job_types_workspace_name_key" ON "field_job_types" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "field_jobs_workspace_reference_key" ON "field_jobs" USING btree ("workspace_id","reference");--> statement-breakpoint
CREATE UNIQUE INDEX "field_jobs_occurrence_key" ON "field_jobs" USING btree ("schedule_id","occurrence_on") WHERE "field_jobs"."schedule_id" is not null;--> statement-breakpoint
CREATE INDEX "field_jobs_workspace_status_idx" ON "field_jobs" USING btree ("workspace_id","status","scheduled_start");--> statement-breakpoint
CREATE INDEX "field_jobs_workspace_window_idx" ON "field_jobs" USING btree ("workspace_id","scheduled_start","scheduled_end");--> statement-breakpoint
CREATE INDEX "field_jobs_workspace_customer_idx" ON "field_jobs" USING btree ("workspace_id","customer_id");--> statement-breakpoint
CREATE INDEX "field_jobs_workspace_ticket_idx" ON "field_jobs" USING btree ("workspace_id","ticket_task_id");
--> statement-breakpoint
-- A job the customer signed off is a record of what was done: refuse any change to it or its
-- technicians, equipment and parts (the service refuses first with 409 job_signed_off). Only the
-- person columns may still be cleared when a user account is deleted, and rows may still be
-- deleted with their workspace.
CREATE FUNCTION refuse_signed_off_field_job_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'signed_off'
     AND (to_jsonb(NEW) - ARRAY['arrived_by', 'departed_by', 'signed_off_by', 'cancelled_by', 'created_by', 'updated_by'])
         IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['arrived_by', 'departed_by', 'signed_off_by', 'cancelled_by', 'created_by', 'updated_by'])
  THEN
    RAISE EXCEPTION 'field job % was signed off and cannot be changed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER field_jobs_signed_off_immutable BEFORE UPDATE ON field_jobs
FOR EACH ROW EXECUTE FUNCTION refuse_signed_off_field_job_update();
--> statement-breakpoint
CREATE FUNCTION refuse_signed_off_field_job_child() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM field_jobs WHERE id = NEW.job_id AND status = 'signed_off')
     OR (TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM field_jobs WHERE id = OLD.job_id AND status = 'signed_off'))
  THEN
    RAISE EXCEPTION 'field job % was signed off and cannot be changed', NEW.job_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER field_job_technicians_signed_off_immutable BEFORE INSERT OR UPDATE ON field_job_technicians
FOR EACH ROW EXECUTE FUNCTION refuse_signed_off_field_job_child();
--> statement-breakpoint
CREATE TRIGGER field_job_assets_signed_off_immutable BEFORE INSERT OR UPDATE ON field_job_assets
FOR EACH ROW EXECUTE FUNCTION refuse_signed_off_field_job_child();
--> statement-breakpoint
CREATE TRIGGER field_job_parts_signed_off_immutable BEFORE INSERT OR UPDATE ON field_job_parts
FOR EACH ROW EXECUTE FUNCTION refuse_signed_off_field_job_child();
