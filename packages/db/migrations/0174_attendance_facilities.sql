-- A kiosk may be removed. Keep the facility on each event and visit, including manual events.
ALTER TABLE attendance_devices ADD COLUMN facility_id uuid,
  ADD CONSTRAINT attendance_devices_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE attendance_devices t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE attendance_devices ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_devices_facility_idx ON attendance_devices (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE attendance_events ADD COLUMN facility_id uuid,
  ADD CONSTRAINT attendance_events_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE attendance_events t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE attendance_events ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_events_facility_idx ON attendance_events (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE attendance_visits ADD COLUMN facility_id uuid,
  ADD CONSTRAINT attendance_visits_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE attendance_visits t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE attendance_visits ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_visits_facility_idx ON attendance_visits (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE attendance_roll_calls ADD COLUMN facility_id uuid,
  ADD CONSTRAINT attendance_roll_calls_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE attendance_roll_calls t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE attendance_roll_calls ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_roll_calls_facility_idx ON attendance_roll_calls (workspace_id, facility_id);
--> statement-breakpoint
ALTER TABLE attendance_kiosk_rejections ADD COLUMN facility_id uuid,
  ADD CONSTRAINT attendance_kiosk_rejections_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
UPDATE attendance_kiosk_rejections t SET facility_id = w.primary_facility_id FROM workspaces w WHERE w.id = t.workspace_id;
--> statement-breakpoint
ALTER TABLE attendance_kiosk_rejections ALTER COLUMN facility_id SET NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_kiosk_rejections_facility_idx ON attendance_kiosk_rejections (workspace_id, facility_id);
--> statement-breakpoint
CREATE UNIQUE INDEX attendance_roll_calls_open_key ON attendance_roll_calls (workspace_id, facility_id) WHERE ended_at IS NULL;
