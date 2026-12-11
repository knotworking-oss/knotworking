-- Retail records (waste, till sales imports and retail stock counts) carry their required facility.
-- Backfill from the reviewed stock location, else from the first posted stock movement's location,
-- else default to the workspace primary (flagged for review in multi-site workspaces).
ALTER TABLE retail_records ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE retail_records ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE retail_records AS r
SET facility_id = loc.facility_id
FROM stock_locations AS loc
WHERE r.facility_id IS NULL
  AND r.review->>'locationId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
  AND loc.workspace_id = r.workspace_id
  AND loc.id = (r.review->>'locationId')::uuid;
--> statement-breakpoint
UPDATE retail_records AS r
SET facility_id = loc.facility_id
FROM stock_movements AS m
JOIN stock_locations AS loc ON loc.workspace_id = m.workspace_id AND loc.id = m.location_id
WHERE r.facility_id IS NULL
  AND array_length(r.movement_ids, 1) > 0
  AND m.workspace_id = r.workspace_id
  AND m.id = r.movement_ids[1];
--> statement-breakpoint
UPDATE retail_records AS r
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE r.workspace_id = w.id AND r.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE retail_records ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT retail_records_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX retail_records_workspace_facility_kind_idx
  ON retail_records (workspace_id, facility_id, kind, applied_at, id);
--> statement-breakpoint
CREATE FUNCTION default_retail_record_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER retail_record_facility BEFORE INSERT ON retail_records
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_retail_record_facility();
