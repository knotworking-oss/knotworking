CREATE TABLE "governance_objective_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"objective_id" uuid NOT NULL,
	"project_id" uuid,
	"initiative_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "governance_objective_links_one_target" CHECK (num_nonnulls("governance_objective_links"."project_id", "governance_objective_links"."initiative_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "governance_objectives" ADD COLUMN "progress_mode" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_objective_links" ADD CONSTRAINT "governance_objective_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_objective_links" ADD CONSTRAINT "governance_objective_links_objective_id_governance_objectives_id_fk" FOREIGN KEY ("objective_id") REFERENCES "public"."governance_objectives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_objective_links" ADD CONSTRAINT "governance_objective_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_objective_links" ADD CONSTRAINT "governance_objective_links_initiative_id_initiatives_id_fk" FOREIGN KEY ("initiative_id") REFERENCES "public"."initiatives"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_objective_links" ADD CONSTRAINT "governance_objective_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_objective_links_project_key" ON "governance_objective_links" USING btree ("objective_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "governance_objective_links_initiative_key" ON "governance_objective_links" USING btree ("objective_id","initiative_id");--> statement-breakpoint
CREATE INDEX "governance_objective_links_project_idx" ON "governance_objective_links" USING btree ("workspace_id","project_id");--> statement-breakpoint
CREATE INDEX "governance_objective_links_initiative_idx" ON "governance_objective_links" USING btree ("workspace_id","initiative_id");--> statement-breakpoint
-- Keep the links made with Roadmap's single goal per initiative or project (targets that still exist).
INSERT INTO "governance_objective_links" ("id", "workspace_id", "objective_id", "project_id", "initiative_id", "created_at")
SELECT g."id", g."workspace_id", g."objective_id",
  CASE WHEN g."target" = 'project' THEN g."target_id" END,
  CASE WHEN g."target" = 'initiative' THEN g."target_id" END,
  now()
FROM "roadmap_goals" g
WHERE (g."target" = 'project' AND EXISTS (SELECT 1 FROM "projects" p WHERE p."id" = g."target_id" AND p."workspace_id" = g."workspace_id"))
  OR (g."target" = 'initiative' AND EXISTS (SELECT 1 FROM "initiatives" i WHERE i."id" = g."target_id" AND i."workspace_id" = g."workspace_id"));--> statement-breakpoint
DROP TABLE "roadmap_goals" CASCADE;
