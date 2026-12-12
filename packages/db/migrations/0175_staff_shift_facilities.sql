-- Existing staff continue to work across the group. A shift follows its line where one exists.
ALTER TABLE staff ADD COLUMN home_facility_id uuid,
  ADD CONSTRAINT staff_workspace_home_facility_fk FOREIGN KEY (workspace_id, home_facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX staff_home_facility_idx ON staff (workspace_id, home_facility_id);
--> statement-breakpoint
ALTER TABLE workforce_shifts ADD COLUMN facility_id uuid,
  ADD CONSTRAINT workforce_shifts_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE workforce_shifts s SET facility_id = coalesce(
  (SELECT l.facility_id FROM production_lines l WHERE l.id = s.line_id AND l.workspace_id = s.workspace_id),
  w.primary_facility_id
) FROM workspaces w WHERE w.id = s.workspace_id;
--> statement-breakpoint
ALTER TABLE workforce_shifts ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
DROP INDEX workforce_shifts_name_key;
--> statement-breakpoint
CREATE UNIQUE INDEX workforce_shifts_name_key ON workforce_shifts (workspace_id, facility_id, lower(name));
