import {
  addDaysToIsoDate,
  assignedMinutes,
  isIsoDateInRange,
  mondayIndex,
  type RoadmapWorkloadQuery,
} from "@knotworking/core";
import {
  lockWorkspaceLog,
  recordChanges,
  roadmapWorkingHours,
  staff,
  tasks,
  teamMembers,
  teams,
  users,
  workflowStates,
  workforceAbsences,
  workspaceMembers,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, eq, gte, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { notFound } from "../errors";
import { assertRoadmapMember } from "./roadmap";
import { workforceUnavailableIn } from "./workforce";

export async function setRoadmapHours(
  db: Database,
  workspaceId: string,
  actorId: string,
  userId: string,
  minutes: number[] | null,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await assertRoadmapMember(tx, workspaceId, userId);
    const [row] = minutes
      ? await tx
          .insert(roadmapWorkingHours)
          .values({ workspaceId, userId, minutes })
          .onConflictDoUpdate({
            target: [roadmapWorkingHours.workspaceId, roadmapWorkingHours.userId],
            set: { minutes },
          })
          .returning({ id: roadmapWorkingHours.id })
      : await tx
          .delete(roadmapWorkingHours)
          .where(
            and(eq(roadmapWorkingHours.workspaceId, workspaceId), eq(roadmapWorkingHours.userId, userId)),
          )
          .returning({ id: roadmapWorkingHours.id });
    if (row)
      await recordChanges(tx, workspaceId, actorId, [
        { entity: "roadmap_working_hours", entityId: row.id, action: minutes ? "upsert" : "delete" },
      ]);
  });
}

export async function roadmapWorkload(
  db: Executor,
  workspaceId: string,
  { teamId, from, to }: RoadmapWorkloadQuery,
  includeAvailability: boolean,
) {
  const [team] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.workspaceId, workspaceId), isNull(teams.deletedAt)));
  if (!team) throw notFound("Team");

  const workStart = sql<string>`coalesce(${tasks.startDate}, ${tasks.dueDate})`;
  const workEnd = sql<string>`coalesce(${tasks.dueDate}, ${tasks.startDate})`;
  const [work, members, availability] = await Promise.all([
    db
      .select({ userId: tasks.assigneeId, start: workStart, end: workEnd, estimate: tasks.estimateMinutes })
      .from(tasks)
      .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
      .where(
        and(
          eq(tasks.workspaceId, workspaceId),
          eq(tasks.teamId, teamId),
          isNull(tasks.deletedAt),
          notInArray(workflowStates.type, ["completed", "canceled"]),
          or(isNull(workStart), and(lte(workStart, to), gte(workEnd, from))),
        ),
      ),
    db
      .select({
        userId: users.id,
        name: users.name,
        minutes: roadmapWorkingHours.minutes,
        teamUserId: teamMembers.userId,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .leftJoin(
        teamMembers,
        and(
          eq(teamMembers.userId, users.id),
          eq(teamMembers.workspaceId, workspaceId),
          eq(teamMembers.teamId, teamId),
          isNull(teamMembers.deletedAt),
        ),
      )
      .leftJoin(
        roadmapWorkingHours,
        and(eq(roadmapWorkingHours.userId, users.id), eq(roadmapWorkingHours.workspaceId, workspaceId)),
      )
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), isNull(workspaceMembers.deletedAt)))
      .orderBy(asc(users.name), asc(users.id)),
    includeAvailability
      ? db
          .select({ userId: staff.userId, from: workforceAbsences.startOn, to: workforceAbsences.endOn })
          .from(workforceAbsences)
          .innerJoin(
            staff,
            and(
              eq(staff.id, workforceAbsences.staffId),
              eq(staff.workspaceId, workspaceId),
              isNull(staff.deletedAt),
            ),
          )
          .where(and(eq(workforceAbsences.workspaceId, workspaceId), workforceUnavailableIn(from, to)))
      : [],
  ]);

  const needsScheduling = { undated: 0, unassigned: 0, missingEstimate: 0 };
  type ScheduledTask = { start: string; end: string; estimate: number | null };
  const workByUser = new Map<string, ScheduledTask[]>();
  const currentUsers = new Set(members.map((row) => row.userId));
  for (const row of work) {
    if (!row.start) needsScheduling.undated++;
    if (!row.userId || !currentUsers.has(row.userId)) needsScheduling.unassigned++;
    if (row.estimate === null) needsScheduling.missingEstimate++;
    if (!row.userId || !row.start || !row.end) continue;
    const userWork = workByUser.get(row.userId) ?? [];
    userWork.push({ start: row.start, end: row.end, estimate: row.estimate });
    workByUser.set(row.userId, userWork);
  }

  const weeks: { from: string; to: string; monday: string }[] = [];
  for (let day = from; day <= to;) {
    const monday = addDaysToIsoDate(day, -mondayIndex(day));
    const sunday = addDaysToIsoDate(monday, 6);
    const end = isIsoDateInRange(sunday) && sunday < to ? sunday : to;
    weeks.push({ from: day, to: end, monday });
    if (end === to) break;
    day = addDaysToIsoDate(end, 1);
  }

  return {
    weeks,
    needsScheduling,
    includesWorkforceAvailability: includeAvailability,
    people: members
      .filter((row) => row.teamUserId || workByUser.has(row.userId))
      .map(({ userId, name, minutes }) => {
        const unavailable = availability.filter((row) => row.userId === userId);
        const userWork = workByUser.get(userId) ?? [];
        return {
          userId,
          name,
          weeks: weeks.map((week) => {
            let capacity = null;
            if (minutes) {
              capacity = 0;
              for (let day = week.from; day <= week.to; day = addDaysToIsoDate(day, 1)) {
                if (!unavailable.some((row) => row.from <= day && (!row.to || row.to >= day))) {
                  capacity += minutes[mondayIndex(day)]!;
                }
                if (day === week.to) break;
              }
            }
            let assigned = 0;
            let unestimated = 0;
            for (const row of userWork) {
              if (row.start > week.to || row.end < week.from) continue;
              if (row.estimate === null) unestimated++;
              else assigned += assignedMinutes(row.estimate, row.start, row.end, week.from, week.to);
            }
            return { assigned, capacity, unestimated };
          }),
        };
      }),
  };
}

export async function listRoadmapHours(db: Executor, workspaceId: string) {
  return db
    .select({ userId: roadmapWorkingHours.userId, minutes: roadmapWorkingHours.minutes })
    .from(roadmapWorkingHours)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, roadmapWorkingHours.workspaceId),
        eq(workspaceMembers.userId, roadmapWorkingHours.userId),
        isNull(workspaceMembers.deletedAt),
      ),
    )
    .where(eq(roadmapWorkingHours.workspaceId, workspaceId));
}
