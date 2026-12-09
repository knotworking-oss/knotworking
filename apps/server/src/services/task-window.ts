import { closedTaskStateTypes, type WorkflowStateType } from "@knotworking/core";
import {
  TASK_SUMMARY_NULL_KEY,
  taskLabelSummary,
  taskProjectTimeSummary,
  taskSummaryBuckets,
  tasks,
  teams,
  workflowStates,
  type Executor,
} from "@knotworking/db";
import { and, count, eq, gt, gte, inArray, isNull, notInArray, or, sql, sum, type SQL } from "drizzle-orm";

const closedTypes = new Set<WorkflowStateType>(closedTaskStateTypes);

export const isClosedStateType = (type: WorkflowStateType) => closedTypes.has(type);

/**
 * Normalises a cutoff instant to exact millisecond precision (matching `taskFilterSql`).
 * Because an exact-millisecond boundary $C$ satisfies
 * `date_trunc('milliseconds', t) >= C  <=>  t >= C` for all microsecond timestamps `t`,
 * comparing `tasks.updated_at >= cutoffDate(cutoff)` directly is mathematically identical to
 * the previous `NOT (date_trunc('milliseconds', tasks.updated_at) < cutoff)` predicate while
 * letting Postgres use `tasks_workspace_state_updated_idx`.
 */
export const cutoffDate = (cutoff: string) => new Date(cutoff);

/** Binds a list of UUIDs as one `uuid[]` parameter instead of N individual bind variables. */
export const uuidArrayParam = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** Positive, non-negated window predicate when `workflow_states` is joined. */
export const withinTaskWindow = (cutoff: string) =>
  or(notInArray(workflowStates.type, [...closedTaskStateTypes]), gte(tasks.updatedAt, cutoffDate(cutoff)))!;

/**
 * Splits a workspace's workflow states (on live teams) into open vs closed state IDs.
 * A workspace has only a handful of workflow states, so resolving the IDs up front lets the
 * `tasks` query express the window solely over `tasks` columns (`state_id`, `updated_at`),
 * which Postgres plans as a BitmapOr of index scans on `tasks_workspace_state_updated_idx`
 * instead of scanning every historical closed task.
 */
export async function workspaceWindowStates(db: Executor, workspaceId: string) {
  const rows = await db
    .select({ id: workflowStates.id, type: workflowStates.type })
    .from(workflowStates)
    .innerJoin(teams, and(eq(teams.id, workflowStates.teamId), isNull(teams.deletedAt)))
    .where(eq(workflowStates.workspaceId, workspaceId));
  const openStateIds: string[] = [];
  const closedStateIds: string[] = [];
  for (const row of rows) {
    if (isClosedStateType(row.type)) closedStateIds.push(row.id);
    else openStateIds.push(row.id);
  }
  return { openStateIds, closedStateIds };
}

/**
 * Index-friendly window predicate over `tasks` columns only:
 *   open states:   `tasks.state_id IN (openStateIds)`
 *   closed states: `tasks.state_id IN (closedStateIds) AND tasks.updated_at >= cutoff`
 *
 * Uses `inArray` (small list of state IDs) so the Postgres planner inspects `pg_stats`
 * frequencies per `state_id` and sees that open states are a small fraction of a workspace
 * dominated by historical closed tasks.
 */
export function withinTaskWindowForStates(
  cutoff: string,
  openStateIds: readonly string[],
  closedStateIds: readonly string[],
): SQL {
  const branches: SQL[] = [];
  if (openStateIds.length > 0) branches.push(inArray(tasks.stateId, [...openStateIds]));
  if (closedStateIds.length > 0) {
    branches.push(
      and(inArray(tasks.stateId, [...closedStateIds]), gte(tasks.updatedAt, cutoffDate(cutoff)))!,
    );
  }
  if (branches.length === 0) return sql`false`;
  return branches.length === 1 ? branches[0]! : or(...branches)!;
}

export async function recentTaskIds(db: Executor, workspaceId: string, cutoff: string) {
  const { openStateIds, closedStateIds } = await workspaceWindowStates(db, workspaceId);
  if (openStateIds.length === 0 && closedStateIds.length === 0) return [];
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        isNull(tasks.deletedAt),
        withinTaskWindowForStates(cutoff, openStateIds, closedStateIds),
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Full-workspace metrics used by project cards and administrative counts.
 *
 * Reads the trigger-maintained summary tables (`task_summary_buckets`, `task_label_summary`,
 * `task_project_time_summary`) rather than aggregating `tasks`, `task_labels` and `time_entries`
 * across all historical closed rows.
 *
 * Consistency and invalidation guarantees:
 * - Statement-level Postgres triggers update the summary tables in the same transaction as every
 *   mutation to `tasks`, `task_labels` or `time_entries` (creates, edits, bulk actions, project/
 *   milestone/label deletes, and direct SQL writes), so there is no in-memory cache to invalidate,
 *   no cold-start full-table scan, and `/bootstrap`'s `repeatable read` transaction sees exact
 *   counts matching its `tasks` snapshot and sync cursor.
 * - Buckets key by `(team_id, state_id)` and reads join live `teams` (`deleted_at IS NULL`) and
 *   current `workflow_states.type`, so team archive/restore and state recategorisation stay exact
 *   without extra trigger work.
 * - `olderCount` (the only cutoff-dependent metric) is computed as
 *   `totalClosed - recentClosed(cutoff)`, where `recentClosed(cutoff)` uses an index scan over
 *   `tasks_workspace_state_updated_idx` touching only recently closed tasks. That handles window
 *   rollovers, workspace timezone boundaries, `closedTaskWindowDays` changes and arbitrary
 *   `/tasks/counts?cutoff=...` queries with exact results and O(recent closed) cost.
 */
export async function taskWindowSummary(
  db: Executor,
  workspaceId: string,
  cutoff: string,
  includeTime: boolean,
) {
  const [buckets, labelRows, timeRows] = await Promise.all([
    db
      .select({
        stateId: taskSummaryBuckets.stateId,
        category: workflowStates.type,
        projectKey: taskSummaryBuckets.projectKey,
        milestoneKey: taskSummaryBuckets.milestoneKey,
        count: taskSummaryBuckets.taskCount,
        estimate: taskSummaryBuckets.estimateMinutes,
      })
      .from(taskSummaryBuckets)
      .innerJoin(teams, and(eq(teams.id, taskSummaryBuckets.teamId), isNull(teams.deletedAt)))
      .innerJoin(workflowStates, eq(workflowStates.id, taskSummaryBuckets.stateId))
      .where(and(eq(taskSummaryBuckets.workspaceId, workspaceId), gt(taskSummaryBuckets.taskCount, 0))),
    db
      .select({
        id: taskLabelSummary.labelId,
        count: sql<number>`sum(${taskLabelSummary.taskCount})::int`,
      })
      .from(taskLabelSummary)
      .innerJoin(teams, and(eq(teams.id, taskLabelSummary.teamId), isNull(teams.deletedAt)))
      .where(and(eq(taskLabelSummary.workspaceId, workspaceId), gt(taskLabelSummary.taskCount, 0)))
      .groupBy(taskLabelSummary.labelId),
    includeTime
      ? db
          .select({
            id: taskProjectTimeSummary.projectId,
            logged: sum(taskProjectTimeSummary.loggedMinutes).mapWith(Number),
          })
          .from(taskProjectTimeSummary)
          .innerJoin(teams, and(eq(teams.id, taskProjectTimeSummary.teamId), isNull(teams.deletedAt)))
          .where(
            and(
              eq(taskProjectTimeSummary.workspaceId, workspaceId),
              gt(taskProjectTimeSummary.loggedMinutes, 0),
            ),
          )
          .groupBy(taskProjectTimeSummary.projectId)
      : [],
  ]);

  const stateCounts: Record<string, number> = {};
  const milestoneCounts: Record<string, { total: number; completed: number }> = {};
  const projectCounts: Record<
    string,
    { open: number; completed: number; canceled: number; started: number; estimate: number; logged: number }
  > = {};
  const logged = new Map(timeRows.map((time) => [time.id, time.logged ?? 0]));
  let totalClosed = 0;
  const closedStateIds = new Set<string>();

  for (const bucket of buckets) {
    stateCounts[bucket.stateId] = (stateCounts[bucket.stateId] ?? 0) + bucket.count;
    if (isClosedStateType(bucket.category)) {
      totalClosed += bucket.count;
      closedStateIds.add(bucket.stateId);
    }
    const milestoneId = bucket.milestoneKey === TASK_SUMMARY_NULL_KEY ? null : bucket.milestoneKey;
    if (milestoneId && bucket.category !== "canceled") {
      const milestone = (milestoneCounts[milestoneId] ??= { total: 0, completed: 0 });
      milestone.total += bucket.count;
      if (bucket.category === "completed") milestone.completed += bucket.count;
    }
    const projectId = bucket.projectKey === TASK_SUMMARY_NULL_KEY ? null : bucket.projectKey;
    if (!projectId) continue;
    const project = (projectCounts[projectId] ??= {
      open: 0,
      completed: 0,
      canceled: 0,
      started: 0,
      estimate: 0,
      logged: logged.get(projectId) ?? 0,
    });
    if (bucket.category === "completed") project.completed += bucket.count;
    else if (bucket.category === "canceled") project.canceled += bucket.count;
    else project.open += bucket.count;
    if (bucket.category === "started") project.started += bucket.count;
    project.estimate += bucket.estimate ?? 0;
  }

  let recentClosed = 0;
  if (totalClosed > 0 && closedStateIds.size > 0) {
    const [row] = await db
      .select({ count: count() })
      .from(tasks)
      .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          isNull(tasks.deletedAt),
          inArray(tasks.stateId, [...closedStateIds]),
          gte(tasks.updatedAt, cutoffDate(cutoff)),
        ),
      );
    recentClosed = row?.count ?? 0;
  }

  return {
    cutoff,
    olderCount: totalClosed - recentClosed,
    stateCounts,
    projectCounts,
    milestoneCounts,
    labelCounts: Object.fromEntries(labelRows.map((label) => [label.id, label.count])),
  };
}
