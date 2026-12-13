CREATE TABLE "attachment_deletions" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"candidate_id" uuid,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "attachment_deletions_due_idx" ON "attachment_deletions" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "attachment_deletions_workspace_idx" ON "attachment_deletions" USING btree ("workspace_id","candidate_id");