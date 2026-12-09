import {
  sortKeyBetween,
  hasTeamFeature,
  olderClosedTaskFilter,
  taskDatesInOrder,
  type TaskActivitySource,
  type TaskCreateInput,
  type TaskListQuery,
  type TaskUpdateInput,
  type WorkflowStateType,
} from "@knotworking/core";
import {
  taskLabels,
  taskRelations,
  taskReferenceCounters,
  tasks,
  labels,
  lockWorkspaceLog,
  recordChanges,
  teams,
  workflowStates,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, min, or, sql, type SQL } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import {
  notifyMentioned,
  notifyTaskCreated,
  notifyTaskUpdated,
  type NotificationRow,
  type NotifiedCallback,
} from "./notifications";
import { queueSatisfactionSurvey } from "./service-desk";
import { assertNoCycle, assertRefs } from "./refs";
import { assertMilestone } from "./project-milestones";
import { assertSection } from "./project-sections";
import { recordTaskActivity, taskActivityChanges } from "./task-activity";
import { autoFollowTask } from "./task-followers";
import { taskFilterSql, taskQueryLabelIds, taskQueryOrder } from "./task-query";
import {
  uuidArrayParam,
  withinTaskWindow,
  withinTaskWindowForStates,
  workspaceWindowStates,
} from "./task-window";
import { deleteRelationsOfTask, listTaskRelations } from "./task-relations";

type TaskRow = typeof tasks.$inferSelect;
const { description: _description, ...taskSummaryColumns } = getTableColumns(tasks);

export interface TaskFilters {
  teamId?: string;
  projectId?: string;
  assigneeId?: string;
  stateType?: WorkflowStateType;
  windowCutoff?: string;
  /** Omitted only for the complete internal bootstrap snapshot. Public lists are paginated. */
  limit?: number;
}

/** Wire format for a task. References are IDs — clients join against bootstrap data. */
export function serializeTask(
  row: Omit<TaskRow, "description"> & { description?: TaskRow["description"] },
  labelIds: string[],
  withDescription = false,
  includeCycles = false,
) {
  const {
    description,
    source,
    deletedAt: _deleted,
    workspaceId: _ws,
    cycleId,
    estimatePoints,
    ...rest
  } = row;
  return {
    ...rest,
    ...(source ? { source } : {}),
    labelIds,
    cycleId: includeCycles ? cycleId : null,
    estimatePoints: includeCycles ? estimatePoints : null,
    ...(withDescription ? { description } : {}),
  };
}

async function labelIdsFor(db: Executor, taskIds: string[]) {
  const map = new Map<string, string[]>();
  if (taskIds.length === 0) return map;
  for (let at = 0; at < taskIds.length; at += 5000) {
    const slice = taskIds.slice(at, at + 5000);
    const rows = await db
      .select({ taskId: taskLabels.taskId, labelId: taskLabels.labelId })
      .from(taskLabels)
      .where(and(sql`${taskLabels.taskId} = any(${uuidArrayParam(slice)})`, isNull(taskLabels.deletedAt)));
    for (const r of rows) {
      const list = map.get(r.taskId);
      if (list) list.push(r.labelId);
      else map.set(r.taskId, [r.labelId]);
    }
  }
  return map;
}

function taskListConditions(workspaceId: string, f: TaskFilters, windowCondition?: SQL) {
  const where: SQL[] = [eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)];
  if (f.teamId) where.push(eq(tasks.teamId, f.teamId));
  if (f.projectId) where.push(eq(tasks.projectId, f.projectId));
  if (f.assigneeId) where.push(eq(tasks.assigneeId, f.assigneeId));
  if (f.stateType) where.push(eq(workflowStates.type, f.stateType));
  if (windowCondition) where.push(windowCondition);
  else if (f.windowCutoff) where.push(withinTaskWindow(f.windowCutoff));
  return where;
}

/**
 * Fetches task summary rows (without descriptions or labels). When `f.windowCutoff` is set,
 * resolves the workspace's open vs closed workflow state IDs first so the predicate stays
 * entirely on `tasks` columns and uses `tasks_workspace_state_updated_idx`.
 */
export async function listTaskSummaryRows(db: Executor, workspaceId: string, f: TaskFilters) {
  let windowCondition: SQL | undefined;
  if (f.windowCutoff) {
    const { openStateIds, closedStateIds } = await workspaceWindowStates(db, workspaceId);
    if (openStateIds.length === 0 && closedStateIds.length === 0) return [];
    windowCondition = withinTaskWindowForStates(f.windowCutoff, openStateIds, closedStateIds);
  }
  const base = db
    .select({ task: taskSummaryColumns })
    .from(tasks)
    // Tasks of archived teams are hidden along with the team.
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)));
  const joined =
    f.stateType || !f.windowCutoff
      ? base.innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
      : base;
  const query = joined
    .where(and(...taskListConditions(workspaceId, f, windowCondition)))
    .orderBy(asc(tasks.sortOrder), desc(tasks.createdAt));
  const rows = await (f.limit === undefined ? query : query.limit(f.limit));
  return rows.map((r) => r.task);
}

export async function listTasks(db: Executor, workspaceId: string, f: TaskFilters, includeCycles = false) {
  const rows = await listTaskSummaryRows(db, workspaceId, f);
  const labelMap = await labelIdsFor(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => serializeTask(r, labelMap.get(r.id) ?? [], false, includeCycles));
}

export async function queryTasks(
  db: Executor,
  workspaceId: string,
  input: TaskListQuery,
  includeCycles = false,
) {
  const paging = taskQueryOrder(workspaceId, input);
  const rows = await db
    .select({
      task: taskSummaryColumns,
      labelIds: taskQueryLabelIds,
      groupKey: paging.groupKey,
      cursorKeys: paging.cursorKeys,
    })
    .from(tasks)
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(
      and(
        ...taskListConditions(workspaceId, input),
        input.filter ? taskFilterSql(input.filter, includeCycles) : undefined,
        input.closedBefore
          ? taskFilterSql({ version: 1, expression: olderClosedTaskFilter(input.closedBefore) })
          : undefined,
        input.title
          ? sql`(strpos(lower(${tasks.title}), lower(${input.title})) > 0
          or strpos(lower(${tasks.reference}), lower(${input.title})) > 0)`
          : undefined,
        input.reference ? eq(tasks.reference, input.reference) : undefined,
        paging.after,
      ),
    )
    .orderBy(...paging.order)
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  const groups = new Map<string | null, string[]>();
  if (input.group) {
    for (const row of page) {
      const ids = groups.get(row.groupKey);
      if (ids) ids.push(row.task.id);
      else groups.set(row.groupKey, [row.task.id]);
    }
  }
  const ids = page.map((row) => row.task.id);
  const relations =
    input.includeRelations === "true"
      ? ids.length
        ? await listTaskRelations(
            db,
            workspaceId,
            or(inArray(taskRelations.blockingTaskId, ids), inArray(taskRelations.blockedTaskId, ids)),
          )
        : []
      : undefined;
  return {
    tasks: page.map((row) => serializeTask(row.task, row.labelIds, false, includeCycles)),
    nextCursor: rows.length > input.limit ? paging.encodeCursor(page.at(-1)!.cursorKeys) : null,
    ...(input.group ? { groups: [...groups].map(([key, taskIds]) => ({ key, taskIds })) } : {}),
    ...(relations ? { relations } : {}),
  };
}

export async function getTask(
  db: Database,
  workspaceId: string,
  taskId: string,
  includeContext = false,
  includeCycles = false,
) {
  const [row] = await db
    .select({ task: tasks })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)));
  if (!row) throw notFound("Task");

  const labelMap = await labelIdsFor(db, [row.task.id]);
  const children = await db
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(and(eq(tasks.parentId, row.task.id), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
    .orderBy(asc(tasks.sortOrder));
  let context;
  if (includeContext) {
    const relations = await listTaskRelations(
      db,
      workspaceId,
      or(eq(taskRelations.blockedTaskId, taskId), eq(taskRelations.blockingTaskId, taskId)),
    );
    const ids = new Set(
      relations.map((relation) =>
        relation.blockedTaskId === taskId ? relation.blockingTaskId : relation.blockedTaskId,
      ),
    );
    if (row.task.parentId) ids.add(row.task.parentId);
    const related = ids.size
      ? await db
          .select(taskSummaryColumns)
          .from(tasks)
          .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
          .where(
            and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt), inArray(tasks.id, [...ids])),
          )
      : [];
    context = { relations, tasks: related.map((task) => serializeTask(task, [], false, includeCycles)) };
  }
  return {
    ...serializeTask(row.task, labelMap.get(row.task.id) ?? [], true, includeCycles),
    children: children.map((c) => serializeTask(c.task, [], false, includeCycles)),
    ...(context ? { context } : {}),
  };
}

export async function duplicateTask(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  onNotified: NotifiedCallback,
  source: TaskActivitySource,
) {
  let notifications: NotificationRow[] = [];
  const copy = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [original] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)));
    if (!original) throw notFound("Task");
    const labelIds = (await labelIdsFor(tx, [taskId])).get(taskId) ?? [];
    return createTask(
      tx,
      workspaceId,
      actorId,
      {
        title: `${original.title.slice(0, 505)} (copy)`,
        teamId: original.teamId,
        priority: original.priority as TaskCreateInput["priority"],
        projectId: original.projectId,
        assigneeId: original.assigneeId,
        startDate: original.startDate,
        dueDate: original.dueDate,
        estimateMinutes: original.estimateMinutes,
        ...(original.description ? { description: original.description } : {}),
        labelIds,
      },
      (rows) => {
        notifications = rows;
      },
      source,
    );
  });
  if (notifications.length) onNotified(notifications);
  return copy;
}

async function resolveState(
  tx: Transaction,
  teamId: string,
  stateId: string | undefined,
  preferred = "unstarted" as WorkflowStateType,
) {
  if (stateId) {
    const [state] = await tx
      .select()
      .from(workflowStates)
      .where(
        and(
          eq(workflowStates.id, stateId),
          eq(workflowStates.teamId, teamId),
          isNull(workflowStates.deletedAt),
        ),
      );
    if (!state) throw badRequest("stateId does not belong to this team");
    return state;
  }
  // Default to the team's first "unstarted" state (e.g. Todo), else its first state.
  const states = await tx
    .select()
    .from(workflowStates)
    .where(and(eq(workflowStates.teamId, teamId), isNull(workflowStates.deletedAt)))
    .orderBy(asc(workflowStates.sortOrder));
  const state =
    states.find((s) => s.type === preferred) ??
    states.find((s) => s.type === "unstarted") ??
    states.find((s) => s.type !== "triage");
  if (!state) throw badRequest("Team has no workflow states");
  return state;
}

/** Started/completed/canceled timestamps follow the state's category. */
export function lifecycleFor(type: WorkflowStateType, current?: Pick<TaskRow, "startedAt" | "completedAt">) {
  const now = new Date();
  return {
    startedAt: type === "started" || type === "completed" ? (current?.startedAt ?? now) : null,
    completedAt: type === "completed" ? (current?.completedAt ?? now) : null,
    canceledAt: type === "canceled" ? now : null,
  };
}

async function assertLabels(tx: Transaction, workspaceId: string, labelIds: string[]) {
  if (labelIds.length === 0) return;
  const found = await tx
    .select({ id: labels.id })
    .from(labels)
    .where(and(eq(labels.workspaceId, workspaceId), inArray(labels.id, labelIds), isNull(labels.deletedAt)));
  if (found.length !== new Set(labelIds).size) throw badRequest("Unknown labelIds");
}

async function assignTaskReference(tx: Transaction, workspaceId: string, prefix: string) {
  const [counter] = await tx
    .insert(taskReferenceCounters)
    .values({ workspaceId, prefix, lastNumber: 1 })
    .onConflictDoUpdate({
      target: [taskReferenceCounters.workspaceId, taskReferenceCounters.prefix],
      set: { lastNumber: sql`${taskReferenceCounters.lastNumber} + 1` },
    })
    .returning({ number: taskReferenceCounters.lastNumber });
  return `${prefix}-${counter!.number}`;
}

/**
 * `onNotified` runs after the transaction commits with the notifications the
 * write created (used for email delivery); the rows themselves are inserted in
 * the same transaction as the task.
 */
export async function createTask(
  db: Executor,
  workspaceId: string,
  actorId: string | null,
  input: TaskCreateInput,
  onNotified?: NotifiedCallback,
  source: TaskActivitySource = "internal",
) {
  let notified: NotificationRow[] = [];
  const result = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [team] = await tx
      .select({ id: teams.id, key: teams.key, features: teams.features })
      .from(teams)
      .where(and(eq(teams.id, input.teamId), eq(teams.workspaceId, workspaceId), isNull(teams.deletedAt)));
    if (!team) throw badRequest("Unknown teamId");

    const state = await resolveState(tx, team.id, input.stateId);
    await assertRefs(tx, workspaceId, {
      assigneeId: input.assigneeId,
      projectId: input.projectId,
      taskParentId: input.parentId,
    });
    const labelIds = [...new Set(input.labelIds ?? [])];
    if (input.milestoneId) await assertMilestone(tx, workspaceId, input.projectId ?? null, input.milestoneId);
    if (input.sectionId) await assertSection(tx, workspaceId, input.projectId ?? null, input.sectionId);
    await assertLabels(tx, workspaceId, labelIds);

    // New tasks go to the top of manual ordering.
    const [first] = await tx
      .select({ value: min(tasks.sortOrder) })
      .from(tasks)
      .where(and(eq(tasks.teamId, team.id), isNull(tasks.deletedAt)));

    const [task] = await tx
      .insert(tasks)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        teamId: team.id,
        title: input.title,
        source: source === "form" || source === "email" ? source : null,
        reference: hasTeamFeature(team, "shortReferences")
          ? await assignTaskReference(tx, workspaceId, team.key)
          : null,
        description: input.description ?? null,
        stateId: state.id,
        priority: input.priority ?? 0,
        estimateMinutes: input.estimateMinutes ?? null,
        assigneeId: input.assigneeId ?? null,
        projectId: input.projectId ?? null,
        milestoneId: input.milestoneId ?? null,
        sectionId: input.sectionId ?? null,
        parentId: input.parentId ?? null,
        startDate: input.startDate ?? null,
        dueDate: input.dueDate ?? null,
        creatorId: actorId,
        sortOrder: input.sortOrder ?? sortKeyBetween(null, first?.value ?? null),
        ...lifecycleFor(state.type),
      })
      .returning();

    const links = labelIds.length
      ? await tx
          .insert(taskLabels)
          .values(labelIds.map((labelId) => ({ workspaceId, taskId: task!.id, labelId })))
          .returning()
      : [];

    await recordChanges(tx, workspaceId, actorId, [
      { entity: "task", entityId: task!.id, action: "upsert", data: task },
      ...links.map((l) => ({
        entity: "task_label" as const,
        entityId: l.id,
        action: "upsert" as const,
        data: l,
      })),
    ]);
    await recordTaskActivity(tx, workspaceId, [task!.id], actorId, source, { kind: "created" });
    await autoFollowTask(tx, workspaceId, task!.id, [actorId, task!.assigneeId]);
    notified = [
      ...(await notifyTaskCreated(tx, workspaceId, actorId, task!)),
      ...(await notifyMentioned(tx, workspaceId, actorId, { task: task! }, null, task!.description)),
    ];
    return serializeTask(task!, labelIds, true);
  });
  if (notified.length) onNotified?.(notified);
  return result;
}

export async function updateTask(
  db: Executor,
  workspaceId: string,
  /** Null when a requester's reply reopens a service desk ticket. */
  actorId: string | null,
  taskId: string,
  input: TaskUpdateInput,
  onNotified?: NotifiedCallback,
  source: TaskActivitySource = "internal",
  {
    triageDecision = false,
    includeCycles = false,
  }: { triageDecision?: boolean; includeCycles?: boolean } = {},
) {
  let notified: NotificationRow[] = [];
  const result = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [current] = await tx
      .select({ task: tasks })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)));
    if (!current) throw notFound("Task");

    const { labelIds, stateId, ...fields } = input;
    await assertRefs(tx, workspaceId, {
      assigneeId: fields.assigneeId,
      projectId: fields.projectId,
      taskParentId: fields.parentId,
    });
    if (fields.parentId !== undefined) await assertNoCycle(tx, tasks, taskId, fields.parentId);
    // The schema checks dates sent together; a PATCH of one is checked against the stored other.
    const dates = {
      startDate: fields.startDate !== undefined ? fields.startDate : current.task.startDate,
      dueDate: fields.dueDate !== undefined ? fields.dueDate : current.task.dueDate,
    };
    if (!taskDatesInOrder(dates)) throw badRequest("The start date can't be after the due date");
    // `updatedAt` is set explicitly so a labels-only edit still has a column to
    // update (Drizzle rejects an empty SET) and still bumps the task.
    const patch: Partial<typeof tasks.$inferInsert> = { ...fields, updatedAt: new Date() };
    const projectId = fields.projectId === undefined ? current.task.projectId : fields.projectId;
    if (fields.milestoneId) await assertMilestone(tx, workspaceId, projectId, fields.milestoneId);
    else if (projectId !== current.task.projectId) patch.milestoneId = null;
    if (fields.sectionId) await assertSection(tx, workspaceId, projectId, fields.sectionId);
    else if (projectId !== current.task.projectId) patch.sectionId = null;
    let newState: { name: string } | undefined;
    const teamId = fields.teamId ?? current.task.teamId;
    const moving = teamId !== current.task.teamId;
    let previousType: WorkflowStateType | undefined;
    if (current.task.source && !triageDecision && (moving || (stateId && stateId !== current.task.stateId))) {
      const [state] = await tx
        .select({ type: workflowStates.type })
        .from(workflowStates)
        .where(eq(workflowStates.id, current.task.stateId));
      if (state?.type === "triage")
        throw new ApiError(409, "triage_required", "Use Intake to decide this triage request");
    }
    if (moving) {
      patch.cycleId = null;
      patch.estimatePoints = null;
      const activeTeams = await tx
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(
            inArray(teams.id, [teamId, current.task.teamId]),
            eq(teams.workspaceId, workspaceId),
            isNull(teams.deletedAt),
          ),
        );
      if (!activeTeams.some((team) => team.id === current.task.teamId)) throw notFound("Task");
      if (!activeTeams.some((team) => team.id === teamId)) throw badRequest("Unknown teamId");
      const [previous] = await tx
        .select({ type: workflowStates.type })
        .from(workflowStates)
        .where(eq(workflowStates.id, current.task.stateId));
      previousType = previous?.type;
    }
    if (moving || (stateId && stateId !== current.task.stateId)) {
      const state = await resolveState(tx, teamId, stateId, previousType);
      newState = state;
      patch.stateId = state.id;
      if (!moving || state.type !== previousType)
        Object.assign(patch, lifecycleFor(state.type, current.task));
    }

    const [task] = await tx.update(tasks).set(patch).where(eq(tasks.id, taskId)).returning();
    if (task!.completedAt && !current.task.completedAt)
      await queueSatisfactionSurvey(tx, workspaceId, taskId, task!.completedAt);
    const changes: Parameters<typeof recordChanges>[3] = [
      { entity: "task", entityId: taskId, action: "upsert", data: task },
    ];

    let previousLabelIds: string[];
    let finalLabelIds: string[];
    if (labelIds) {
      const next = [...new Set(labelIds)];
      await assertLabels(tx, workspaceId, next);
      const existing = await tx
        .select()
        .from(taskLabels)
        .where(and(eq(taskLabels.taskId, taskId), isNull(taskLabels.deletedAt)));
      previousLabelIds = existing.map((link) => link.labelId);
      const removed = existing.filter((l) => !next.includes(l.labelId));
      const added = next.filter((id) => !existing.some((l) => l.labelId === id));
      if (removed.length) {
        // Hard delete the join row (unique constraint) and emit a tombstone.
        await tx.delete(taskLabels).where(
          inArray(
            taskLabels.id,
            removed.map((r) => r.id),
          ),
        );
        changes.push(
          ...removed.map((r) => ({
            entity: "task_label" as const,
            entityId: r.id,
            action: "delete" as const,
          })),
        );
      }
      if (added.length) {
        const rows = await tx
          .insert(taskLabels)
          .values(added.map((labelId) => ({ workspaceId, taskId, labelId })))
          .returning();
        changes.push(
          ...rows.map((r) => ({
            entity: "task_label" as const,
            entityId: r.id,
            action: "upsert" as const,
            data: r,
          })),
        );
      }
      finalLabelIds = next;
    } else {
      previousLabelIds = (await labelIdsFor(tx, [taskId])).get(taskId) ?? [];
      finalLabelIds = previousLabelIds;
    }

    await recordChanges(tx, workspaceId, actorId, changes);
    const activityChanges = taskActivityChanges(
      { ...current.task, labelIds: previousLabelIds },
      { ...task!, labelIds: finalLabelIds },
    );
    if (Object.keys(activityChanges).length > 0) {
      await recordTaskActivity(tx, workspaceId, [taskId], actorId, source, {
        kind: "updated",
        changes: activityChanges,
      });
    }
    if (task!.assigneeId !== current.task.assigneeId)
      await autoFollowTask(tx, workspaceId, taskId, [current.task.assigneeId, task!.assigneeId]);
    notified = await notifyTaskUpdated(tx, workspaceId, actorId, current.task, task!, newState);
    // Only a description edit can add mentions; the diff against the stored text keeps autosaves quiet.
    if (fields.description !== undefined)
      notified.push(
        ...(await notifyMentioned(
          tx,
          workspaceId,
          actorId,
          { task: task! },
          current.task.description,
          task!.description,
        )),
      );
    return serializeTask(task!, finalLabelIds, true, includeCycles);
  });
  if (notified.length) onNotified?.(notified);
  return result;
}

export async function deleteTask(
  db: Executor,
  workspaceId: string,
  actorId: string,
  taskId: string,
  source: TaskActivitySource = "internal",
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [row] = await tx
      .update(tasks)
      .set({ deletedAt: new Date() })
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
      .returning({ id: tasks.id });
    if (!row) throw notFound("Task");
    // Dependencies on a deleted task go with it (tombstones), so nothing stays "blocked" by it.
    const relationTombstones = await deleteRelationsOfTask(tx, workspaceId, taskId, actorId, source);
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "task", entityId: taskId, action: "delete" },
      ...relationTombstones,
    ]);
    await recordTaskActivity(tx, workspaceId, [taskId], actorId, source, { kind: "deleted" });
  });
}
