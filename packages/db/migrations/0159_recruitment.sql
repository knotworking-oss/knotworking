CREATE TABLE "recruitment_application_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"from_stage_id" uuid,
	"to_stage_id" uuid,
	"from_stage_name" text,
	"to_stage_name" text,
	"rejection_reason" text,
	"note" text,
	"actor_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recruitment_applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"opening_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"stage_id" uuid NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"rejection_reason" text,
	"closed_at" timestamp with time zone,
	"staff_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "recruitment_candidates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"email" text,
	"phone" text,
	"source" text,
	"notes" text,
	"anonymised_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "recruitment_interview_feedback" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"interview_id" uuid NOT NULL,
	"interviewer_id" uuid NOT NULL,
	"rating" smallint,
	"recommendation" text,
	"notes" text,
	"submitted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "recruitment_interview_feedback_rating_check" CHECK ("recruitment_interview_feedback"."rating" is null or "recruitment_interview_feedback"."rating" between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "recruitment_interviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"opening_id" uuid NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"location" text,
	"meeting_id" uuid,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "recruitment_interviews_time_check" CHECK ("recruitment_interviews"."ends_at" > "recruitment_interviews"."starts_at")
);
--> statement-breakpoint
CREATE TABLE "recruitment_offers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"salary" numeric(14, 2) NOT NULL,
	"salary_period" text NOT NULL,
	"start_date" date,
	"notes" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"decided_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "recruitment_offers_salary_check" CHECK ("recruitment_offers"."salary" >= 0)
);
--> statement-breakpoint
CREATE TABLE "recruitment_opening_stages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"opening_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'active' NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "recruitment_openings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"department" text,
	"location" text,
	"employment_type" text NOT NULL,
	"hiring_manager_id" uuid,
	"hiring_team_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"headcount" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"description" text,
	"opened_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "recruitment_openings_headcount_check" CHECK ("recruitment_openings"."headcount" > 0)
);
--> statement-breakpoint
CREATE TABLE "recruitment_settings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"stage_template" jsonb NOT NULL,
	"rejected_retention_months" integer,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "recruitment_application_events" ADD CONSTRAINT "recruitment_application_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_application_events" ADD CONSTRAINT "recruitment_application_events_application_id_recruitment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."recruitment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_application_events" ADD CONSTRAINT "recruitment_application_events_from_stage_id_recruitment_opening_stages_id_fk" FOREIGN KEY ("from_stage_id") REFERENCES "public"."recruitment_opening_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_application_events" ADD CONSTRAINT "recruitment_application_events_to_stage_id_recruitment_opening_stages_id_fk" FOREIGN KEY ("to_stage_id") REFERENCES "public"."recruitment_opening_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_application_events" ADD CONSTRAINT "recruitment_application_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_opening_id_recruitment_openings_id_fk" FOREIGN KEY ("opening_id") REFERENCES "public"."recruitment_openings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_candidate_id_recruitment_candidates_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."recruitment_candidates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_stage_id_recruitment_opening_stages_id_fk" FOREIGN KEY ("stage_id") REFERENCES "public"."recruitment_opening_stages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_staff_id_staff_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_applications" ADD CONSTRAINT "recruitment_applications_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_candidates" ADD CONSTRAINT "recruitment_candidates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_candidates" ADD CONSTRAINT "recruitment_candidates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interview_feedback" ADD CONSTRAINT "recruitment_interview_feedback_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interview_feedback" ADD CONSTRAINT "recruitment_interview_feedback_interview_id_recruitment_interviews_id_fk" FOREIGN KEY ("interview_id") REFERENCES "public"."recruitment_interviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interview_feedback" ADD CONSTRAINT "recruitment_interview_feedback_interviewer_id_users_id_fk" FOREIGN KEY ("interviewer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interviews" ADD CONSTRAINT "recruitment_interviews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interviews" ADD CONSTRAINT "recruitment_interviews_application_id_recruitment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."recruitment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interviews" ADD CONSTRAINT "recruitment_interviews_opening_id_recruitment_openings_id_fk" FOREIGN KEY ("opening_id") REFERENCES "public"."recruitment_openings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interviews" ADD CONSTRAINT "recruitment_interviews_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_interviews" ADD CONSTRAINT "recruitment_interviews_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_application_id_recruitment_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."recruitment_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_offers" ADD CONSTRAINT "recruitment_offers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_opening_stages" ADD CONSTRAINT "recruitment_opening_stages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_opening_stages" ADD CONSTRAINT "recruitment_opening_stages_opening_id_recruitment_openings_id_fk" FOREIGN KEY ("opening_id") REFERENCES "public"."recruitment_openings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_openings" ADD CONSTRAINT "recruitment_openings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_openings" ADD CONSTRAINT "recruitment_openings_hiring_manager_id_users_id_fk" FOREIGN KEY ("hiring_manager_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_openings" ADD CONSTRAINT "recruitment_openings_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_settings" ADD CONSTRAINT "recruitment_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recruitment_application_events_application_idx" ON "recruitment_application_events" USING btree ("application_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "recruitment_applications_pair_key" ON "recruitment_applications" USING btree ("opening_id","candidate_id") WHERE "recruitment_applications"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "recruitment_applications_opening_idx" ON "recruitment_applications" USING btree ("opening_id","stage_id","status");--> statement-breakpoint
CREATE INDEX "recruitment_applications_candidate_idx" ON "recruitment_applications" USING btree ("candidate_id");--> statement-breakpoint
CREATE INDEX "recruitment_applications_workspace_idx" ON "recruitment_applications" USING btree ("workspace_id","status","closed_at");--> statement-breakpoint
CREATE INDEX "recruitment_candidates_workspace_name_idx" ON "recruitment_candidates" USING btree ("workspace_id","last_name","first_name");--> statement-breakpoint
CREATE INDEX "recruitment_candidates_workspace_email_idx" ON "recruitment_candidates" USING btree ("workspace_id","email");--> statement-breakpoint
CREATE UNIQUE INDEX "recruitment_interview_feedback_key" ON "recruitment_interview_feedback" USING btree ("interview_id","interviewer_id") WHERE "recruitment_interview_feedback"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "recruitment_interview_feedback_interviewer_idx" ON "recruitment_interview_feedback" USING btree ("interviewer_id","submitted_at");--> statement-breakpoint
CREATE INDEX "recruitment_interviews_application_idx" ON "recruitment_interviews" USING btree ("application_id","starts_at");--> statement-breakpoint
CREATE INDEX "recruitment_interviews_workspace_idx" ON "recruitment_interviews" USING btree ("workspace_id","status","ends_at");--> statement-breakpoint
CREATE INDEX "recruitment_offers_application_idx" ON "recruitment_offers" USING btree ("application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "recruitment_offers_live_key" ON "recruitment_offers" USING btree ("application_id") WHERE "recruitment_offers"."deleted_at" is null and "recruitment_offers"."status" in ('draft', 'made', 'accepted');--> statement-breakpoint
CREATE INDEX "recruitment_opening_stages_opening_idx" ON "recruitment_opening_stages" USING btree ("opening_id","position");--> statement-breakpoint
CREATE INDEX "recruitment_openings_workspace_idx" ON "recruitment_openings" USING btree ("workspace_id","status","title");--> statement-breakpoint
CREATE UNIQUE INDEX "recruitment_settings_workspace_key" ON "recruitment_settings" USING btree ("workspace_id");