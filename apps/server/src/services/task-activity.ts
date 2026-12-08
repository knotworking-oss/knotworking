import { isDeepStrictEqual } from "node:util";
import {
  taskActivityFields,
  type TaskActivityChange,
  type TaskActivityDetails,
  type TaskActivityField,
  type TaskActivitySource,
} from "@knotworking/core";
import { taskEvents, tasks, teams, type Database, type Transaction } from "@knotworking/db";
import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { notFound } from "../errors";
import { activityTriggers, queueAutomationEvent } from "./automation-events";

type TrackedTask = Pick<typeof tasks.$inferSelect, Exclude<TaskActivityField, "labelIds">>;

export function taskActivityChanges(
  before: TrackedTask & { labelIds: string[] },
  after: TrackedTask & { labelIds: string[] },
) {
  const changes: Partial<Record<TaskActivityField, TaskActivityChange>> = {};
  for (const field of taskActivityFields) {
    if (field === "description") {
      // Record that the description changed without retaining prior document text.
      if (!isDeepStrictEqual(before.description, after.description)) {
        changes.description = { from: before.description !== null, to: after.description !== null };
      }
      continue;
    }
    const from = field === "labelIds" ? [...before.labelIds].sort() : before[field];
    const to = field === "labelIds" ? [...after.labelIds].sort() : after[field];
    if (!isDeepStrictEqual(from, to)) changes[field] = { from, to };
  }
  return changes;
}

/**
 * Writes one event per task in the caller's transaction, beside its sync changes. Automated
 * changes (rules, recurring tasks, pipelines) carry no actor: the rule or schedule owner stays
 * on the sync log, but the history reads "Automation".
 */
export async function recordTaskActivity(
  tx: Transaction,
  workspaceId: string,
  taskIds: string[],
  actorId: string | null,
  source: TaskActivitySource,
  details: TaskActivityDetails,
) {
  if (taskIds.length === 0) return;
  const actor = source === "automation" ? null : actorId;
  const events = await tx
    .insert(taskEvents)
    .values(taskIds.map((taskId) => ({ workspaceId, taskId, actorId: actor, source, details })))
    .returning({ id: taskEvents.id, taskId: taskEvents.taskId });
  if (source === "automation" || details.kind === "cycle_changed") return;
  const triggers = activityTriggers(details);
  for (const event of events) {
    await queueAutomationEvent(tx, workspaceId, event.taskId, event.id, triggers);
  }
}

/**
 * Records field changes that a structural edit made to many tasks: a deleted workflow state,
 * label, project, milestone or section. Each task gets its own `updated` event. These are
 * clean-up, not task edits, so they don't run automation rules.
 */
export async function recordTaskCascade(
  tx: Transaction,
  workspaceId: string,
  actorId: string | null,
  source: TaskActivitySource,
  updates: { taskId: string; changes: Partial<Record<TaskActivityField, TaskActivityChange>> }[],
) {
  const rows = updates
    .filter((update) => Object.keys(update.changes).length > 0)
    .map(({ taskId, changes }) => ({
      workspaceId,
      taskId,
      actorId,
      source,
      details: { kind: "updated", changes } satisfies TaskActivityDetails,
    }));
  for (let at = 0; at < rows.length; at += 500) await tx.insert(taskEvents).values(rows.slice(at, at + 500));
}

export async function listTaskActivity(
  db: Database,
  workspaceId: string,
  taskId: string,
  { before, limit }: { before?: string; limit: number },
  includeCycles = false,
) {
  // Check visibility and read the page in the same snapshot, including for tasks with no events.
  const visible = db
    .select({ taskId: tasks.id })
    .from(tasks)
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
    .as("visible_task");
  const rows = await db
    .select({ event: taskEvents })
    .from(visible)
    .leftJoin(
      taskEvents,
      and(
        eq(taskEvents.workspaceId, workspaceId),
        eq(taskEvents.taskId, visible.taskId),
        before ? lt(taskEvents.id, before) : undefined,
        includeCycles ? undefined : sql`${taskEvents.details}->>'kind' <> 'cycle_changed'`,
      ),
    )
    .orderBy(desc(taskEvents.id))
    .limit(limit + 1);
  if (rows.length === 0) throw notFound("Task");
  const events = rows.slice(0, limit).flatMap(({ event }) => {
    if (!event) return [];
    const { workspaceId: _workspace, taskId: _task, ...details } = event;
    return [details];
  });
  return { events, nextCursor: rows.length > limit ? events.at(-1)!.id : null };
}
