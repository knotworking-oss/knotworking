import { projectStatuses, type InitiativeInput, type RoadmapGoalTarget } from "@knotworking/core";
import {
  governanceObjectives,
  initiativeProjects,
  initiatives,
  lockWorkspaceLog,
  projects,
  projectTeams,
  recordChanges,
  tasks,
  teams,
  workflowStates,
  workspaceMembers,
  roadmapGoals,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, count, eq, inArray, isNull, ne } from "drizzle-orm";
import { badRequest, notFound } from "../errors";
import { listProjectMilestones } from "./project-milestones";

export async function listInitiatives(db: Executor, workspaceId: string) {
  const [rows, links] = await Promise.all([
    db
      .select()
      .from(initiatives)
      .where(and(eq(initiatives.workspaceId, workspaceId), isNull(initiatives.deletedAt)))
      .orderBy(asc(initiatives.name), asc(initiatives.id)),
    db
      .select({ initiativeId: initiativeProjects.initiativeId, projectId: initiativeProjects.projectId })
      .from(initiativeProjects)
      .innerJoin(projects, and(eq(projects.id, initiativeProjects.projectId), isNull(projects.deletedAt)))
      .where(eq(initiativeProjects.workspaceId, workspaceId)),
  ]);
  const byInitiative = new Map<string, string[]>();
  for (const { initiativeId, projectId } of links) {
    const ids = byInitiative.get(initiativeId) ?? [];
    ids.push(projectId);
    byInitiative.set(initiativeId, ids);
  }
  return rows.map((row) => ({ ...row, projectIds: byInitiative.get(row.id) ?? [] }));
}

export async function assertRoadmapMember(db: Executor, workspaceId: string, userId: string) {
  const [member] = await db
    .select({ id: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (!member) throw badRequest("Choose a current workspace member");
}

export async function changeInitiative(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string | null,
  input: InitiativeInput | null,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const live = and(eq(initiatives.workspaceId, workspaceId), isNull(initiatives.deletedAt));
    if (id) {
      const [current] = await tx
        .select({ id: initiatives.id })
        .from(initiatives)
        .where(and(live, eq(initiatives.id, id)));
      if (!current) throw notFound("Initiative");
    }
    if (!input && id) {
      const children = await tx
        .update(initiatives)
        .set({ parentId: null })
        .where(and(live, eq(initiatives.parentId, id)))
        .returning({ id: initiatives.id });
      await tx.update(initiatives).set({ deletedAt: new Date() }).where(eq(initiatives.id, id));
      await tx.delete(initiativeProjects).where(eq(initiativeProjects.initiativeId, id));
      await tx
        .delete(roadmapGoals)
        .where(
          and(
            eq(roadmapGoals.workspaceId, workspaceId),
            eq(roadmapGoals.target, "initiative"),
            eq(roadmapGoals.targetId, id),
          ),
        );
      const childIds = new Set(children.map((row) => row.id));
      const detached = children.length
        ? (await listInitiatives(tx, workspaceId)).filter((row) => childIds.has(row.id))
        : [];
      await recordChanges(tx, workspaceId, actorId, [
        { entity: "initiative", entityId: id, action: "delete" },
        ...detached.map((row) => ({
          entity: "initiative" as const,
          entityId: row.id,
          action: "upsert" as const,
          data: row,
        })),
      ]);
      return null;
    }
    if (!input) throw badRequest("Initiative details are required");
    const { projectIds: requested, ...fields } = input;
    const projectIds = [...new Set(requested)];
    if (fields.ownerId) await assertRoadmapMember(tx, workspaceId, fields.ownerId);
    if (fields.parentId) {
      const [parent] = await tx
        .select()
        .from(initiatives)
        .where(and(live, eq(initiatives.id, fields.parentId)));
      if (!parent || parent.id === id || parent.parentId) throw badRequest("Choose a top-level initiative");
      if (id) {
        const [child] = await tx
          .select({ id: initiatives.id })
          .from(initiatives)
          .where(and(live, eq(initiatives.parentId, id)))
          .limit(1);
        if (child) throw badRequest("An initiative with children must remain top-level");
      }
    }
    if (projectIds.length) {
      const found = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.workspaceId, workspaceId),
            isNull(projects.deletedAt),
            inArray(projects.id, projectIds),
          ),
        );
      if (found.length !== projectIds.length) throw badRequest("Choose live projects in this workspace");
    }
    const [row] = id
      ? await tx.update(initiatives).set(fields).where(eq(initiatives.id, id)).returning()
      : await tx
          .insert(initiatives)
          .values({ workspaceId, ...fields })
          .returning();
    await tx.delete(initiativeProjects).where(eq(initiativeProjects.initiativeId, row!.id));
    if (projectIds.length) {
      await tx
        .insert(initiativeProjects)
        .values(projectIds.map((projectId) => ({ workspaceId, initiativeId: row!.id, projectId })));
    }
    const data = { ...row!, projectIds };
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "initiative", entityId: data.id, action: "upsert", data },
    ]);
    return data;
  });
}

export async function listRoadmapGoals(db: Executor, workspaceId: string) {
  const rows = await db
    .select({
      target: roadmapGoals.target,
      targetId: roadmapGoals.targetId,
      objectiveId: roadmapGoals.objectiveId,
      objectiveTitle: governanceObjectives.title,
      initiativeName: initiatives.name,
      projectName: projects.name,
    })
    .from(roadmapGoals)
    .innerJoin(
      governanceObjectives,
      and(
        eq(governanceObjectives.id, roadmapGoals.objectiveId),
        eq(governanceObjectives.workspaceId, workspaceId),
        isNull(governanceObjectives.deletedAt),
      ),
    )
    .leftJoin(
      initiatives,
      and(
        eq(roadmapGoals.target, "initiative"),
        eq(initiatives.id, roadmapGoals.targetId),
        eq(initiatives.workspaceId, workspaceId),
        isNull(initiatives.deletedAt),
      ),
    )
    .leftJoin(
      projects,
      and(
        eq(roadmapGoals.target, "project"),
        eq(projects.id, roadmapGoals.targetId),
        eq(projects.workspaceId, workspaceId),
        isNull(projects.deletedAt),
      ),
    )
    .where(eq(roadmapGoals.workspaceId, workspaceId));
  return rows.flatMap(({ initiativeName, projectName, ...row }) => {
    const targetName = initiativeName ?? projectName;
    return targetName ? [{ ...row, targetName }] : [];
  });
}

export async function setRoadmapGoal(
  db: Database,
  workspaceId: string,
  actorId: string,
  target: RoadmapGoalTarget,
  targetId: string,
  objectiveId: string | null,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const table = target === "project" ? projects : initiatives;
    const [record] = await tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.id, targetId), isNull(table.deletedAt)));
    if (!record) throw notFound(target === "project" ? "Project" : "Initiative");
    if (objectiveId) {
      const [goal] = await tx
        .select({ id: governanceObjectives.id })
        .from(governanceObjectives)
        .where(
          and(
            eq(governanceObjectives.workspaceId, workspaceId),
            eq(governanceObjectives.id, objectiveId),
            isNull(governanceObjectives.deletedAt),
          ),
        );
      if (!goal) throw notFound("Objective");
    }
    const [row] = objectiveId
      ? await tx
          .insert(roadmapGoals)
          .values({ workspaceId, target, targetId, objectiveId })
          .onConflictDoUpdate({
            target: [roadmapGoals.workspaceId, roadmapGoals.target, roadmapGoals.targetId],
            set: { objectiveId },
          })
          .returning({ id: roadmapGoals.id })
      : await tx
          .delete(roadmapGoals)
          .where(
            and(
              eq(roadmapGoals.workspaceId, workspaceId),
              eq(roadmapGoals.target, target),
              eq(roadmapGoals.targetId, targetId),
            ),
          )
          .returning({ id: roadmapGoals.id });
    if (row)
      await recordChanges(tx, workspaceId, actorId, [
        { entity: "roadmap_goal", entityId: row.id, action: objectiveId ? "upsert" : "delete" },
      ]);
  });
}

export async function roadmapOverview(db: Executor, workspaceId: string, includeGoals: boolean) {
  const [initiativeRows, projectRows, milestones, links, counts, goals] = await Promise.all([
    listInitiatives(db, workspaceId),
    db
      .select()
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
      .orderBy(asc(projects.sortOrder)),
    listProjectMilestones(db, workspaceId),
    db
      .select({ projectId: projectTeams.projectId, teamId: projectTeams.teamId })
      .from(projectTeams)
      .innerJoin(teams, and(eq(teams.id, projectTeams.teamId), isNull(teams.deletedAt)))
      .where(and(eq(projectTeams.workspaceId, workspaceId), isNull(projectTeams.deletedAt))),
    db
      .select({ projectId: tasks.projectId, state: workflowStates.type, total: count() })
      .from(tasks)
      .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
      .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
      .where(
        and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt), ne(workflowStates.type, "canceled")),
      )
      .groupBy(tasks.projectId, workflowStates.type),
    includeGoals ? listRoadmapGoals(db, workspaceId) : [],
  ]);
  const progress = new Map<string, { total: number; completed: number }>();
  for (const row of counts) {
    if (!row.projectId) continue;
    const value = progress.get(row.projectId) ?? { total: 0, completed: 0 };
    value.total += row.total;
    if (row.state === "completed") value.completed += row.total;
    progress.set(row.projectId, value);
  }
  const delivery = projectRows.map((row) => ({
    id: row.id,
    name: row.name,
    startDate: row.startDate,
    targetDate: row.targetDate,
    status: row.status,
    health: row.health,
    sortOrder: row.sortOrder,
    teamIds: links.filter((link) => link.projectId === row.id).map((link) => link.teamId),
    progress: progress.get(row.id) ?? { total: 0, completed: 0 },
  }));
  const byProject = new Map(delivery.map((row) => [row.id, row]));
  return {
    projects: delivery,
    milestones,
    goals,
    initiatives: initiativeRows.map((row) => {
      const ids = new Set(row.projectIds);
      for (const child of initiativeRows) {
        if (child.parentId === row.id) for (const id of child.projectIds) ids.add(id);
      }
      const rollup = { total: 0, completed: 0 };
      const statuses = Object.fromEntries(projectStatuses.map((status) => [status, 0]));
      for (const id of ids) {
        const project = byProject.get(id);
        if (!project) continue;
        statuses[project.status]!++;
        rollup.total += project.progress.total;
        rollup.completed += project.progress.completed;
      }
      return { ...row, progress: rollup, projectStatuses: statuses };
    }),
  };
}
