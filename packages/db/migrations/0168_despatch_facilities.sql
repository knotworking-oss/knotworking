-- Despatches carry their ship-from facility. When every line on an existing despatch comes from
-- locations at one facility, assign the despatch there. Otherwise (no lines or legacy lines across
-- multiple facilities), assign the workspace primary and flag multi-site workspaces for review.
ALTER TABLE despatches ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE despatches ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE despatches AS d
SET facility_id = evidence.facility_id
FROM (
  SELECT dl.workspace_id, dl.despatch_id, min(loc.facility_id::text)::uuid AS facility_id
  FROM despatch_lines AS dl
  JOIN stock_locations AS loc ON loc.workspace_id = dl.workspace_id AND loc.id = dl.location_id
  GROUP BY dl.workspace_id, dl.despatch_id
  HAVING count(DISTINCT loc.facility_id) = 1
) AS evidence
WHERE d.workspace_id = evidence.workspace_id AND d.id = evidence.despatch_id;
--> statement-breakpoint
UPDATE despatches AS d
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE d.workspace_id = w.id AND d.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE despatches ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT despatches_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX despatches_workspace_facility_date_idx ON despatches (workspace_id, facility_id, despatched_on);
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = d.facility_id
FROM despatches AS d
WHERE sc.entity = 'despatch' AND sc.workspace_id = d.workspace_id AND sc.entity_id = d.id
  AND NOT d.facility_defaulted AND sc.facility_id IS NULL;
--> statement-breakpoint
CREATE FUNCTION default_despatch_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER despatch_facility BEFORE INSERT ON despatches
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_despatch_facility();
