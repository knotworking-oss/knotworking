ALTER TABLE stock_locations ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE stock_locations ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE stock_locations AS l
SET facility_id = a.facility_id
FROM facility_stock_locations AS a
WHERE l.id = a.location_id;
--> statement-breakpoint
UPDATE stock_locations AS l
SET facility_id = w.primary_facility_id, facility_defaulted = EXISTS (SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id)
FROM workspaces AS w
WHERE l.workspace_id = w.id AND l.facility_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX facilities_workspace_id_key ON facilities (workspace_id, id);
--> statement-breakpoint
ALTER TABLE stock_locations ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT stock_locations_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX stock_locations_facility_idx ON stock_locations (workspace_id, facility_id);
--> statement-breakpoint
CREATE FUNCTION default_stock_location_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER stock_location_primary BEFORE INSERT ON stock_locations
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_stock_location_facility();
--> statement-breakpoint
-- Keep the previous assignment interface for the transition release. Conditions on the
-- updates terminate the mirror after one pass and avoid writes for unchanged assignments.
INSERT INTO facility_stock_locations (location_id, facility_id)
SELECT id, facility_id FROM stock_locations
ON CONFLICT (location_id) DO NOTHING;
--> statement-breakpoint
CREATE FUNCTION mirror_stock_location_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO facility_stock_locations (location_id, facility_id) VALUES (NEW.id, NEW.facility_id)
  ON CONFLICT (location_id) DO UPDATE SET facility_id = EXCLUDED.facility_id
  WHERE facility_stock_locations.facility_id IS DISTINCT FROM EXCLUDED.facility_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER mirror_stock_location_assignment AFTER INSERT OR UPDATE OF facility_id ON stock_locations
FOR EACH ROW EXECUTE FUNCTION mirror_stock_location_assignment();
--> statement-breakpoint
CREATE FUNCTION apply_legacy_stock_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE stock_locations l SET facility_id = w.primary_facility_id, facility_defaulted = false
    FROM workspaces w WHERE l.id = OLD.location_id AND l.workspace_id = w.id;
    RETURN OLD;
  END IF;
  UPDATE stock_locations SET facility_id = NEW.facility_id, facility_defaulted = false
  WHERE id = NEW.location_id AND facility_id IS DISTINCT FROM NEW.facility_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER apply_legacy_stock_assignment AFTER INSERT OR UPDATE OR DELETE ON facility_stock_locations
FOR EACH ROW EXECUTE FUNCTION apply_legacy_stock_assignment();
