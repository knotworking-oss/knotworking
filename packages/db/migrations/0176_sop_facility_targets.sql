ALTER TABLE sop_targets ADD COLUMN facility_id uuid,
  ADD CONSTRAINT sop_targets_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id) REFERENCES facilities (workspace_id, id),
  DROP CONSTRAINT sop_targets_one_kind;
--> statement-breakpoint
ALTER TABLE sop_targets ADD CONSTRAINT sop_targets_one_kind CHECK (num_nonnulls(job_role_id, user_id, facility_id) = 1);
--> statement-breakpoint
CREATE UNIQUE INDEX sop_targets_facility_key ON sop_targets (sop_id, facility_id);
