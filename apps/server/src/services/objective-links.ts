import {
  docToPlainText,
  linkedProjectsProgress,
  type ObjectiveLinkInput,
  type ObjectiveLinkQuery,
  type ObjectiveLinkTarget,
} from "@knotworking/core";
import {
  governanceObjectiveLinks,
  governanceObjectives,
  initiativeProjects,
  initiatives,
  lockWorkspaceLog,
  projectUpdates,
  projects,
  recordChanges,
  tasks,
  teams,
  users,
  workflowStates,
  type ChangeInput,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { ApiError, notFound } from "../errors";

/**
 * Goal links: Governance objectives linked to the projects and initiatives that deliver them, many
 * to many. Governance owns the links. A link is listed only when the reader can read Governance (the
 * route) and the other side: Tasks for a project, Roadmap for an initiative (`access`).
 */
export type GoalLinkAccess = { tasks: boolean; roadmap: boolean };

type LinkRow = typeof governanceObjectiveLinks.$inferSelect;
type TaskCounts = { total: number; completed: number };

const linkChange = (row: LinkRow, action: "upsert" | "delete"): ChangeInput => ({
  entity: "governance_objective_link",
  entityId: row.id,
  action,
  ...(action === "upsert"
    ? {
        data: {
          id: row.id,
          objectiveId: row.objectiveId,
          projectId: row.projectId,
          initiativeId: row.initiativeId,
          createdAt: row.createdAt,
        },
      }
    : {}),
});

const liveProject = (workspaceId: string) =>
  and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt));
const liveInitiative = (workspaceId: string) =>
  and(eq(initiatives.workspaceId, workspaceId), isNull(initiatives.deletedAt));

/**
 * Live, non-cancelled task counts per project (tasks in deleted teams don't count), as the roadmap
 * rolls them up. `projectIds` narrows the projects; omitted, every project in the workspace.
 */
export async function projectTaskCounts(db: Executor, workspaceId: string, projectIds?: string[]) {
  const progress = new Map<string, TaskCounts>();
  if (projectIds && !projectIds.length) return progress;
  const rows = await db
    .select({ projectId: tasks.projectId, state: workflowStates.type, total: count() })
    .from(tasks)
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        isNull(tasks.deletedAt),
        ne(workflowStates.type, "canceled"),
        projectIds ? inArray(tasks.projectId, projectIds) : isNotNull(tasks.projectId),
      ),
    )
    .groupBy(tasks.projectId, workflowStates.type);
  for (const row of rows) {
    if (!row.projectId) continue;
    const value = progress.get(row.projectId) ?? { total: 0, completed: 0 };
    value.total += row.total;
    if (row.state === "completed") value.completed += row.total;
    progress.set(row.projectId, value);
  }
  return progress;
}

/** Each project's latest update (health, when, who and a short excerpt). */
async function latestProjectUpdates(db: Executor, workspaceId: string, projectIds: string[]) {
  if (!projectIds.length) return new Map<string, never>();
  const rows = await db
    .selectDistinctOn([projectUpdates.projectId], {
      projectId: projectUpdates.projectId,
      id: projectUpdates.id,
      health: projectUpdates.health,
      body: projectUpdates.body,
      createdAt: projectUpdates.createdAt,
      authorName: users.name,
    })
    .from(projectUpdates)
    .leftJoin(users, eq(users.id, projectUpdates.authorId))
    .where(and(eq(projectUpdates.workspaceId, workspaceId), inArray(projectUpdates.projectId, projectIds)))
    .orderBy(projectUpdates.projectId, desc(projectUpdates.createdAt), desc(projectUpdates.id));
  return new Map(
    rows.map(({ body, ...row }) => {
      const text = docToPlainText(body).replace(/\s+/g, " ").trim();
      return [row.projectId, { ...row, excerpt: text.length > 280 ? `${text.slice(0, 279)}…` : text }];
    }),
  );
}

/** An initiative's projects, its child initiatives' included, as the roadmap rolls them up. */
async function initiativeProjectIds(db: Executor, workspaceId: string, initiativeIds: string[]) {
  const byInitiative = new Map<string, Set<string>>();
  if (!initiativeIds.length) return byInitiative;
  const children = await db
    .select({ id: initiatives.id, parentId: initiatives.parentId })
    .from(initiatives)
    .where(and(liveInitiative(workspaceId), inArray(initiatives.parentId, initiativeIds)));
  const all = [...initiativeIds, ...children.map((row) => row.id)];
  const rows = await db
    .select({ initiativeId: initiativeProjects.initiativeId, projectId: initiativeProjects.projectId })
    .from(initiativeProjects)
    .innerJoin(projects, and(eq(projects.id, initiativeProjects.projectId), liveProject(workspaceId)))
    .where(
      and(eq(initiativeProjects.workspaceId, workspaceId), inArray(initiativeProjects.initiativeId, all)),
    );
  const parentOf = new Map(children.map((row) => [row.id, row.parentId!]));
  for (const { initiativeId, projectId } of rows) {
    for (const id of [initiativeId, parentOf.get(initiativeId)]) {
      if (!id || !initiativeIds.includes(id)) continue;
      const ids = byInitiative.get(id) ?? new Set<string>();
      ids.add(projectId);
      byInitiative.set(id, ids);
    }
  }
  return byInitiative;
}

/**
 * Goal links the reader may see, with live project progress, health and latest update, and each
 * initiative's rolled-up progress. Objectives, projects and initiatives must be live.
 */
export async function listObjectiveLinks(
  db: Executor,
  workspaceId: string,
  access: GoalLinkAccess,
  filter: ObjectiveLinkQuery = {},
  /** False skips progress and latest updates (the roadmap has its own). */
  detail = true,
) {
  if (!access.tasks && !access.roadmap) return [];
  const l = governanceObjectiveLinks;
  const rows = await db
    .select({
      id: l.id,
      objectiveId: l.objectiveId,
      projectId: l.projectId,
      initiativeId: l.initiativeId,
      createdAt: l.createdAt,
      objective: {
        title: governanceObjectives.title,
        status: governanceObjectives.status,
        dueOn: governanceObjectives.dueOn,
      },
      project: {
        id: projects.id,
        name: projects.name,
        status: projects.status,
        health: projects.health,
        startDate: projects.startDate,
        targetDate: projects.targetDate,
      },
      initiative: {
        id: initiatives.id,
        name: initiatives.name,
        status: initiatives.status,
        health: initiatives.health,
        targetDate: initiatives.targetDate,
      },
    })
    .from(l)
    .innerJoin(
      governanceObjectives,
      and(
        eq(governanceObjectives.id, l.objectiveId),
        eq(governanceObjectives.workspaceId, workspaceId),
        isNull(governanceObjectives.deletedAt),
      ),
    )
    .leftJoin(projects, and(eq(projects.id, l.projectId), liveProject(workspaceId), sql`${access.tasks}`))
    .leftJoin(
      initiatives,
      and(eq(initiatives.id, l.initiativeId), liveInitiative(workspaceId), sql`${access.roadmap}`),
    )
    .where(
      and(
        eq(l.workspaceId, workspaceId),
        filter.objectiveId ? eq(l.objectiveId, filter.objectiveId) : undefined,
        filter.projectId ? eq(l.projectId, filter.projectId) : undefined,
        filter.initiativeId ? eq(l.initiativeId, filter.initiativeId) : undefined,
      ),
    )
    .orderBy(asc(governanceObjectives.title), asc(l.createdAt), asc(l.id));
  const visible = rows.filter((row) => row.project ?? row.initiative);
  const projectIds = visible.flatMap((row) => (row.project ? [row.project.id] : []));
  const initiativeIds = visible.flatMap((row) => (row.initiative ? [row.initiative.id] : []));
  const rollup = detail
    ? await initiativeProjectIds(db, workspaceId, [...new Set(initiativeIds)])
    : new Map<string, Set<string>>();
  const allProjects = new Set([...projectIds, ...[...rollup.values()].flatMap((ids) => [...ids])]);
  const [counts, updates] = detail
    ? await Promise.all([
        projectTaskCounts(db, workspaceId, [...allProjects]),
        latestProjectUpdates(db, workspaceId, [...new Set(projectIds)]),
      ])
    : ([new Map<string, TaskCounts>(), new Map()] as const);
  const none = { total: 0, completed: 0 };
  return visible.map(({ project, initiative, objective, ...row }) => ({
    ...row,
    objectiveTitle: objective.title,
    objectiveStatus: objective.status,
    objectiveDueOn: objective.dueOn,
    target: (project ? "project" : "initiative") as ObjectiveLinkTarget,
    targetId: (project ?? initiative)!.id,
    targetName: (project ?? initiative)!.name,
    project: project
      ? {
          ...project,
          progress: counts.get(project.id) ?? none,
          latestUpdate: updates.get(project.id) ?? null,
        }
      : null,
    initiative: initiative
      ? {
          ...initiative,
          projectIds: [...(rollup.get(initiative.id) ?? [])],
          progress: [...(rollup.get(initiative.id) ?? [])].reduce(
            (sum, id) => {
              const c = counts.get(id) ?? none;
              return { total: sum.total + c.total, completed: sum.completed + c.completed };
            },
            { ...none },
          ),
        }
      : null,
  }));
}
export type ObjectiveLinkView = Awaited<ReturnType<typeof listObjectiveLinks>>[number];

/**
 * Progress derived from each objective's directly linked live projects (`linked_projects` mode).
 * Only for readers of Tasks; computed on read, never stored.
 */
export async function derivedObjectiveProgress(db: Executor, workspaceId: string, objectiveIds: string[]) {
  const result = new Map<string, ReturnType<typeof linkedProjectsProgress>>();
  if (!objectiveIds.length) return result;
  const l = governanceObjectiveLinks;
  const rows = await db
    .select({ objectiveId: l.objectiveId, projectId: l.projectId })
    .from(l)
    .innerJoin(projects, and(eq(projects.id, l.projectId), liveProject(workspaceId)))
    .where(and(eq(l.workspaceId, workspaceId), inArray(l.objectiveId, objectiveIds)));
  const counts = await projectTaskCounts(db, workspaceId, [...new Set(rows.map((row) => row.projectId!))]);
  for (const id of objectiveIds) {
    const linked = rows.filter((row) => row.objectiveId === id);
    result.set(
      id,
      linkedProjectsProgress(
        linked.map((row) => ({
          id: row.projectId!,
          ...(counts.get(row.projectId!) ?? { total: 0, completed: 0 }),
        })),
      ),
    );
  }
  return result;
}

async function liveObjective(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select({ id: governanceObjectives.id })
    .from(governanceObjectives)
    .where(
      and(
        eq(governanceObjectives.id, id),
        eq(governanceObjectives.workspaceId, workspaceId),
        isNull(governanceObjectives.deletedAt),
      ),
    );
  if (!row) throw notFound("Objective");
}

/** Link an objective to a live project or initiative. A second link to the same record is refused. */
export async function linkObjective(
  db: Database,
  workspaceId: string,
  actorId: string,
  objectiveId: string,
  input: ObjectiveLinkInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await liveObjective(tx, workspaceId, objectiveId);
    const project = input.target === "project";
    const table = project ? projects : initiatives;
    const [found] = await tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.id, input.targetId), eq(table.workspaceId, workspaceId), isNull(table.deletedAt)));
    if (!found) throw notFound(project ? "Project" : "Initiative");
    const [row] = await tx
      .insert(governanceObjectiveLinks)
      .values({
        workspaceId,
        objectiveId,
        createdBy: actorId,
        ...(project ? { projectId: input.targetId } : { initiativeId: input.targetId }),
      })
      .onConflictDoNothing()
      .returning();
    if (!row)
      throw new ApiError(
        409,
        "link_exists",
        `This ${project ? "project" : "initiative"} is already linked to the objective`,
      );
    await recordChanges(tx, workspaceId, actorId, [linkChange(row, "upsert")]);
    return row;
  });
}

/**
 * Remove one of an objective's links. `checkTarget` runs before anything changes, so a route can
 * require read access to the linked side (a reader who can't see the project can't unlink it).
 */
export async function unlinkObjective(
  db: Database,
  workspaceId: string,
  actorId: string,
  objectiveId: string,
  linkId: string,
  checkTarget: (target: ObjectiveLinkTarget) => void,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const l = governanceObjectiveLinks;
    const [row] = await tx
      .select()
      .from(l)
      .where(and(eq(l.workspaceId, workspaceId), eq(l.objectiveId, objectiveId), eq(l.id, linkId)));
    if (!row) throw notFound("Goal link");
    checkTarget(row.projectId ? "project" : "initiative");
    await tx.delete(l).where(eq(l.id, row.id));
    await recordChanges(tx, workspaceId, actorId, [linkChange(row, "delete")]);
    return { ok: true };
  });
}

/** Drop an initiative's goal links when it is deleted (initiatives are soft-deleted). */
export async function removeInitiativeLinks(tx: Executor, workspaceId: string, initiativeId: string) {
  const l = governanceObjectiveLinks;
  const rows = await tx
    .delete(l)
    .where(and(eq(l.workspaceId, workspaceId), eq(l.initiativeId, initiativeId)))
    .returning();
  return rows.map((row) => linkChange(row, "delete"));
}
