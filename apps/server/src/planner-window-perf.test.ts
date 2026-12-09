import {
  addDaysToIsoDate,
  newId,
  olderClosedTaskFilter,
  startOfDayInZone,
  todayInZone,
} from "@knotworking/core";
import { taskLabels, tasks, teams, timeEntries, workflowStates, type Executor } from "@knotworking/db";
import { and, count, eq, gte, inArray, isNotNull, isNull, not, or, sql, sum } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { taskFilterSql } from "./services/task-query";
import {
  cutoffDate,
  recentTaskIds,
  taskWindowSummary,
  uuidArrayParam,
  withinTaskWindowForStates,
  workspaceWindowStates,
} from "./services/task-window";
import { listTasks } from "./services/tasks";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/** Reference full-table implementation of the previous `withinTaskWindow` predicate. */
async function legacyWindowedTaskIds(db: Executor, workspaceId: string, cutoff: string) {
  const legacyWithin = not(taskFilterSql({ version: 1, expression: olderClosedTaskFilter(cutoff) }));
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt), legacyWithin))
    .orderBy(tasks.sortOrder, sql`${tasks.createdAt} desc`);
  return rows.map((row) => row.id);
}

/** Reference full-table implementation of the previous `taskWindowSummary` aggregation. */
async function legacyTaskWindowSummary(
  db: Executor,
  workspaceId: string,
  cutoff: string,
  includeTime: boolean,
) {
  const legacyWithin = not(taskFilterSql({ version: 1, expression: olderClosedTaskFilter(cutoff) }));
  const visible = and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt), isNull(teams.deletedAt));
  const [buckets, labels, times] = await Promise.all([
    db
      .select({
        stateId: tasks.stateId,
        category: workflowStates.type,
        projectId: tasks.projectId,
        milestoneId: tasks.milestoneId,
        count: count(),
        estimate: sum(tasks.estimateMinutes).mapWith(Number),
        older: sql<number>`count(*) filter (where not ${legacyWithin})`.mapWith(Number),
      })
      .from(tasks)
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
      .where(visible)
      .groupBy(tasks.stateId, workflowStates.type, tasks.projectId, tasks.milestoneId),
    db
      .select({ id: taskLabels.labelId, count: count() })
      .from(taskLabels)
      .innerJoin(tasks, eq(tasks.id, taskLabels.taskId))
      .innerJoin(teams, eq(teams.id, tasks.teamId))
      .where(and(visible, eq(taskLabels.workspaceId, workspaceId), isNull(taskLabels.deletedAt)))
      .groupBy(taskLabels.labelId),
    includeTime
      ? db
          .select({ id: tasks.projectId, logged: sum(timeEntries.minutes).mapWith(Number) })
          .from(timeEntries)
          .innerJoin(tasks, eq(tasks.id, timeEntries.taskId))
          .innerJoin(teams, eq(teams.id, tasks.teamId))
          .where(
            and(
              visible,
              eq(timeEntries.workspaceId, workspaceId),
              isNull(timeEntries.deletedAt),
              isNotNull(tasks.projectId),
            ),
          )
          .groupBy(tasks.projectId)
      : [],
  ]);
  const stateCounts: Record<string, number> = {};
  const milestoneCounts: Record<string, { total: number; completed: number }> = {};
  const projectCounts: Record<
    string,
    { open: number; completed: number; canceled: number; started: number; estimate: number; logged: number }
  > = {};
  const logged = new Map(times.map((time) => [time.id, time.logged ?? 0]));
  let olderCount = 0;
  for (const bucket of buckets) {
    olderCount += bucket.older;
    stateCounts[bucket.stateId] = (stateCounts[bucket.stateId] ?? 0) + bucket.count;
    if (bucket.milestoneId && bucket.category !== "canceled") {
      const milestone = (milestoneCounts[bucket.milestoneId] ??= { total: 0, completed: 0 });
      milestone.total += bucket.count;
      if (bucket.category === "completed") milestone.completed += bucket.count;
    }
    if (!bucket.projectId) continue;
    const project = (projectCounts[bucket.projectId] ??= {
      open: 0,
      completed: 0,
      canceled: 0,
      started: 0,
      estimate: 0,
      logged: logged.get(bucket.projectId) ?? 0,
    });
    if (bucket.category === "completed") project.completed += bucket.count;
    else if (bucket.category === "canceled") project.canceled += bucket.count;
    else project.open += bucket.count;
    if (bucket.category === "started") project.started += bucket.count;
    project.estimate += bucket.estimate ?? 0;
  }
  return {
    cutoff,
    olderCount,
    stateCounts,
    projectCounts,
    milestoneCounts,
    labelCounts: Object.fromEntries(labels.map((label) => [label.id, label.count])),
  };
}

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
}

function collectPlanNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectPlanNodes(child, out);
  return out;
}

async function explainNodes(db: Executor, query: ReturnType<typeof sql>): Promise<PlanNode[]> {
  const result = await db.execute(sql`explain (format json) ${query}`);
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  const plan = (rows[0] as { "QUERY PLAN": [{ Plan: PlanNode }] })["QUERY PLAN"][0]!.Plan;
  return collectPlanNodes(plan);
}

describe("planner bootstrap window performance and exactness", () => {
  let ctx: TestCtx;
  let owner: string;
  let workspaceId: string;
  let boot: any;

  const request = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });

  const assertCountsExact = async (cutoff: string, includeTime = true) => {
    const [actual, expected] = await Promise.all([
      taskWindowSummary(ctx.handle.db, workspaceId, cutoff, includeTime),
      legacyTaskWindowSummary(ctx.handle.db, workspaceId, cutoff, includeTime),
    ]);
    expect(actual).toEqual(expected);
    return actual;
  };

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    boot = await (await request("/bootstrap")).json();
    workspaceId = boot.workspace.id;
  }, 60_000);
  afterAll(() => ctx.handle.close());

  it("matches the legacy window predicate across null timestamps, deleted rows, canceled/done states and timezone boundaries", async () => {
    const db = ctx.handle.db;
    const teamId = boot.teams[0].id as string;
    const stateOf = (type: string) =>
      boot.workflowStates.find(
        (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === type,
      ).id as string;

    const backlogId = stateOf("backlog");
    const startedId = stateOf("started");
    const doneId = stateOf("completed");
    const canceledId = stateOf("canceled");

    // Non-UTC timezone with half-hour offset and DST zones.
    const cutoffKolkata = startOfDayInZone(
      addDaysToIsoDate(todayInZone("Asia/Kolkata"), -30),
      "Asia/Kolkata",
    ).toISOString();
    const cutoffAuckland = startOfDayInZone(
      addDaysToIsoDate(todayInZone("Pacific/Auckland"), -30),
      "Pacific/Auckland",
    ).toISOString();
    const cutoffOffset = "2026-06-15T00:00:00.000+05:30";
    const boundary = new Date(cutoffKolkata);
    const iso = (ms: number, extraMicros = 0) => {
      const base = new Date(ms).toISOString(); // ...sssZ
      if (extraMicros === 0) return base;
      return `${base.slice(0, -1)}${String(extraMicros).padStart(3, "0")}Z`;
    };

    const fixtures: Array<{
      id: string;
      stateId: string;
      updatedAt: string;
      completedAt: string | null;
      canceledAt: string | null;
      deletedAt: string | null;
      title: string;
    }> = [
      // Open tasks updated long before cutoff: MUST stay in window.
      {
        id: newId(),
        stateId: backlogId,
        updatedAt: iso(boundary.getTime() - 200 * 86_400_000),
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-open-backlog-old",
      },
      {
        id: newId(),
        stateId: startedId,
        updatedAt: iso(boundary.getTime() - 100 * 86_400_000),
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-open-started-old",
      },
      // Completed with NULL completedAt: boundary -1µs (excluded), exact boundary (included), +1µs (included).
      {
        id: newId(),
        stateId: doneId,
        updatedAt: iso(boundary.getTime() - 1, 999), // 1 microsecond before boundary
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-done-null-completed-minus-1us",
      },
      {
        id: newId(),
        stateId: doneId,
        updatedAt: iso(boundary.getTime()),
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-done-null-completed-exact",
      },
      {
        id: newId(),
        stateId: doneId,
        updatedAt: iso(boundary.getTime(), 500), // 500 microseconds after boundary
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-done-null-completed-plus-500us",
      },
      // Completed long ago, re-edited after cutoff: MUST be included.
      {
        id: newId(),
        stateId: doneId,
        updatedAt: iso(boundary.getTime() + 60_000),
        completedAt: iso(boundary.getTime() - 180 * 86_400_000),
        canceledAt: null,
        deletedAt: null,
        title: "eq-done-re-edited",
      },
      // Canceled with NULL canceledAt around boundary.
      {
        id: newId(),
        stateId: canceledId,
        updatedAt: iso(boundary.getTime() - 1, 999),
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-canceled-minus-1us",
      },
      {
        id: newId(),
        stateId: canceledId,
        updatedAt: iso(boundary.getTime()),
        completedAt: null,
        canceledAt: null,
        deletedAt: null,
        title: "eq-canceled-exact",
      },
      // Soft-deleted open and recent closed tasks: MUST be excluded.
      {
        id: newId(),
        stateId: backlogId,
        updatedAt: iso(boundary.getTime() + 60_000),
        completedAt: null,
        canceledAt: null,
        deletedAt: iso(boundary.getTime() + 60_000),
        title: "eq-deleted-open",
      },
      {
        id: newId(),
        stateId: doneId,
        updatedAt: iso(boundary.getTime() + 60_000),
        completedAt: iso(boundary.getTime() + 60_000),
        canceledAt: null,
        deletedAt: iso(boundary.getTime() + 60_000),
        title: "eq-deleted-done",
      },
    ];

    for (const f of fixtures) {
      await db.execute(sql`
        insert into tasks (id, workspace_id, team_id, state_id, title, sort_order, updated_at, completed_at, canceled_at, deleted_at)
        values (${f.id}, ${workspaceId}, ${teamId}, ${f.stateId}, ${f.title}, ${`z-${f.title}`},
                ${f.updatedAt}::timestamptz, ${f.completedAt}::timestamptz, ${f.canceledAt}::timestamptz, ${f.deletedAt}::timestamptz)
      `);
    }

    for (const cutoff of [cutoffKolkata, cutoffAuckland, cutoffOffset]) {
      const expected = await legacyWindowedTaskIds(db, workspaceId, cutoff);
      const actualList = (await listTasks(db, workspaceId, { windowCutoff: cutoff }, true)).map((t) => t.id);
      const actualIds = await recentTaskIds(db, workspaceId, cutoff);
      expect(actualList).toEqual(expected);
      expect(new Set(actualIds)).toEqual(new Set(expected));
      await assertCountsExact(cutoff, true);
      await assertCountsExact(cutoff, false);
    }

    // Check specific microsecond boundary assertions on cutoffKolkata:
    const kolkataIds = new Set(await recentTaskIds(db, workspaceId, cutoffKolkata));
    expect(kolkataIds.has(fixtures[0]!.id)).toBe(true); // open old
    expect(kolkataIds.has(fixtures[2]!.id)).toBe(false); // done -1µs
    expect(kolkataIds.has(fixtures[3]!.id)).toBe(true); // done exact
    expect(kolkataIds.has(fixtures[4]!.id)).toBe(true); // done +500µs
    expect(kolkataIds.has(fixtures[5]!.id)).toBe(true); // done re-edited
    expect(kolkataIds.has(fixtures[6]!.id)).toBe(false); // canceled -1µs
    expect(kolkataIds.has(fixtures[7]!.id)).toBe(true); // canceled exact
    expect(kolkataIds.has(fixtures[8]!.id)).toBe(false); // deleted open
    expect(kolkataIds.has(fixtures[9]!.id)).toBe(false); // deleted done

    // Clean up fixtures so subsequent tests have a predictable baseline.
    for (const f of fixtures) {
      await db.execute(sql`delete from tasks where id = ${f.id}`);
    }
    await assertCountsExact(cutoffKolkata, true);
  });

  it("keeps closedWindow counts exact across creates, state/project/milestone/label/time/team mutations, bulk edits, deletions and rollovers", async () => {
    const db = ctx.handle.db;
    const teamA = boot.teams[0].id as string;
    const teamB = (await (await request("/teams", "POST", { key: "PERF", name: "Perf team" })).json())
      .id as string;
    const freshBoot = await (await request("/bootstrap")).json();
    const stateFor = (teamId: string, type: string) =>
      freshBoot.workflowStates.find(
        (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === type,
      ).id as string;

    const todoA = stateFor(teamA, "unstarted");
    const startedA = stateFor(teamA, "started");
    const doneA = stateFor(teamA, "completed");
    const canceledA = stateFor(teamA, "canceled");
    const doneB = stateFor(teamB, "completed");

    const proj1 = (await (await request("/projects", "POST", { name: "Perf P1" })).json()).id as string;
    const proj2 = (await (await request("/projects", "POST", { name: "Perf P2" })).json()).id as string;
    const ms1 = (await (await request(`/projects/${proj1}/milestones`, "POST", { name: "M1" })).json())
      .id as string;
    const ms2 = (await (await request(`/projects/${proj2}/milestones`, "POST", { name: "M2" })).json())
      .id as string;
    const label1 = (await (await request("/labels", "POST", { name: "Perf L1", color: "blue" })).json())
      .id as string;
    const label2 = (await (await request("/labels", "POST", { name: "Perf L2", color: "green" })).json())
      .id as string;

    const cutoffNow = new Date(Date.now() - 30 * 86_400_000).toISOString();

    // 1. Creates (open, completed, canceled, with project, milestone, estimate, labels)
    const t1 = (
      await (
        await request("/tasks", "POST", {
          teamId: teamA,
          stateId: todoA,
          projectId: proj1,
          milestoneId: ms1,
          title: "Count T1",
          estimateMinutes: 60,
          labelIds: [label1, label2],
        })
      ).json()
    ).id as string;
    const t2 = (
      await (
        await request("/tasks", "POST", {
          teamId: teamA,
          stateId: doneA,
          projectId: proj1,
          milestoneId: ms1,
          title: "Count T2",
          estimateMinutes: 45,
          labelIds: [label1],
        })
      ).json()
    ).id as string;
    const t3 = (
      await (
        await request("/tasks", "POST", {
          teamId: teamA,
          stateId: canceledA,
          projectId: proj1,
          milestoneId: ms1,
          title: "Count T3 canceled",
          estimateMinutes: 30,
        })
      ).json()
    ).id as string;
    await assertCountsExact(cutoffNow);

    // 2. Time entries: finished entry, edit, running timer (must NOT count), stop timer (MUST count)
    const te1 = (
      await (
        await request(`/tasks/${t1}/time-entries`, "POST", { minutes: 40, entryDate: "2026-06-01" })
      ).json()
    ).id as string;
    await assertCountsExact(cutoffNow);
    expect((await request(`/time-entries/${te1}`, "PATCH", { minutes: 55 })).status).toBe(200);
    await assertCountsExact(cutoffNow);
    expect((await request(`/tasks/${t1}/timer`, "POST", { entryDate: "2026-06-01" })).status).toBe(201);
    const withTimer = await assertCountsExact(cutoffNow);
    expect(withTimer.projectCounts[proj1]?.logged).toBe(55);
    expect((await request("/timer/stop", "POST")).status).toBe(200);
    const afterStop = await assertCountsExact(cutoffNow);
    expect(afterStop.projectCounts[proj1]?.logged).toBeGreaterThan(55);

    // 3. State changes, estimate changes, label edits, project & milestone move (logged time moves too!)
    expect(
      (
        await request(`/tasks/${t1}`, "PATCH", {
          stateId: startedA,
          estimateMinutes: 120,
          labelIds: [label2],
        })
      ).status,
    ).toBe(200);
    await assertCountsExact(cutoffNow);

    expect((await request(`/tasks/${t1}`, "PATCH", { projectId: proj2, milestoneId: ms2 })).status).toBe(200);
    const movedProj = await assertCountsExact(cutoffNow);
    expect(movedProj.projectCounts[proj1]?.logged).toBe(0);
    expect(movedProj.projectCounts[proj2]?.logged).toBeGreaterThan(55);

    // 4. Move task across teams (buckets, labels, AND project logged time follow!)
    expect((await request(`/tasks/${t1}`, "PATCH", { teamId: teamB, stateId: doneB })).status).toBe(200);
    await assertCountsExact(cutoffNow);

    // 5. Archive & restore team B: counts exclude team B while archived and restore identically
    expect((await request(`/teams/${teamB}`, "PATCH", { archived: true })).status).toBe(200);
    const whileArchived = await assertCountsExact(cutoffNow);
    expect(whileArchived.projectCounts[proj2]).toBeUndefined();
    expect((await request(`/teams/${teamB}`, "PATCH", { archived: false })).status).toBe(200);
    await assertCountsExact(cutoffNow);

    // 6. Workflow state recategorisation (started -> completed and back) and state delete with moveTasksTo
    const customState = (
      await (await request(`/teams/${teamA}/states`, "POST", { name: "QA", type: "started" })).json()
    ).id as string;
    expect((await request(`/tasks/${t2}`, "PATCH", { stateId: customState })).status).toBe(200);
    await assertCountsExact(cutoffNow);
    expect((await request(`/states/${customState}`, "PATCH", { type: "completed" })).status).toBe(200);
    await assertCountsExact(cutoffNow);
    expect((await request(`/states/${customState}?moveTasksTo=${doneA}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);

    // 7. Bulk update & bulk delete
    const bulkA = (
      await (
        await request("/tasks", "POST", {
          teamId: teamA,
          stateId: todoA,
          projectId: proj1,
          title: "Bulk A",
          estimateMinutes: 20,
          labelIds: [label1],
        })
      ).json()
    ).id as string;
    const bulkB = (
      await (
        await request("/tasks", "POST", {
          teamId: teamA,
          stateId: todoA,
          projectId: proj1,
          title: "Bulk B",
          estimateMinutes: 30,
          labelIds: [label2],
        })
      ).json()
    ).id as string;
    expect(
      (
        await request("/tasks/bulk", "POST", {
          action: "update",
          ids: [bulkA, bulkB],
          patch: { stateId: doneA, projectId: proj2, labelIds: [label1] },
        })
      ).status,
    ).toBe(200);
    await assertCountsExact(cutoffNow);
    expect((await request("/tasks/bulk", "POST", { action: "delete", ids: [bulkA] })).status).toBe(200);
    await assertCountsExact(cutoffNow);

    // 8. Window rollover: backdate t2 and verify olderCount across multiple cutoffs & window settings
    await db.execute(sql`update tasks set updated_at = now() - interval '45 days' where id = ${t2}`);
    await assertCountsExact(cutoffNow);
    await assertCountsExact(new Date(Date.now() - 60 * 86_400_000).toISOString());
    await assertCountsExact(new Date(Date.now() - 10 * 86_400_000).toISOString());
    expect((await request("/settings", "PATCH", { closedTaskWindowDays: 60 })).status).toBe(200);
    const boot60 = await (await request("/bootstrap?taskWindow=recent")).json();
    expect(boot60.closedWindow).toEqual(
      await legacyTaskWindowSummary(db, workspaceId, boot60.closedWindow.cutoff, true),
    );
    expect((await request("/settings", "PATCH", { closedTaskWindowDays: 30 })).status).toBe(200);

    // 9. Milestone delete, label delete, project delete, task soft delete, time entry delete, hard SQL delete
    expect((await request(`/projects/${proj1}/milestones/${ms1}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
    expect((await request(`/labels/${label1}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
    expect((await request(`/time-entries/${te1}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
    expect((await request(`/projects/${proj1}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
    expect((await request(`/tasks/${t3}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);

    // Hard-deleting a live task with labels & time entries must not double-subtract.
    await db.execute(sql`delete from tasks where id = ${t1}`);
    await assertCountsExact(cutoffNow);
    expect((await request(`/projects/${proj2}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
    expect((await request(`/tasks/${bulkB}`, "DELETE")).status).toBe(204);
    await assertCountsExact(cutoffNow);
  });

  it("uses indexes (no full table scans on tasks, task_labels or time_entries) with thousands of historical closed tasks", async () => {
    const db = ctx.handle.db;
    const teamId = boot.teams[0].id as string;
    const doneId = boot.workflowStates.find(
      (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === "completed",
    ).id as string;
    const labelId = boot.labels[0].id as string;
    const projectId = (await (await request("/projects", "POST", { name: "Explain project" })).json())
      .id as string;

    // Seed 5,000 old closed tasks, labels and time entries so planner statistics reflect a mature workspace.
    await db.execute(sql`
      insert into tasks (id, workspace_id, team_id, state_id, project_id, title, sort_order, updated_at)
      select gen_random_uuid(), ${workspaceId}, ${teamId}, ${doneId}, ${projectId},
             'Explain old ' || g, 'z' || lpad(g::text, 6, '0'),
             now() - ((40 + g % 400) || ' days')::interval
      from generate_series(1, 5000) g
    `);
    await db.execute(sql`
      insert into task_labels (id, workspace_id, task_id, label_id)
      select gen_random_uuid(), ${workspaceId}, t.id, ${labelId}
      from tasks t
      where t.workspace_id = ${workspaceId} and t.title like 'Explain old %'
    `);
    await db.execute(sql`
      insert into time_entries (id, workspace_id, task_id, minutes, entry_date)
      select gen_random_uuid(), ${workspaceId}, t.id, 15, current_date - 100
      from tasks t
      where t.workspace_id = ${workspaceId} and t.title like 'Explain old %'
    `);
    await db.execute(sql`analyze tasks`);
    await db.execute(sql`analyze task_labels`);
    await db.execute(sql`analyze time_entries`);

    const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const { openStateIds, closedStateIds } = await workspaceWindowStates(db, workspaceId);

    // 1. Windowed task list query plan
    const windowQuery = db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          isNull(tasks.deletedAt),
          withinTaskWindowForStates(cutoff, openStateIds, closedStateIds),
        ),
      )
      .getSQL();
    const windowNodes = await explainNodes(db, windowQuery);
    expect(
      windowNodes.some((n) => n["Node Type"].includes("Index") && n["Index Name"]?.startsWith("tasks_")),
      JSON.stringify(windowNodes, null, 2),
    ).toBe(true);
    expect(
      windowNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "tasks"),
      JSON.stringify(windowNodes, null, 2),
    ).toBe(false);

    // 2. recentClosed count query plan (inside taskWindowSummary)
    const countQuery = db
      .select({ count: count() })
      .from(tasks)
      .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          isNull(tasks.deletedAt),
          inArray(tasks.stateId, closedStateIds),
          gte(tasks.updatedAt, cutoffDate(cutoff)),
        ),
      )
      .getSQL();
    const countNodes = await explainNodes(db, countQuery);
    expect(
      countNodes.some((n) => n["Node Type"].includes("Index") && n["Index Name"]?.startsWith("tasks_")),
      JSON.stringify(countNodes, null, 2),
    ).toBe(true);
    expect(
      countNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "tasks"),
      JSON.stringify(countNodes, null, 2),
    ).toBe(false);

    // 3. Dependent task_labels and time_entries queries keyed on recent task IDs
    const recentIds = await recentTaskIds(db, workspaceId, cutoff);
    expect(recentIds.length).toBeGreaterThan(0);
    expect(recentIds.length).toBeLessThan(500);
    const idsParam = uuidArrayParam(recentIds);

    const labelsQuery = db
      .select()
      .from(taskLabels)
      .where(
        and(
          eq(taskLabels.workspaceId, workspaceId),
          isNull(taskLabels.deletedAt),
          sql`${taskLabels.taskId} = any(${idsParam})`,
        ),
      )
      .getSQL();
    const labelNodes = await explainNodes(db, labelsQuery);
    expect(labelNodes.some((n) => n["Index Name"] === "task_labels_task_label_key")).toBe(true);
    expect(
      labelNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "task_labels"),
    ).toBe(false);

    const timeQuery = db
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .innerJoin(tasks, and(eq(tasks.id, timeEntries.taskId), isNull(tasks.deletedAt)))
      .where(
        and(
          eq(timeEntries.workspaceId, workspaceId),
          isNull(timeEntries.deletedAt),
          or(sql`${timeEntries.taskId} = any(${idsParam})`, isNull(timeEntries.minutes)),
        ),
      )
      .getSQL();
    const timeNodes = await explainNodes(db, timeQuery);
    expect(
      timeNodes.some(
        (n) => n["Index Name"] === "time_entries_task_idx" || n["Index Name"] === "time_entries_running_key",
      ),
    ).toBe(true);
    expect(
      timeNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "time_entries"),
    ).toBe(false);

    // And verify the summary counts still match full-table aggregation across all 5,000+ rows.
    const summary = await assertCountsExact(cutoff, true);
    expect(summary.projectCounts[projectId]?.logged).toBe(5000 * 15);
    expect(summary.olderCount).toBeGreaterThanOrEqual(5000);
  }, 60_000);
});
