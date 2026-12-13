CREATE TABLE "privacy_maintenance_runs" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"last_run_at" timestamp with time zone NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"drained" boolean DEFAULT true NOT NULL,
	"visits_deleted" integer DEFAULT 0 NOT NULL,
	"visitor_notifications_deleted" integer DEFAULT 0 NOT NULL,
	"visitor_rejections_deleted" integer DEFAULT 0 NOT NULL,
	"candidates_anonymised" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "privacy_maintenance_runs" ADD CONSTRAINT "privacy_maintenance_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;