CREATE TABLE "task_label_summary" (
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"label_id" uuid NOT NULL,
	"task_count" integer NOT NULL,
	CONSTRAINT "task_label_summary_workspace_id_team_id_label_id_pk" PRIMARY KEY("workspace_id","team_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "task_project_time_summary" (
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"logged_minutes" bigint NOT NULL,
	CONSTRAINT "task_project_time_summary_workspace_id_team_id_project_id_pk" PRIMARY KEY("workspace_id","team_id","project_id")
);
--> statement-breakpoint
CREATE TABLE "task_summary_buckets" (
	"workspace_id" uuid NOT NULL,
	"team_id" uuid NOT NULL,
	"state_id" uuid NOT NULL,
	"project_key" uuid NOT NULL,
	"milestone_key" uuid NOT NULL,
	"task_count" integer NOT NULL,
	"estimate_minutes" bigint NOT NULL,
	CONSTRAINT "task_summary_buckets_workspace_id_team_id_state_id_project_key_milestone_key_pk" PRIMARY KEY("workspace_id","team_id","state_id","project_key","milestone_key")
);
--> statement-breakpoint
ALTER TABLE "task_label_summary" ADD CONSTRAINT "task_label_summary_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_label_summary" ADD CONSTRAINT "task_label_summary_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_label_summary" ADD CONSTRAINT "task_label_summary_label_id_labels_id_fk" FOREIGN KEY ("label_id") REFERENCES "public"."labels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_project_time_summary" ADD CONSTRAINT "task_project_time_summary_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_project_time_summary" ADD CONSTRAINT "task_project_time_summary_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_project_time_summary" ADD CONSTRAINT "task_project_time_summary_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_summary_buckets" ADD CONSTRAINT "task_summary_buckets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_summary_buckets" ADD CONSTRAINT "task_summary_buckets_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_summary_buckets" ADD CONSTRAINT "task_summary_buckets_state_id_workflow_states_id_fk" FOREIGN KEY ("state_id") REFERENCES "public"."workflow_states"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_workspace_state_updated_idx" ON "tasks" USING btree ("workspace_id","state_id","updated_at") WHERE "tasks"."deleted_at" is null;--> statement-breakpoint
-- Keep writes off tasks, task_labels and time_entries (reads still run) while backfilling
-- summary tables and installing the triggers, so no mutation can fall between the two.
LOCK TABLE "tasks", "task_labels", "time_entries" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
INSERT INTO "task_summary_buckets" (
	"workspace_id", "team_id", "state_id", "project_key", "milestone_key",
	"task_count", "estimate_minutes"
)
SELECT
	t."workspace_id",
	t."team_id",
	t."state_id",
	coalesce(t."project_id", '00000000-0000-0000-0000-000000000000'::uuid),
	coalesce(t."milestone_id", '00000000-0000-0000-0000-000000000000'::uuid),
	count(*)::int,
	coalesce(sum(t."estimate_minutes"), 0)::bigint
FROM "tasks" t
WHERE t."deleted_at" IS NULL
GROUP BY 1, 2, 3, 4, 5;--> statement-breakpoint
INSERT INTO "task_label_summary" ("workspace_id", "team_id", "label_id", "task_count")
SELECT tl."workspace_id", t."team_id", tl."label_id", count(*)::int
FROM "task_labels" tl
JOIN "tasks" t ON t."id" = tl."task_id" AND t."workspace_id" = tl."workspace_id" AND t."deleted_at" IS NULL
WHERE tl."deleted_at" IS NULL
GROUP BY 1, 2, 3;--> statement-breakpoint
INSERT INTO "task_project_time_summary" ("workspace_id", "team_id", "project_id", "logged_minutes")
SELECT te."workspace_id", t."team_id", t."project_id", sum(te."minutes")::bigint
FROM "time_entries" te
JOIN "tasks" t ON t."id" = te."task_id" AND t."workspace_id" = te."workspace_id" AND t."deleted_at" IS NULL
WHERE te."deleted_at" IS NULL AND te."minutes" IS NOT NULL AND t."project_id" IS NOT NULL
GROUP BY 1, 2, 3
HAVING sum(te."minutes") > 0;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_tasks_insert"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "task_summary_buckets" (
		"workspace_id", "team_id", "state_id", "project_key", "milestone_key",
		"task_count", "estimate_minutes"
	)
	SELECT
		n."workspace_id",
		n."team_id",
		n."state_id",
		coalesce(n."project_id", '00000000-0000-0000-0000-000000000000'::uuid),
		coalesce(n."milestone_id", '00000000-0000-0000-0000-000000000000'::uuid),
		count(*)::int,
		coalesce(sum(n."estimate_minutes"), 0)::bigint
	FROM new_rows n
	WHERE n."deleted_at" IS NULL
	GROUP BY 1, 2, 3, 4, 5
	ORDER BY 1, 2, 3, 4, 5
	ON CONFLICT ("workspace_id", "team_id", "state_id", "project_key", "milestone_key")
	DO UPDATE SET
		"task_count" = "task_summary_buckets"."task_count" + EXCLUDED."task_count",
		"estimate_minutes" = "task_summary_buckets"."estimate_minutes" + EXCLUDED."estimate_minutes";
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_tasks_update"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		WITH changed AS (
			SELECT
				o."workspace_id" AS old_ws, o."team_id" AS old_team, o."state_id" AS old_state,
				coalesce(o."project_id", '00000000-0000-0000-0000-000000000000'::uuid) AS old_proj,
				coalesce(o."milestone_id", '00000000-0000-0000-0000-000000000000'::uuid) AS old_ms,
				coalesce(o."estimate_minutes", 0)::bigint AS old_est,
				(o."deleted_at" IS NULL) AS old_live,
				n."workspace_id" AS new_ws, n."team_id" AS new_team, n."state_id" AS new_state,
				coalesce(n."project_id", '00000000-0000-0000-0000-000000000000'::uuid) AS new_proj,
				coalesce(n."milestone_id", '00000000-0000-0000-0000-000000000000'::uuid) AS new_ms,
				coalesce(n."estimate_minutes", 0)::bigint AS new_est,
				(n."deleted_at" IS NULL) AS new_live
			FROM old_rows o
			JOIN new_rows n ON n."id" = o."id"
			WHERE (o."deleted_at" IS NULL) IS DISTINCT FROM (n."deleted_at" IS NULL)
				OR o."workspace_id" IS DISTINCT FROM n."workspace_id"
				OR o."team_id" IS DISTINCT FROM n."team_id"
				OR o."state_id" IS DISTINCT FROM n."state_id"
				OR o."project_id" IS DISTINCT FROM n."project_id"
				OR o."milestone_id" IS DISTINCT FROM n."milestone_id"
				OR o."estimate_minutes" IS DISTINCT FROM n."estimate_minutes"
		),
		deltas AS (
			SELECT workspace_id, team_id, state_id, project_key, milestone_key,
				sum(dc)::int AS dc, sum(de)::bigint AS de
			FROM (
				SELECT old_ws AS workspace_id, old_team AS team_id, old_state AS state_id,
					old_proj AS project_key, old_ms AS milestone_key,
					-1 AS dc, -old_est AS de
				FROM changed WHERE old_live
				UNION ALL
				SELECT new_ws, new_team, new_state, new_proj, new_ms,
					1 AS dc, new_est AS de
				FROM changed WHERE new_live
			) raw
			GROUP BY 1, 2, 3, 4, 5
			HAVING sum(dc) <> 0 OR sum(de) <> 0
		)
		SELECT * FROM deltas ORDER BY 1, 2, 3, 4, 5
	LOOP
		IF rec.dc > 0 THEN
			INSERT INTO "task_summary_buckets" (
				"workspace_id", "team_id", "state_id", "project_key", "milestone_key",
				"task_count", "estimate_minutes"
			)
			VALUES (rec.workspace_id, rec.team_id, rec.state_id, rec.project_key, rec.milestone_key, rec.dc, rec.de)
			ON CONFLICT ("workspace_id", "team_id", "state_id", "project_key", "milestone_key")
			DO UPDATE SET
				"task_count" = "task_summary_buckets"."task_count" + EXCLUDED."task_count",
				"estimate_minutes" = "task_summary_buckets"."estimate_minutes" + EXCLUDED."estimate_minutes";
		ELSE
			UPDATE "task_summary_buckets"
			SET "task_count" = "task_count" + rec.dc,
				"estimate_minutes" = "estimate_minutes" + rec.de
			WHERE "workspace_id" = rec.workspace_id
				AND "team_id" = rec.team_id
				AND "state_id" = rec.state_id
				AND "project_key" = rec.project_key
				AND "milestone_key" = rec.milestone_key;
			IF rec.dc < 0 THEN
				DELETE FROM "task_summary_buckets"
				WHERE "workspace_id" = rec.workspace_id
					AND "team_id" = rec.team_id
					AND "state_id" = rec.state_id
					AND "project_key" = rec.project_key
					AND "milestone_key" = rec.milestone_key
					AND "task_count" <= 0;
			END IF;
		END IF;
	END LOOP;

	FOR rec IN
		WITH moved AS (
			SELECT o."id",
				o."workspace_id" AS old_ws, o."team_id" AS old_team, (o."deleted_at" IS NULL) AS old_live,
				n."workspace_id" AS new_ws, n."team_id" AS new_team, (n."deleted_at" IS NULL) AS new_live
			FROM old_rows o
			JOIN new_rows n ON n."id" = o."id"
			WHERE (o."deleted_at" IS NULL) IS DISTINCT FROM (n."deleted_at" IS NULL)
				OR o."team_id" IS DISTINCT FROM n."team_id"
				OR o."workspace_id" IS DISTINCT FROM n."workspace_id"
		),
		deltas AS (
			SELECT workspace_id, team_id, label_id, sum(dc)::int AS dc
			FROM (
				SELECT m.old_ws AS workspace_id, m.old_team AS team_id, tl."label_id", -1 AS dc
				FROM moved m
				JOIN "task_labels" tl ON tl."task_id" = m."id" AND tl."workspace_id" = m.old_ws AND tl."deleted_at" IS NULL
				WHERE m.old_live
				UNION ALL
				SELECT m.new_ws AS workspace_id, m.new_team AS team_id, tl."label_id", 1 AS dc
				FROM moved m
				JOIN "task_labels" tl ON tl."task_id" = m."id" AND tl."workspace_id" = m.new_ws AND tl."deleted_at" IS NULL
				WHERE m.new_live
			) raw
			GROUP BY 1, 2, 3
			HAVING sum(dc) <> 0
		)
		SELECT * FROM deltas ORDER BY 1, 2, 3
	LOOP
		IF rec.dc > 0 THEN
			INSERT INTO "task_label_summary" ("workspace_id", "team_id", "label_id", "task_count")
			VALUES (rec.workspace_id, rec.team_id, rec.label_id, rec.dc)
			ON CONFLICT ("workspace_id", "team_id", "label_id")
			DO UPDATE SET "task_count" = "task_label_summary"."task_count" + EXCLUDED."task_count";
		ELSE
			UPDATE "task_label_summary"
			SET "task_count" = "task_count" + rec.dc
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id;
			DELETE FROM "task_label_summary"
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id
				AND "task_count" <= 0;
		END IF;
	END LOOP;

	FOR rec IN
		WITH moved AS (
			SELECT o."id",
				o."workspace_id" AS old_ws, o."team_id" AS old_team, o."project_id" AS old_proj, (o."deleted_at" IS NULL) AS old_live,
				n."workspace_id" AS new_ws, n."team_id" AS new_team, n."project_id" AS new_proj, (n."deleted_at" IS NULL) AS new_live
			FROM old_rows o
			JOIN new_rows n ON n."id" = o."id"
			WHERE (o."deleted_at" IS NULL) IS DISTINCT FROM (n."deleted_at" IS NULL)
				OR o."team_id" IS DISTINCT FROM n."team_id"
				OR o."project_id" IS DISTINCT FROM n."project_id"
				OR o."workspace_id" IS DISTINCT FROM n."workspace_id"
		),
		deltas AS (
			SELECT workspace_id, team_id, project_id, sum(dm)::bigint AS dm
			FROM (
				SELECT m.old_ws AS workspace_id, m.old_team AS team_id, m.old_proj AS project_id, -te."minutes"::bigint AS dm
				FROM moved m
				JOIN "time_entries" te ON te."task_id" = m."id" AND te."workspace_id" = m.old_ws AND te."deleted_at" IS NULL AND te."minutes" IS NOT NULL
				WHERE m.old_live AND m.old_proj IS NOT NULL
				UNION ALL
				SELECT m.new_ws AS workspace_id, m.new_team AS team_id, m.new_proj AS project_id, te."minutes"::bigint AS dm
				FROM moved m
				JOIN "time_entries" te ON te."task_id" = m."id" AND te."workspace_id" = m.new_ws AND te."deleted_at" IS NULL AND te."minutes" IS NOT NULL
				WHERE m.new_live AND m.new_proj IS NOT NULL
			) raw
			GROUP BY 1, 2, 3
			HAVING sum(dm) <> 0
		)
		SELECT * FROM deltas ORDER BY 1, 2, 3
	LOOP
		IF rec.dm > 0 THEN
			INSERT INTO "task_project_time_summary" ("workspace_id", "team_id", "project_id", "logged_minutes")
			VALUES (rec.workspace_id, rec.team_id, rec.project_id, rec.dm)
			ON CONFLICT ("workspace_id", "team_id", "project_id")
			DO UPDATE SET "logged_minutes" = "task_project_time_summary"."logged_minutes" + EXCLUDED."logged_minutes";
		ELSE
			UPDATE "task_project_time_summary"
			SET "logged_minutes" = "logged_minutes" + rec.dm
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id;
			DELETE FROM "task_project_time_summary"
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id
				AND "logged_minutes" <= 0;
		END IF;
	END LOOP;

	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_tasks_before_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF OLD."deleted_at" IS NULL THEN
		UPDATE "task_label_summary" s
		SET "task_count" = s."task_count" - d.c
		FROM (
			SELECT "label_id", count(*)::int AS c
			FROM "task_labels"
			WHERE "task_id" = OLD."id" AND "workspace_id" = OLD."workspace_id" AND "deleted_at" IS NULL
			GROUP BY "label_id"
		) d
		WHERE s."workspace_id" = OLD."workspace_id" AND s."team_id" = OLD."team_id" AND s."label_id" = d."label_id";
		DELETE FROM "task_label_summary"
		WHERE "workspace_id" = OLD."workspace_id" AND "team_id" = OLD."team_id" AND "task_count" <= 0;

		IF OLD."project_id" IS NOT NULL THEN
			UPDATE "task_project_time_summary" s
			SET "logged_minutes" = s."logged_minutes" - d.m
			FROM (
				SELECT coalesce(sum("minutes"), 0)::bigint AS m
				FROM "time_entries"
				WHERE "task_id" = OLD."id" AND "workspace_id" = OLD."workspace_id" AND "deleted_at" IS NULL AND "minutes" IS NOT NULL
			) d
			WHERE d.m > 0
				AND s."workspace_id" = OLD."workspace_id" AND s."team_id" = OLD."team_id" AND s."project_id" = OLD."project_id";
			DELETE FROM "task_project_time_summary"
			WHERE "workspace_id" = OLD."workspace_id" AND "team_id" = OLD."team_id" AND "project_id" = OLD."project_id"
				AND "logged_minutes" <= 0;
		END IF;
	END IF;
	RETURN OLD;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_tasks_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		SELECT
			o."workspace_id",
			o."team_id",
			o."state_id",
			coalesce(o."project_id", '00000000-0000-0000-0000-000000000000'::uuid) AS project_key,
			coalesce(o."milestone_id", '00000000-0000-0000-0000-000000000000'::uuid) AS milestone_key,
			count(*)::int AS dc,
			coalesce(sum(o."estimate_minutes"), 0)::bigint AS de
		FROM old_rows o
		WHERE o."deleted_at" IS NULL
		GROUP BY 1, 2, 3, 4, 5
		ORDER BY 1, 2, 3, 4, 5
	LOOP
		UPDATE "task_summary_buckets"
		SET "task_count" = "task_count" - rec.dc,
			"estimate_minutes" = "estimate_minutes" - rec.de
		WHERE "workspace_id" = rec.workspace_id
			AND "team_id" = rec.team_id
			AND "state_id" = rec.state_id
			AND "project_key" = rec.project_key
			AND "milestone_key" = rec.milestone_key;
		DELETE FROM "task_summary_buckets"
		WHERE "workspace_id" = rec.workspace_id
			AND "team_id" = rec.team_id
			AND "state_id" = rec.state_id
			AND "project_key" = rec.project_key
			AND "milestone_key" = rec.milestone_key
			AND "task_count" <= 0;
	END LOOP;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_task_labels_insert"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "task_label_summary" ("workspace_id", "team_id", "label_id", "task_count")
	SELECT n."workspace_id", t."team_id", n."label_id", count(*)::int
	FROM new_rows n
	JOIN "tasks" t ON t."id" = n."task_id" AND t."workspace_id" = n."workspace_id" AND t."deleted_at" IS NULL
	WHERE n."deleted_at" IS NULL
	GROUP BY 1, 2, 3
	ORDER BY 1, 2, 3
	ON CONFLICT ("workspace_id", "team_id", "label_id")
	DO UPDATE SET "task_count" = "task_label_summary"."task_count" + EXCLUDED."task_count";
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_task_labels_update"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		SELECT workspace_id, team_id, label_id, sum(dc)::int AS dc
		FROM (
			SELECT o."workspace_id", t."team_id", o."label_id", -1 AS dc
			FROM old_rows o
			JOIN "tasks" t ON t."id" = o."task_id" AND t."workspace_id" = o."workspace_id" AND t."deleted_at" IS NULL
			WHERE o."deleted_at" IS NULL
			UNION ALL
			SELECT n."workspace_id", t."team_id", n."label_id", 1 AS dc
			FROM new_rows n
			JOIN "tasks" t ON t."id" = n."task_id" AND t."workspace_id" = n."workspace_id" AND t."deleted_at" IS NULL
			WHERE n."deleted_at" IS NULL
		) raw
		GROUP BY 1, 2, 3
		HAVING sum(dc) <> 0
		ORDER BY 1, 2, 3
	LOOP
		IF rec.dc > 0 THEN
			INSERT INTO "task_label_summary" ("workspace_id", "team_id", "label_id", "task_count")
			VALUES (rec.workspace_id, rec.team_id, rec.label_id, rec.dc)
			ON CONFLICT ("workspace_id", "team_id", "label_id")
			DO UPDATE SET "task_count" = "task_label_summary"."task_count" + EXCLUDED."task_count";
		ELSE
			UPDATE "task_label_summary"
			SET "task_count" = "task_count" + rec.dc
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id;
			DELETE FROM "task_label_summary"
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id
				AND "task_count" <= 0;
		END IF;
	END LOOP;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_task_labels_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		SELECT o."workspace_id", t."team_id", o."label_id", count(*)::int AS dc
		FROM old_rows o
		JOIN "tasks" t ON t."id" = o."task_id" AND t."workspace_id" = o."workspace_id" AND t."deleted_at" IS NULL
		WHERE o."deleted_at" IS NULL
		GROUP BY 1, 2, 3
		ORDER BY 1, 2, 3
	LOOP
		UPDATE "task_label_summary"
		SET "task_count" = "task_count" - rec.dc
		WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id;
		DELETE FROM "task_label_summary"
		WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "label_id" = rec.label_id
			AND "task_count" <= 0;
	END LOOP;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_time_entries_insert"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "task_project_time_summary" ("workspace_id", "team_id", "project_id", "logged_minutes")
	SELECT n."workspace_id", t."team_id", t."project_id", sum(n."minutes")::bigint
	FROM new_rows n
	JOIN "tasks" t ON t."id" = n."task_id" AND t."workspace_id" = n."workspace_id" AND t."deleted_at" IS NULL
	WHERE n."deleted_at" IS NULL AND n."minutes" IS NOT NULL AND t."project_id" IS NOT NULL
	GROUP BY 1, 2, 3
	HAVING sum(n."minutes") > 0
	ORDER BY 1, 2, 3
	ON CONFLICT ("workspace_id", "team_id", "project_id")
	DO UPDATE SET "logged_minutes" = "task_project_time_summary"."logged_minutes" + EXCLUDED."logged_minutes";
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_time_entries_update"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		SELECT workspace_id, team_id, project_id, sum(dm)::bigint AS dm
		FROM (
			SELECT o."workspace_id", t."team_id", t."project_id", -o."minutes"::bigint AS dm
			FROM old_rows o
			JOIN "tasks" t ON t."id" = o."task_id" AND t."workspace_id" = o."workspace_id" AND t."deleted_at" IS NULL
			WHERE o."deleted_at" IS NULL AND o."minutes" IS NOT NULL AND t."project_id" IS NOT NULL
			UNION ALL
			SELECT n."workspace_id", t."team_id", t."project_id", n."minutes"::bigint AS dm
			FROM new_rows n
			JOIN "tasks" t ON t."id" = n."task_id" AND t."workspace_id" = n."workspace_id" AND t."deleted_at" IS NULL
			WHERE n."deleted_at" IS NULL AND n."minutes" IS NOT NULL AND t."project_id" IS NOT NULL
		) raw
		GROUP BY 1, 2, 3
		HAVING sum(dm) <> 0
		ORDER BY 1, 2, 3
	LOOP
		IF rec.dm > 0 THEN
			INSERT INTO "task_project_time_summary" ("workspace_id", "team_id", "project_id", "logged_minutes")
			VALUES (rec.workspace_id, rec.team_id, rec.project_id, rec.dm)
			ON CONFLICT ("workspace_id", "team_id", "project_id")
			DO UPDATE SET "logged_minutes" = "task_project_time_summary"."logged_minutes" + EXCLUDED."logged_minutes";
		ELSE
			UPDATE "task_project_time_summary"
			SET "logged_minutes" = "logged_minutes" + rec.dm
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id;
			DELETE FROM "task_project_time_summary"
			WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id
				AND "logged_minutes" <= 0;
		END IF;
	END LOOP;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE FUNCTION "task_summary_on_time_entries_delete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	rec record;
BEGIN
	FOR rec IN
		SELECT o."workspace_id", t."team_id", t."project_id", sum(o."minutes")::bigint AS dm
		FROM old_rows o
		JOIN "tasks" t ON t."id" = o."task_id" AND t."workspace_id" = o."workspace_id" AND t."deleted_at" IS NULL
		WHERE o."deleted_at" IS NULL AND o."minutes" IS NOT NULL AND t."project_id" IS NOT NULL
		GROUP BY 1, 2, 3
		HAVING sum(o."minutes") > 0
		ORDER BY 1, 2, 3
	LOOP
		UPDATE "task_project_time_summary"
		SET "logged_minutes" = "logged_minutes" - rec.dm
		WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id;
		DELETE FROM "task_project_time_summary"
		WHERE "workspace_id" = rec.workspace_id AND "team_id" = rec.team_id AND "project_id" = rec.project_id
			AND "logged_minutes" <= 0;
	END LOOP;
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "tasks_summary_insert" AFTER INSERT ON "tasks"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_tasks_insert"();--> statement-breakpoint
CREATE TRIGGER "tasks_summary_update" AFTER UPDATE ON "tasks"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_tasks_update"();--> statement-breakpoint
CREATE TRIGGER "tasks_summary_before_delete" BEFORE DELETE ON "tasks"
FOR EACH ROW EXECUTE FUNCTION "task_summary_on_tasks_before_delete"();--> statement-breakpoint
CREATE TRIGGER "tasks_summary_delete" AFTER DELETE ON "tasks"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_tasks_delete"();--> statement-breakpoint
CREATE TRIGGER "task_labels_summary_insert" AFTER INSERT ON "task_labels"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_task_labels_insert"();--> statement-breakpoint
CREATE TRIGGER "task_labels_summary_update" AFTER UPDATE ON "task_labels"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_task_labels_update"();--> statement-breakpoint
CREATE TRIGGER "task_labels_summary_delete" AFTER DELETE ON "task_labels"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_task_labels_delete"();--> statement-breakpoint
CREATE TRIGGER "time_entries_summary_insert" AFTER INSERT ON "time_entries"
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_time_entries_insert"();--> statement-breakpoint
CREATE TRIGGER "time_entries_summary_update" AFTER UPDATE ON "time_entries"
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_time_entries_update"();--> statement-breakpoint
CREATE TRIGGER "time_entries_summary_delete" AFTER DELETE ON "time_entries"
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT EXECUTE FUNCTION "task_summary_on_time_entries_delete"();
