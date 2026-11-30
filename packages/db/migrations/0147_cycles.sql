CREATE TABLE "cycle_settings" (
	"team_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"cadence_days" integer NOT NULL,
	"estimate_scale" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cycle_task_events" (
	"sequence" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "cycle_task_events_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"cycle_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"happened_at" timestamp with time zone NOT NULL,
	"present" boolean NOT NULL,
	"estimate_minutes" integer,
	"estimate_points" integer,
	"completed_at" timestamp with time zone,
	"canceled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cycles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"name" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"estimate_scale" text NOT NULL,
	"active_slot" boolean DEFAULT false NOT NULL,
	"rolled_over_at" timestamp with time zone,
	CONSTRAINT "cycles_dates_in_order" CHECK ("cycles"."ends_on" > "cycles"."starts_on")
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "estimate_points" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "cycle_id" uuid;--> statement-breakpoint
ALTER TABLE "cycle_settings" ADD CONSTRAINT "cycle_settings_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cycle_settings" ADD CONSTRAINT "cycle_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cycle_task_events" ADD CONSTRAINT "cycle_task_events_cycle_id_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."cycles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cycles" ADD CONSTRAINT "cycles_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cycles" ADD CONSTRAINT "cycles_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cycle_task_events_history_idx" ON "cycle_task_events" USING btree ("cycle_id","happened_at","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "cycles_team_number_key" ON "cycles" USING btree ("team_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "cycles_team_start_key" ON "cycles" USING btree ("team_id","starts_on");--> statement-breakpoint
CREATE UNIQUE INDEX "cycles_one_active_per_team" ON "cycles" USING btree ("team_id") WHERE "cycles"."active_slot";--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_cycle_id_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."cycles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_cycle_idx" ON "tasks" USING btree ("cycle_id") WHERE "tasks"."cycle_id" is not null;
--> statement-breakpoint
-- Capture the small set of task transitions needed by cycle reports, including changes made
-- by automation and bulk edits. History survives rollover and task soft deletion.
CREATE FUNCTION record_cycle_task_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (OLD.cycle_id, OLD.estimate_minutes, OLD.estimate_points, OLD.completed_at, OLD.canceled_at, OLD.deleted_at)
     IS NOT DISTINCT FROM
         (NEW.cycle_id, NEW.estimate_minutes, NEW.estimate_points, NEW.completed_at, NEW.canceled_at, NEW.deleted_at)
  THEN
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' AND OLD.cycle_id IS NOT NULL AND OLD.deleted_at IS NULL
     AND (TG_OP = 'DELETE' OR NEW.cycle_id IS DISTINCT FROM OLD.cycle_id OR NEW.deleted_at IS NOT NULL)
  THEN
    INSERT INTO cycle_task_events (cycle_id, task_id, happened_at, present)
    SELECT id, OLD.id, clock_timestamp(), false FROM cycles WHERE id = OLD.cycle_id;
  END IF;

  IF TG_OP <> 'DELETE' AND NEW.cycle_id IS NOT NULL AND NEW.deleted_at IS NULL THEN
    INSERT INTO cycle_task_events
      (cycle_id, task_id, happened_at, present, estimate_minutes, estimate_points, completed_at, canceled_at)
    VALUES
      (NEW.cycle_id, NEW.id, clock_timestamp(), true, NEW.estimate_minutes, NEW.estimate_points,
       NEW.completed_at, NEW.canceled_at);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_cycle_history AFTER INSERT OR UPDATE OR DELETE ON tasks
FOR EACH ROW EXECUTE FUNCTION record_cycle_task_transition();
