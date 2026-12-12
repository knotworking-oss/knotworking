-- Phase 3 of docs/plans/multi-site.md: food safety and site operations carry a facility.
-- HACCP plans and checklist templates are Optional (null = group); monitoring records, site
-- programme registers and records, checklist checks and kitchen diary days are Required.
-- Backfill from the anchor (asset/area, batch, unit, item, log), else the workspace primary,
-- flagged `facility_defaulted` in multi-facility workspaces for review (as in 0170).
-- Needs 0171 (assets.facility_id).
CREATE FUNCTION default_row_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
ALTER TABLE haccp_plans ADD COLUMN facility_id uuid,
  ADD COLUMN covered_facility_ids uuid[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT haccp_plans_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
-- Existing plans become group plans covering every facility the workspace has.
UPDATE haccp_plans AS p
SET covered_facility_ids = COALESCE(
  (SELECT array_agg(f.id ORDER BY f.code) FROM facilities f
   WHERE f.workspace_id = p.workspace_id AND f.status = 'active'),
  '{}');
--> statement-breakpoint
ALTER TABLE site_checklist_templates ADD COLUMN facility_id uuid,
  ADD CONSTRAINT site_checklist_templates_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
-- A template on an area takes the area's facility; one with no area stays a group template.
UPDATE site_checklist_templates AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.area_id IS NOT NULL AND a.id = t.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX site_checklist_templates_workspace_facility_idx
  ON site_checklist_templates (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE haccp_ccp_logs ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE haccp_ccp_logs AS t SET facility_id = b.facility_id
FROM production_batches AS b
WHERE t.facility_id IS NULL AND t.batch_id IS NOT NULL AND b.id = t.batch_id;
--> statement-breakpoint
-- A single-facility plan's logs are there; a group plan's logs of a workspace with one facility too.
UPDATE haccp_ccp_logs AS t SET facility_id = p.covered_facility_ids[1]
FROM haccp_plans AS p
WHERE t.facility_id IS NULL AND p.id = t.plan_id AND cardinality(p.covered_facility_ids) = 1;
--> statement-breakpoint
UPDATE haccp_ccp_logs AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE haccp_ccp_logs ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT haccp_ccp_logs_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX haccp_ccp_logs_workspace_facility_idx ON haccp_ccp_logs (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER haccp_ccp_logs_facility BEFORE INSERT ON haccp_ccp_logs
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE haccp_cleaning_records ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE haccp_cleaning_records AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND a.id = t.asset_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE haccp_cleaning_records AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE haccp_cleaning_records ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT haccp_cleaning_records_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX haccp_cleaning_records_workspace_facility_idx ON haccp_cleaning_records (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER haccp_cleaning_records_facility BEFORE INSERT ON haccp_cleaning_records
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE haccp_calibration_records ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE haccp_calibration_records AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND a.id = t.asset_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE haccp_calibration_records AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE haccp_calibration_records ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT haccp_calibration_records_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX haccp_calibration_records_workspace_facility_idx ON haccp_calibration_records (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER haccp_calibration_records_facility BEFORE INSERT ON haccp_calibration_records
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE haccp_corrective_actions ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE haccp_corrective_actions AS t SET facility_id = l.facility_id, facility_defaulted = l.facility_defaulted
FROM haccp_ccp_logs AS l
WHERE t.facility_id IS NULL AND t.log_id IS NOT NULL AND l.id = t.log_id;
--> statement-breakpoint
UPDATE haccp_corrective_actions AS t SET facility_id = r.facility_id, facility_defaulted = r.facility_defaulted
FROM haccp_calibration_records AS r
WHERE t.facility_id IS NULL AND t.calibration_id IS NOT NULL AND r.id = t.calibration_id;
--> statement-breakpoint
UPDATE haccp_corrective_actions AS t SET facility_id = b.facility_id
FROM production_batches AS b
WHERE t.facility_id IS NULL AND t.batch_id IS NOT NULL AND b.id = t.batch_id;
--> statement-breakpoint
UPDATE haccp_corrective_actions AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE haccp_corrective_actions ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT haccp_corrective_actions_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX haccp_corrective_actions_workspace_facility_idx ON haccp_corrective_actions (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER haccp_corrective_actions_facility BEFORE INSERT ON haccp_corrective_actions
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE haccp_day_signoffs ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE haccp_day_signoffs AS t SET facility_id = p.covered_facility_ids[1]
FROM haccp_plans AS p
WHERE t.facility_id IS NULL AND p.id = t.plan_id AND cardinality(p.covered_facility_ids) = 1;
--> statement-breakpoint
UPDATE haccp_day_signoffs AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE haccp_day_signoffs ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT haccp_day_signoffs_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX haccp_day_signoffs_workspace_facility_idx ON haccp_day_signoffs (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER haccp_day_signoffs_facility BEFORE INSERT ON haccp_day_signoffs
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_pest_devices ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_pest_devices AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND t.area_id IS NOT NULL AND a.id = t.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_pest_devices AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_pest_devices ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_pest_devices_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_pest_devices_workspace_facility_idx ON site_pest_devices (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_pest_devices_facility BEFORE INSERT ON site_pest_devices
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_pest_visits ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_pest_visits AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_pest_visits ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_pest_visits_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_pest_visits_workspace_facility_idx ON site_pest_visits (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_pest_visits_facility BEFORE INSERT ON site_pest_visits
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_glass_items ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_glass_items AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND a.id = t.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_glass_items AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_glass_items ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_glass_items_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_glass_items_workspace_facility_idx ON site_glass_items (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_glass_items_facility BEFORE INSERT ON site_glass_items
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_glass_checks ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_glass_checks AS t SET facility_id = i.facility_id, facility_defaulted = i.facility_defaulted
FROM site_glass_items AS i
WHERE t.facility_id IS NULL AND i.id = t.item_id;
--> statement-breakpoint
UPDATE site_glass_checks AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_glass_checks ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_glass_checks_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_glass_checks_workspace_facility_idx ON site_glass_checks (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_glass_checks_facility BEFORE INSERT ON site_glass_checks
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_glass_breakages ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_glass_breakages AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND a.id = t.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_glass_breakages AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_glass_breakages ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_glass_breakages_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_glass_breakages_workspace_facility_idx ON site_glass_breakages (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_glass_breakages_facility BEFORE INSERT ON site_glass_breakages
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_storage_units ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_storage_units AS t SET facility_id = a.facility_id
FROM assets AS a
WHERE t.facility_id IS NULL AND t.area_id IS NOT NULL AND a.id = t.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_storage_units AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_storage_units ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_storage_units_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_storage_units_workspace_facility_idx ON site_storage_units (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_storage_units_facility BEFORE INSERT ON site_storage_units
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_storage_readings ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_storage_readings AS t SET facility_id = u.facility_id, facility_defaulted = u.facility_defaulted
FROM site_storage_units AS u
WHERE t.facility_id IS NULL AND u.id = t.unit_id;
--> statement-breakpoint
UPDATE site_storage_readings AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_storage_readings ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_storage_readings_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_storage_readings_workspace_facility_idx ON site_storage_readings (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_storage_readings_facility BEFORE INSERT ON site_storage_readings
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_corrective_actions ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_corrective_actions AS t SET facility_id = r.facility_id, facility_defaulted = r.facility_defaulted
FROM site_storage_readings AS r
WHERE t.facility_id IS NULL AND t.reading_id IS NOT NULL AND r.id = t.reading_id;
--> statement-breakpoint
UPDATE site_corrective_actions AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_corrective_actions ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_corrective_actions_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_corrective_actions_workspace_facility_idx ON site_corrective_actions (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_corrective_actions_facility BEFORE INSERT ON site_corrective_actions
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE site_checklist_checks ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE site_checklist_checks AS c SET facility_id = t.facility_id
FROM site_checklist_templates AS t
WHERE c.facility_id IS NULL AND t.id = c.template_id AND t.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_checklist_checks AS c SET facility_id = a.facility_id
FROM assets AS a
WHERE c.facility_id IS NULL AND c.area_id IS NOT NULL AND a.id = c.area_id AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE site_checklist_checks AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE site_checklist_checks ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT site_checklist_checks_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX site_checklist_checks_workspace_facility_idx ON site_checklist_checks (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER site_checklist_checks_facility BEFORE INSERT ON site_checklist_checks
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE kitchen_days ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE kitchen_days AS d SET facility_id = c.facility_id
FROM site_checklist_checks AS c
WHERE d.facility_id IS NULL AND c.id = COALESCE(d.opening_id, d.closing_id);
--> statement-breakpoint
UPDATE kitchen_days AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE kitchen_days ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT kitchen_days_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX kitchen_days_workspace_facility_idx ON kitchen_days (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER kitchen_days_facility BEFORE INSERT ON kitchen_days
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE kitchen_probes ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE kitchen_probes AS r SET facility_id = d.facility_id, facility_defaulted = d.facility_defaulted
FROM kitchen_days AS d
WHERE r.facility_id IS NULL AND d.workspace_id = r.workspace_id AND d.day = r.day;
--> statement-breakpoint
UPDATE kitchen_probes AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE kitchen_probes ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT kitchen_probes_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX kitchen_probes_workspace_facility_idx ON kitchen_probes (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER kitchen_probes_facility BEFORE INSERT ON kitchen_probes
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
ALTER TABLE kitchen_reviews ADD COLUMN facility_id uuid,
  ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE kitchen_reviews AS r SET facility_id = d.facility_id, facility_defaulted = d.facility_defaulted
FROM kitchen_days AS d
WHERE r.facility_id IS NULL AND d.workspace_id = r.workspace_id AND d.day = r.day;
--> statement-breakpoint
UPDATE kitchen_reviews AS t
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE t.workspace_id = w.id AND t.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE kitchen_reviews ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT kitchen_reviews_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX kitchen_reviews_workspace_facility_idx ON kitchen_reviews (workspace_id, facility_id);
--> statement-breakpoint
CREATE TRIGGER kitchen_reviews_facility BEFORE INSERT ON kitchen_reviews
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_row_facility();
--> statement-breakpoint
DROP INDEX haccp_day_signoffs_plan_day_key;
--> statement-breakpoint
CREATE UNIQUE INDEX haccp_day_signoffs_plan_facility_day_key
  ON haccp_day_signoffs (plan_id, facility_id, day);
--> statement-breakpoint
ALTER TABLE kitchen_days DROP CONSTRAINT kitchen_days_workspace_day_key;
--> statement-breakpoint
ALTER TABLE kitchen_days ADD CONSTRAINT kitchen_days_workspace_facility_day_key
  UNIQUE (workspace_id, facility_id, day);
--> statement-breakpoint
-- Validation, verification and review of a plan, signed off per covered facility.
CREATE TABLE haccp_plan_facility_signoffs (
  id uuid PRIMARY KEY NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES haccp_plans (id),
  plan_version_id uuid REFERENCES haccp_plan_versions (id),
  facility_id uuid NOT NULL,
  kind text NOT NULL,
  signed_by uuid REFERENCES users (id) ON DELETE SET NULL,
  signed_at timestamp with time zone NOT NULL DEFAULT now(),
  note text,
  CONSTRAINT haccp_plan_facility_signoffs_kind_check CHECK (kind IN ('validation', 'verification', 'review')),
  CONSTRAINT haccp_plan_facility_signoffs_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
    REFERENCES facilities (workspace_id, id)
);
--> statement-breakpoint
CREATE INDEX haccp_plan_facility_signoffs_plan_idx
  ON haccp_plan_facility_signoffs (plan_id, facility_id, kind, signed_at);
