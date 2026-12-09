import { readFileSync } from "node:fs";
import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "./client";
import { migrationsFolder } from "./migrate";
import {
  TASK_SUMMARY_NULL_KEY,
  taskLabelSummary,
  taskProjectTimeSummary,
  taskSummaryBuckets,
} from "./schema";

describe("planner window performance migration", () => {
  it("backfills task summary tables from existing data, keeps them exact via triggers, and survives cascade delete", async () => {
    const handle = createDb("memory://");
    try {
      const journal = JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
        entries: { tag: string }[];
      };
      const apply = async (tag: string) => {
        await handle.db.transaction(async (tx) => {
          for (const statement of readFileSync(`${migrationsFolder}/${tag}.sql`, "utf8").split(
            "--> statement-breakpoint",
          )) {
            if (statement.trim()) await tx.execute(sql.raw(statement));
          }
        });
      };
      for (const { tag } of journal.entries) {
        if (tag === "0161_planner_window_perf") break;
        await apply(tag);
      }

      const [wsId, teamId, openState, doneState, projectId, milestoneId, labelId, tOpen, tDone, tDeleted] =
        Array.from({ length: 10 }, () => newId()) as [
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
          string,
        ];
      const run = (q: ReturnType<typeof sql>) => handle.db.execute(q);

      await run(sql`insert into workspaces (id, slug, name) values (${wsId}, 'mig', 'Mig')`);
      await run(
        sql`insert into teams (id, workspace_id, key, name) values (${teamId}, ${wsId}, 'ENG', 'Eng')`,
      );
      await run(sql`
        insert into workflow_states (id, workspace_id, team_id, name, type, sort_order) values
          (${openState}, ${wsId}, ${teamId}, 'Todo', 'unstarted', 'a0'),
          (${doneState}, ${wsId}, ${teamId}, 'Done', 'completed', 'a1')
      `);
      await run(
        sql`insert into projects (id, workspace_id, name, sort_order) values (${projectId}, ${wsId}, 'Proj', 'a0')`,
      );
      await run(
        sql`insert into project_milestones (id, workspace_id, project_id, name, sort_order) values (${milestoneId}, ${wsId}, ${projectId}, 'M1', 'a0')`,
      );
      await run(sql`insert into labels (id, workspace_id, name) values (${labelId}, ${wsId}, 'Bug')`);
      await run(sql`
        insert into tasks (id, workspace_id, team_id, state_id, project_id, milestone_id, title, estimate_minutes, sort_order, deleted_at) values
          (${tOpen}, ${wsId}, ${teamId}, ${openState}, ${projectId}, ${milestoneId}, 'Open', 60, 'a0', null),
          (${tDone}, ${wsId}, ${teamId}, ${doneState}, null, null, 'Done', 30, 'a1', null),
          (${tDeleted}, ${wsId}, ${teamId}, ${openState}, ${projectId}, ${milestoneId}, 'Deleted', 90, 'a2', now())
      `);
      await run(sql`
        insert into task_labels (id, workspace_id, task_id, label_id, deleted_at) values
          (${newId()}, ${wsId}, ${tOpen}, ${labelId}, null),
          (${newId()}, ${wsId}, ${tDone}, ${labelId}, null),
          (${newId()}, ${wsId}, ${tDeleted}, ${labelId}, null)
      `);
      await run(sql`
        insert into time_entries (id, workspace_id, task_id, minutes, entry_date, deleted_at) values
          (${newId()}, ${wsId}, ${tOpen}, 45, '2026-06-01', null),
          (${newId()}, ${wsId}, ${tOpen}, null, '2026-06-01', null),
          (${newId()}, ${wsId}, ${tOpen}, 20, '2026-06-01', now()),
          (${newId()}, ${wsId}, ${tDeleted}, 99, '2026-06-01', null)
      `);

      // Apply 0161 in one transaction (LOCK TABLE needs a transaction).
      await handle.db.transaction(async (tx) => {
        for (const statement of readFileSync(
          `${migrationsFolder}/0161_planner_window_perf.sql`,
          "utf8",
        ).split("--> statement-breakpoint")) {
          if (statement.trim()) await tx.execute(sql.raw(statement));
        }
      });

      const buckets = await handle.db
        .select()
        .from(taskSummaryBuckets)
        .where(eq(taskSummaryBuckets.workspaceId, wsId));
      expect(buckets).toEqual(
        expect.arrayContaining([
          {
            workspaceId: wsId,
            teamId,
            stateId: openState,
            projectKey: projectId,
            milestoneKey: milestoneId,
            taskCount: 1,
            estimateMinutes: 60,
          },
          {
            workspaceId: wsId,
            teamId,
            stateId: doneState,
            projectKey: TASK_SUMMARY_NULL_KEY,
            milestoneKey: TASK_SUMMARY_NULL_KEY,
            taskCount: 1,
            estimateMinutes: 30,
          },
        ]),
      );
      expect(buckets).toHaveLength(2);

      const labelRows = await handle.db
        .select()
        .from(taskLabelSummary)
        .where(eq(taskLabelSummary.workspaceId, wsId));
      expect(labelRows).toEqual([{ workspaceId: wsId, teamId, labelId, taskCount: 2 }]);

      const timeRows = await handle.db
        .select()
        .from(taskProjectTimeSummary)
        .where(eq(taskProjectTimeSummary.workspaceId, wsId));
      expect(timeRows).toEqual([{ workspaceId: wsId, teamId, projectId, loggedMinutes: 45 }]);

      // Deleting the workspace must cascade cleanly without trigger FK violations.
      await run(sql`delete from workspaces where id = ${wsId}`);
      expect(
        await handle.db.select().from(taskSummaryBuckets).where(eq(taskSummaryBuckets.workspaceId, wsId)),
      ).toEqual([]);
    } finally {
      await handle.close();
    }
  }, 120_000);
});
