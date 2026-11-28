ALTER TABLE "job_cards" ADD COLUMN "scheduled_on" date;--> statement-breakpoint
CREATE INDEX "job_cards_workspace_schedule_idx" ON "job_cards" USING btree ("workspace_id","scheduled_on");