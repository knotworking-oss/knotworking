-- Assets (areas Required, non-area assets Optional and matching parent area),
-- HSE registers (Optional), and HSE incidents (Optional).
-- Maintenance (tasks, records, work orders, site_assets) and HSE permits derive
-- their facility from assets.facility_id.
ALTER TABLE assets ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE assets ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Every existing area is assigned to the workspace primary facility (flagged for review
-- in workspaces that already have more than one facility).
UPDATE assets AS a
SET facility_id = w.primary_facility_id,
    facility_defaulted = EXISTS (
      SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id
    )
FROM workspaces AS w
WHERE a.workspace_id = w.id
  AND a.kind = 'area'
  AND a.facility_id IS NULL;
--> statement-breakpoint
-- Non-area assets inside an area inherit their area's facility; non-area assets without
-- a parent area stay NULL (group-owned).
UPDATE assets AS a
SET facility_id = p.facility_id
FROM assets AS p
WHERE a.parent_area_id = p.id
  AND a.workspace_id = p.workspace_id
  AND a.facility_id IS NULL
  AND p.facility_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE assets
  ADD CONSTRAINT assets_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id),
  ADD CONSTRAINT assets_area_facility_chk CHECK (kind <> 'area' OR facility_id IS NOT NULL);
--> statement-breakpoint
CREATE INDEX assets_workspace_facility_idx ON assets (workspace_id, facility_id, kind, status);
--> statement-breakpoint
CREATE FUNCTION default_asset_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_area_id IS NOT NULL THEN
    SELECT facility_id INTO NEW.facility_id
    FROM assets
    WHERE id = NEW.parent_area_id AND workspace_id = NEW.workspace_id;
  END IF;
  IF NEW.facility_id IS NULL AND NEW.kind = 'area' THEN
    SELECT primary_facility_id INTO NEW.facility_id
    FROM workspaces
    WHERE id = NEW.workspace_id;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER asset_facility BEFORE INSERT ON assets
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_asset_facility();
--> statement-breakpoint
-- HSE registers: Optional facility scope (NULL = group-wide).
ALTER TABLE hse_records ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE hse_records
  ADD CONSTRAINT hse_records_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX hse_records_workspace_facility_idx ON hse_records (workspace_id, facility_id, kind, status);
--> statement-breakpoint
-- HSE incidents: Optional facility scope (NULL = off-site / group).
ALTER TABLE hse_incidents ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE hse_incidents
  ADD CONSTRAINT hse_incidents_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX hse_incidents_workspace_facility_idx ON hse_incidents (workspace_id, facility_id, status);
--> statement-breakpoint
-- Backfill historical maintenance_due notifications with their asset's facility.
UPDATE notifications AS n
SET facility_id = a.facility_id
FROM site_maintenance_tasks AS t
JOIN assets AS a ON a.id = t.asset_id AND a.workspace_id = t.workspace_id
WHERE n.type = 'maintenance_due'
  AND n.facility_id IS NULL
  AND n.workspace_id = t.workspace_id
  AND (n.data->>'subjectId') ~ '^[0-9a-fA-F-]{36}$'
  AND t.id = (n.data->>'subjectId')::uuid
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
-- Backfill historical sync_changes stamps for assets, maintenance, HSE permits and permit attachments
-- whose asset now belongs to a facility.
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM assets AS a
WHERE sc.entity = 'asset'
  AND sc.facility_id IS NULL
  AND sc.entity_id = a.id
  AND sc.workspace_id = a.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM site_assets AS sa
JOIN assets AS a ON a.id = sa.id AND a.workspace_id = sa.workspace_id
WHERE sc.entity = 'site_asset'
  AND sc.facility_id IS NULL
  AND sc.entity_id = sa.id
  AND sc.workspace_id = sa.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM site_maintenance_tasks AS t
JOIN assets AS a ON a.id = t.asset_id AND a.workspace_id = t.workspace_id
WHERE sc.entity = 'site_maintenance_task'
  AND sc.facility_id IS NULL
  AND sc.entity_id = t.id
  AND sc.workspace_id = t.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM site_maintenance_records AS r
JOIN assets AS a ON a.id = r.asset_id AND a.workspace_id = r.workspace_id
WHERE sc.entity = 'site_maintenance_record'
  AND sc.facility_id IS NULL
  AND sc.entity_id = r.id
  AND sc.workspace_id = r.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM site_work_orders AS w
JOIN assets AS a ON a.id = w.asset_id AND a.workspace_id = w.workspace_id
WHERE sc.entity = 'site_work_order'
  AND sc.facility_id IS NULL
  AND sc.entity_id = w.id
  AND sc.workspace_id = w.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM hse_permits AS p
JOIN assets AS a ON a.id = p.asset_id AND a.workspace_id = p.workspace_id
WHERE sc.entity = 'hse_permit'
  AND sc.facility_id IS NULL
  AND sc.entity_id = p.id
  AND sc.workspace_id = p.workspace_id
  AND a.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = a.facility_id
FROM attachments AS att
JOIN hse_permits AS p ON p.id = att.entity_id AND p.workspace_id = att.workspace_id
JOIN assets AS a ON a.id = p.asset_id AND a.workspace_id = p.workspace_id
WHERE sc.entity = 'attachment'
  AND sc.facility_id IS NULL
  AND sc.entity_id = att.id
  AND sc.workspace_id = att.workspace_id
  AND att.entity_type = 'hse_permit'
  AND a.facility_id IS NOT NULL;
