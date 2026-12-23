ALTER TABLE "privacy_maintenance_runs" ADD COLUMN "assistant_chats_deleted" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "assistant_retention_months" integer;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_assistant_retention_months_check" CHECK ("workspaces"."assistant_retention_months" between 1 and 120);