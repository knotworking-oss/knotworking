ALTER TABLE production_lines ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE production_lines ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE production_lines AS l
SET facility_id = a.facility_id
FROM facility_production_lines AS a
JOIN facilities AS f ON f.id = a.facility_id
WHERE l.id = a.line_id AND f.workspace_id = l.workspace_id;
--> statement-breakpoint
UPDATE production_lines AS l
SET facility_id = w.primary_facility_id, facility_defaulted = EXISTS (SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id)
FROM workspaces AS w
WHERE l.workspace_id = w.id AND l.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE production_lines ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT production_lines_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX production_lines_facility_idx ON production_lines (workspace_id, facility_id);
--> statement-breakpoint
-- A batch is made where its line is. A batch with no line takes its output location's facility,
-- and one with neither the workspace primary.
ALTER TABLE production_batches ADD COLUMN facility_id uuid;
--> statement-breakpoint
UPDATE production_batches AS b
SET facility_id = coalesce(
  (SELECT l.facility_id FROM production_lines l WHERE l.id = b.line_id),
  (SELECT s.facility_id FROM stock_locations s WHERE s.id = b.output_location_id),
  (SELECT w.primary_facility_id FROM workspaces w WHERE w.id = b.workspace_id)
);
--> statement-breakpoint
ALTER TABLE production_batches ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT production_batches_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX production_batches_facility_idx ON production_batches (workspace_id, facility_id, planned_on);
--> statement-breakpoint
CREATE FUNCTION default_production_line_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER production_line_primary BEFORE INSERT ON production_lines
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_production_line_facility();
--> statement-breakpoint
CREATE FUNCTION default_production_batch_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.facility_id := coalesce(
    (SELECT facility_id FROM production_lines WHERE id = NEW.line_id),
    (SELECT facility_id FROM stock_locations WHERE id = NEW.output_location_id),
    (SELECT primary_facility_id FROM workspaces WHERE id = NEW.workspace_id)
  );
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER production_batch_facility BEFORE INSERT ON production_batches
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_production_batch_facility();
--> statement-breakpoint
-- Moving a line moves the batches made on it, so their history and records go with the line.
CREATE FUNCTION move_production_line_batches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE production_batches SET facility_id = NEW.facility_id
  WHERE line_id = NEW.id AND facility_id IS DISTINCT FROM NEW.facility_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER move_production_line_batches AFTER UPDATE OF facility_id ON production_lines
FOR EACH ROW WHEN (OLD.facility_id IS DISTINCT FROM NEW.facility_id)
EXECUTE FUNCTION move_production_line_batches();
--> statement-breakpoint
-- Keep the previous assignment interface for the transition release. Conditions on the
-- updates terminate the mirror after one pass and avoid writes for unchanged assignments.
INSERT INTO facility_production_lines (line_id, facility_id)
SELECT id, facility_id FROM production_lines
ON CONFLICT (line_id) DO UPDATE SET facility_id = EXCLUDED.facility_id;
--> statement-breakpoint
CREATE FUNCTION mirror_production_line_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO facility_production_lines (line_id, facility_id) VALUES (NEW.id, NEW.facility_id)
  ON CONFLICT (line_id) DO UPDATE SET facility_id = EXCLUDED.facility_id
  WHERE facility_production_lines.facility_id IS DISTINCT FROM EXCLUDED.facility_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER mirror_production_line_assignment AFTER INSERT OR UPDATE OF facility_id ON production_lines
FOR EACH ROW EXECUTE FUNCTION mirror_production_line_assignment();
--> statement-breakpoint
CREATE FUNCTION apply_legacy_production_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE production_lines l SET facility_id = w.primary_facility_id, facility_defaulted = false
    FROM workspaces w WHERE l.id = OLD.line_id AND l.workspace_id = w.id;
    RETURN OLD;
  END IF;
  UPDATE production_lines SET facility_id = NEW.facility_id, facility_defaulted = false
  WHERE id = NEW.line_id AND facility_id IS DISTINCT FROM NEW.facility_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER apply_legacy_production_assignment AFTER INSERT OR UPDATE OR DELETE ON facility_production_lines
FOR EACH ROW EXECUTE FUNCTION apply_legacy_production_assignment();
