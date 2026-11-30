CREATE TABLE "material_conversions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"actor_id" uuid,
	"command_id" uuid NOT NULL,
	"snapshot" text NOT NULL,
	"selection" jsonb NOT NULL,
	"lineage" jsonb NOT NULL,
	"destination_id" uuid NOT NULL,
	"destination_reference" text NOT NULL,
	"purchase_line_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "material_conversions" ADD CONSTRAINT "material_conversions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "material_conversions" ADD CONSTRAINT "material_conversions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "material_conversions_workspace_created_idx" ON "material_conversions" USING btree ("workspace_id","created_at");