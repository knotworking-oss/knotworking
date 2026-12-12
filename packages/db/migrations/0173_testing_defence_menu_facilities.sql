ALTER TABLE testing_sampling_points ADD COLUMN facility_id uuid,
  ADD CONSTRAINT testing_sampling_points_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE testing_sampling_points t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE testing_sampling_points ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX testing_sampling_points_facility_idx ON testing_sampling_points (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE testing_samples ADD COLUMN facility_id uuid,
  ADD CONSTRAINT testing_samples_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE testing_samples t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE testing_samples ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX testing_samples_facility_idx ON testing_samples (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE defence_assessments ADD COLUMN facility_id uuid,
  ADD CONSTRAINT defence_assessments_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX defence_assessments_facility_idx ON defence_assessments (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE defence_assessment_versions ADD COLUMN facility_id uuid,
  ADD CONSTRAINT defence_assessment_versions_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX defence_assessment_versions_facility_idx ON defence_assessment_versions (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE defence_controls ADD COLUMN facility_id uuid,
  ADD CONSTRAINT defence_controls_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX defence_controls_facility_idx ON defence_controls (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE defence_checks ADD COLUMN facility_id uuid,
  ADD CONSTRAINT defence_checks_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX defence_checks_facility_idx ON defence_checks (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE defence_exercises ADD COLUMN facility_id uuid,
  ADD CONSTRAINT defence_exercises_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX defence_exercises_facility_idx ON defence_exercises (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE food_menus ADD UNIQUE (workspace_id, id);
--> statement-breakpoint
CREATE TABLE menu_facilities (
  workspace_id uuid NOT NULL,
  menu_id uuid NOT NULL,
  facility_id uuid NOT NULL,
  PRIMARY KEY (menu_id, facility_id),
  FOREIGN KEY (workspace_id, menu_id) REFERENCES food_menus (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id)
);
--> statement-breakpoint
-- Older imports omit the facility. Point samples always follow their point.
CREATE FUNCTION default_testing_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'testing_samples' THEN
    IF NEW.sampling_point_id IS NOT NULL THEN
      SELECT facility_id INTO STRICT NEW.facility_id FROM testing_sampling_points
      WHERE workspace_id = NEW.workspace_id AND id = NEW.sampling_point_id;
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.facility_id IS NULL THEN
    SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER testing_point_facility BEFORE INSERT ON testing_sampling_points
FOR EACH ROW EXECUTE FUNCTION default_testing_facility();
--> statement-breakpoint
CREATE TRIGGER testing_sample_facility BEFORE INSERT ON testing_samples
FOR EACH ROW EXECUTE FUNCTION default_testing_facility();
