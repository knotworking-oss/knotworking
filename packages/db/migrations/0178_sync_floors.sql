CREATE TABLE "sync_floors" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"floor" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sync_floors" ADD CONSTRAINT "sync_floors_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;