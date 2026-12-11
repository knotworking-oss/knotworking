-- Work centres have no direct production-line or asset link. Use the batch facility when all
-- non-deleted, non-cancelled job cards on non-deleted, non-cancelled batches agree. Completed work
-- counts as evidence. With no evidence or conflicting sites, keep the workspace primary and flag
-- multi-site workspaces for review. Existing job cards keep their batch's facility and frozen rate.
ALTER TABLE work_centres ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE work_centres ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE work_centres AS c
SET facility_id = evidence.facility_id
FROM (
  SELECT j.workspace_id, j.work_centre_id, min(b.facility_id::text)::uuid AS facility_id
  FROM job_cards AS j
  JOIN production_batches AS b ON b.workspace_id = j.workspace_id AND b.id = j.batch_id
  WHERE j.deleted_at IS NULL AND j.status <> 'cancelled'
    AND b.deleted_at IS NULL AND b.status <> 'cancelled'
  GROUP BY j.workspace_id, j.work_centre_id
  HAVING count(DISTINCT b.facility_id) = 1
) AS evidence
WHERE c.workspace_id = evidence.workspace_id AND c.id = evidence.work_centre_id;
--> statement-breakpoint
UPDATE work_centres AS c
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE c.workspace_id = w.id AND c.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE work_centres ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT work_centres_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX work_centres_facility_idx ON work_centres (workspace_id, facility_id, status);
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = c.facility_id
FROM work_centres AS c
WHERE sc.entity = 'work_centre' AND sc.workspace_id = c.workspace_id AND sc.entity_id = c.id
  AND sc.facility_id IS NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = b.facility_id
FROM job_cards AS j
JOIN production_batches AS b ON b.workspace_id = j.workspace_id AND b.id = j.batch_id
WHERE sc.entity = 'job_card' AND sc.workspace_id = j.workspace_id AND sc.entity_id = j.id
  AND sc.facility_id IS NULL;
--> statement-breakpoint
CREATE FUNCTION default_work_centre_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER work_centre_facility BEFORE INSERT ON work_centres
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_work_centre_facility();
