import {
  addDaysToIsoDate,
  closedTaskStateTypes,
  cyclePointOptions,
  cycleState,
  cycleVelocityKey,
  hasTeamFeature,
  startOfDayInZone,
  todayInZone,
  type cycleSettingsSchema,
  type cycleTaskPatchSchema,
  type ModuleId,
} from "@knotworking/core";
import {
  cycleSettings,
  cycleTaskEvents,
  cycles,
  lockWorkspaceLog,
  recordChanges,
  tasks,
  teams,
  workflowStates,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  exists,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import { ApiError, badRequest, notFound } from "../errors";
import { recordTaskActivity } from "./task-activity";
import { workspaceTimeZone } from "./time-zone";
import { getActiveWorkspaceModules } from "./workspace-modules";

type Cycle = typeof cycles.$inferSelect;
type Settings = z.infer<typeof cycleSettingsSchema>;
type TaskPatch = z.infer<typeof cycleTaskPatchSchema>;
type Changes = Parameters<typeof recordChanges>[3];

const DAY_MS = 86_400_000;
const closedStates = [...closedTaskStateTypes];

export const cycleTeamEnabled = (team: typeof teams.$inferSelect) =>
  !team.deletedAt && hasTeamFeature(team, "cycles");

async function cycleTeam(db: Executor, workspaceId: string, teamId: string) {
  const [team] = await db
    .select()
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.id, teamId)));
  if (!team || !cycleTeamEnabled(team)) throw notFound("Team with cycles enabled");
  return team;
}

const cycleData = ({ activeSlot: _activeSlot, rolledOverAt: _rolledOverAt, ...row }: Cycle) => row;

const cycleScope = (workspaceId: string, teamId: string) =>
  and(eq(cycles.workspaceId, workspaceId), eq(cycles.teamId, teamId));

export async function cycleTeamChanges(
  db: Executor,
  workspaceId: string,
  teamId: string,
  enabled: boolean,
): Promise<Changes> {
  const rows = await db.select().from(cycles).where(cycleScope(workspaceId, teamId));
  const [settings] = await db.select().from(cycleSettings).where(eq(cycleSettings.id, teamId));
  return [
    ...rows.map((row) =>
      enabled
        ? { entity: "cycle" as const, entityId: row.id, action: "upsert" as const, data: cycleData(row) }
        : { entity: "cycle" as const, entityId: row.id, action: "delete" as const },
    ),
    ...(settings
      ? [
          enabled
            ? {
                entity: "cycle_settings" as const,
                entityId: teamId,
                action: "upsert" as const,
                data: settings,
              }
            : { entity: "cycle_settings" as const, entityId: teamId, action: "delete" as const },
        ]
      : []),
  ];
}

export async function cycleBootstrap(db: Executor, workspaceId: string) {
  const enabled = and(
    eq(teams.workspaceId, workspaceId),
    isNull(teams.deletedAt),
    sql`${teams.features} ? 'cycles'`,
  );
  const [rows, settings] = await Promise.all([
    db.select({ row: cycles }).from(cycles).innerJoin(teams, eq(teams.id, cycles.teamId)).where(enabled),
    db
      .select({ row: cycleSettings })
      .from(cycleSettings)
      .innerJoin(teams, eq(teams.id, cycleSettings.id))
      .where(enabled),
  ]);
  return { cycles: rows.map(({ row }) => cycleData(row)), cycleSettings: settings.map(({ row }) => row) };
}

/** Maintain the current and next cycle under the same lock used by task writes. */
async function reconcileTeam(
  tx: Transaction,
  team: typeof teams.$inferSelect,
  settings: Settings,
  today: string,
  now: Date,
  actorId: string | null,
) {
  if (!cycleTeamEnabled(team)) return;
  const scope = cycleScope(team.workspaceId, team.id);
  const [latest] = await tx.select().from(cycles).where(scope).orderBy(desc(cycles.number)).limit(1);
  const changes: Changes = [];
  let nextNumber = (latest?.number ?? 0) + 1;
  let start = latest?.endsOn ?? today;
  // Keep the cadence aligned after downtime without creating empty historical cycles.
  if (start < today) {
    const elapsed = (Date.parse(today) - Date.parse(start)) / DAY_MS;
    start = addDaysToIsoDate(start, Math.floor(elapsed / settings.cadenceDays) * settings.cadenceDays);
  }
  if (start <= today || !latest) {
    const [row] = await tx
      .insert(cycles)
      .values({
        workspaceId: team.workspaceId,
        teamId: team.id,
        number: nextNumber,
        name: `Cycle ${nextNumber}`,
        startsOn: start,
        endsOn: addDaysToIsoDate(start, settings.cadenceDays),
        estimateScale: hasTeamFeature(team, "estimates") ? settings.estimateScale : "minutes",
      })
      .returning();
    changes.push({ entity: "cycle", entityId: row!.id, action: "upsert", data: cycleData(row!) });
    start = row!.endsOn;
    nextNumber++;
  }
  const [existingNext] = await tx
    .select({ id: cycles.id })
    .from(cycles)
    .where(and(scope, gt(cycles.startsOn, today)))
    .limit(1);
  if (!existingNext) {
    const [row] = await tx
      .insert(cycles)
      .values({
        workspaceId: team.workspaceId,
        teamId: team.id,
        number: nextNumber,
        name: `Cycle ${nextNumber}`,
        startsOn: start,
        endsOn: addDaysToIsoDate(start, settings.cadenceDays),
        estimateScale: hasTeamFeature(team, "estimates") ? settings.estimateScale : "minutes",
      })
      .returning();
    changes.push({ entity: "cycle", entityId: row!.id, action: "upsert", data: cycleData(row!) });
  }

  const [active] = await tx
    .select()
    .from(cycles)
    .where(and(scope, lte(cycles.startsOn, today), gt(cycles.endsOn, today)));
  if (active) {
    await tx
      .update(cycles)
      .set({ activeSlot: false })
      .where(and(scope, eq(cycles.activeSlot, true), ne(cycles.id, active.id)));
    if (!active.activeSlot) await tx.update(cycles).set({ activeSlot: true }).where(eq(cycles.id, active.id));
    // Reopened work can become eligible after the original rollover.
    const openCycleTasks = tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
      .where(
        and(
          eq(tasks.cycleId, cycles.id),
          isNull(tasks.deletedAt),
          notInArray(workflowStates.type, closedStates),
        ),
      );
    const overdue = await tx
      .select()
      .from(cycles)
      .where(and(scope, lte(cycles.endsOn, today), or(isNull(cycles.rolledOverAt), exists(openCycleTasks))));
    for (const cycle of overdue) {
      const openTasks = tx
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
        .where(
          and(
            eq(tasks.cycleId, cycle.id),
            isNull(tasks.deletedAt),
            notInArray(workflowStates.type, closedStates),
          ),
        );
      const moved = await tx
        .update(tasks)
        .set({ cycleId: active.id, updatedAt: now })
        .where(inArray(tasks.id, openTasks))
        .returning();
      for (let offset = 0; offset < moved.length; offset += 500) {
        const batch = moved.slice(offset, offset + 500);
        await recordTaskActivity(
          tx,
          team.workspaceId,
          batch.map((task) => task.id),
          null,
          "internal",
          {
            kind: "cycle_changed",
            from: cycle.id,
            to: active.id,
            rollover: true,
          },
        );
        await recordChanges(
          tx,
          team.workspaceId,
          null,
          batch.map((task) => ({
            entity: "task",
            entityId: task.id,
            action: "upsert",
            data: task,
          })),
        );
      }
      await tx.update(cycles).set({ rolledOverAt: now }).where(eq(cycles.id, cycle.id));
    }
  }
  if (changes.length) await recordChanges(tx, team.workspaceId, actorId, changes);
}

export async function setCycleSettings(
  db: Database,
  workspaceId: string,
  teamId: string,
  actorId: string,
  input: Settings,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const team = await cycleTeam(tx, workspaceId, teamId);
    const now = new Date();
    const zone = await workspaceTimeZone(tx, workspaceId);
    const [row] = await tx
      .insert(cycleSettings)
      .values({ id: teamId, workspaceId, ...input })
      .onConflictDoUpdate({ target: cycleSettings.id, set: input })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "cycle_settings", entityId: teamId, action: "upsert", data: row },
    ]);
    await reconcileTeam(tx, team, input, todayInZone(zone, now), now, actorId);
    return row!;
  });
}

export async function patchCycleTask(
  db: Database,
  workspaceId: string,
  teamId: string,
  taskId: string,
  actorId: string,
  input: TaskPatch,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const team = await cycleTeam(tx, workspaceId, teamId);
    const [task] = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.workspaceId, workspaceId),
          eq(tasks.teamId, teamId),
          isNull(tasks.deletedAt),
        ),
      );
    if (!task) throw notFound("Task");
    const cycleId = input.cycleId === undefined ? task.cycleId : input.cycleId;
    const points = input.estimatePoints === undefined ? task.estimatePoints : input.estimatePoints;
    const projection = { id: task.id, cycleId, estimatePoints: points };
    if (cycleId === task.cycleId && points === task.estimatePoints) return projection;
    if (input.cycleId !== undefined && input.expectedCycleId !== task.cycleId)
      throw new ApiError(
        409,
        "cycle_membership_changed",
        "This task's cycle changed. Refresh and try again.",
      );

    const [settings] = await tx.select().from(cycleSettings).where(eq(cycleSettings.id, teamId));
    if (!settings) throw badRequest("Configure this team's cadence first");
    const today = todayInZone(await workspaceTimeZone(tx, workspaceId));
    const ids = [...new Set([cycleId, task.cycleId].filter((id): id is string => id !== null))];
    const related = ids.length
      ? await tx
          .select()
          .from(cycles)
          .where(and(cycleScope(workspaceId, teamId), inArray(cycles.id, ids)))
      : [];
    if (related.length !== ids.length) throw notFound("Cycle");
    if (related.some((cycle) => cycleState(cycle, today) === "closed"))
      throw badRequest("Closed cycles cannot be edited");
    if (cycleId !== task.cycleId && (task.completedAt || task.canceledAt))
      throw badRequest("Only open tasks can change cycles");
    const scale = related.find((cycle) => cycle.id === cycleId)?.estimateScale ?? settings.estimateScale;
    if (
      input.estimatePoints !== undefined &&
      (!hasTeamFeature(team, "estimates") ||
        (points !== null &&
          (scale === "minutes" || !(cyclePointOptions[scale] as readonly number[]).includes(points))))
    )
      throw badRequest("Choose an estimate from this team's scale");

    const [row] = await tx
      .update(tasks)
      .set({ cycleId, estimatePoints: points, updatedAt: new Date() })
      .where(eq(tasks.id, taskId))
      .returning();
    if (cycleId !== task.cycleId)
      await recordTaskActivity(tx, workspaceId, [taskId], actorId, "session", {
        kind: "cycle_changed",
        from: task.cycleId,
        to: cycleId,
        rollover: false,
      });
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "task", entityId: taskId, action: "upsert", data: row },
    ]);
    return projection;
  });
}

export async function sweepCycles(db: Database, available: readonly ModuleId[], now = new Date()) {
  const rows = await db
    .select()
    .from(cycleSettings)
    .orderBy(asc(cycleSettings.workspaceId), asc(cycleSettings.id));
  for (const settings of rows) {
    await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, settings.workspaceId);
      if (!(await getActiveWorkspaceModules(tx, settings.workspaceId, available)).includes("cycles")) return;
      const [team] = await tx.select().from(teams).where(eq(teams.id, settings.id));
      const [currentSettings] = await tx
        .select()
        .from(cycleSettings)
        .where(eq(cycleSettings.id, settings.id));
      if (!team || !currentSettings || !cycleTeamEnabled(team)) return;
      const zone = await workspaceTimeZone(tx, settings.workspaceId);
      await reconcileTeam(tx, team, currentSettings, todayInZone(zone, now), now, null);
    });
  }
}

export async function listCycleReports(
  db: Executor,
  workspaceId: string,
  teamId: string,
  options: { before?: number; limit: number },
  now = new Date(),
) {
  await cycleTeam(db, workspaceId, teamId);
  const zone = await workspaceTimeZone(db, workspaceId);
  const today = todayInZone(zone, now);
  const scope = cycleScope(workspaceId, teamId);
  const rows = await db
    .select()
    .from(cycles)
    .where(and(scope, options.before === undefined ? undefined : lt(cycles.number, options.before)))
    .orderBy(desc(cycles.number))
    .limit(options.limit + 1);
  const page = rows.slice(0, options.limit);
  const history = await db
    .select()
    .from(cycles)
    .where(and(scope, lte(cycles.endsOn, today)))
    .orderBy(desc(cycles.number))
    .limit(5);
  const sources = new Map([...page, ...history].map((row) => [row.id, row]));
  const computed = new Map(
    await Promise.all(
      [...sources.values()].map(
        async (cycle) => [cycle.id, await cycleReport(db, cycle, zone, now)] as const,
      ),
    ),
  );
  const reports = page.map((cycle) => computed.get(cycle.id)!);
  const recent = history.map((cycle) => computed.get(cycle.id)!);
  const velocity = Object.fromEntries(
    [...new Set(recent.map(cycleVelocityKey))].map((key) => {
      const comparable = recent.filter((row) => cycleVelocityKey(row) === key && row.estimatedCount > 0);
      return [
        key,
        comparable.length
          ? {
              average: comparable.reduce((sum, row) => sum + row.completed, 0) / comparable.length,
              sample: comparable.length,
            }
          : null,
      ];
    }),
  );
  return { reports, velocity, nextCursor: rows.length > options.limit ? page.at(-1)!.number : null };
}

async function cycleReport(db: Executor, cycle: Cycle, zone: string, now: Date) {
  const today = todayInZone(zone, now);
  const start = startOfDayInZone(cycle.startsOn, zone);
  const end = startOfDayInZone(cycle.endsOn, zone);
  const cutoff = end < now ? end : now;
  const events = await db
    .select()
    .from(cycleTaskEvents)
    .where(and(eq(cycleTaskEvents.cycleId, cycle.id), lt(cycleTaskEvents.happenedAt, cutoff)))
    .orderBy(asc(cycleTaskEvents.happenedAt), asc(cycleTaskEvents.sequence));
  type Event = (typeof events)[number];
  const membership = new Map<string, Event>();
  const burndown: { day: string; remaining: number }[] = [];
  const weight = (event: Event) => {
    if (cycle.estimateScale === "minutes") return event.estimateMinutes;
    const points = event.estimatePoints;
    return points !== null && (cyclePointOptions[cycle.estimateScale] as readonly number[]).includes(points)
      ? points
      : null;
  };
  let index = 0;
  let remaining = 0;
  function advance(boundary: Date) {
    while (index < events.length && events[index]!.happenedAt < boundary) {
      const event = events[index++]!;
      const previous = membership.get(event.taskId);
      if (previous && !previous.completedAt && !previous.canceledAt) remaining -= weight(previous) ?? 0;
      if (event.present) {
        membership.set(event.taskId, event);
        if (!event.completedAt && !event.canceledAt) remaining += weight(event) ?? 0;
      } else {
        membership.delete(event.taskId);
      }
    }
  }
  for (let day = cycle.startsOn; day < cycle.endsOn && day <= today; day = addDaysToIsoDate(day, 1)) {
    const boundary = startOfDayInZone(addDaysToIsoDate(day, 1), zone);
    advance(boundary < cutoff ? boundary : cutoff);
    burndown.push({ day, remaining });
  }
  advance(cutoff);
  const planned = [...membership.values()];
  const completed = planned.filter(
    (event) => event.completedAt && event.completedAt >= start && event.completedAt < cutoff,
  );
  return {
    id: cycle.id,
    number: cycle.number,
    name: cycle.name,
    startsOn: cycle.startsOn,
    endsOn: cycle.endsOn,
    state: cycleState(cycle, today),
    estimateScale: cycle.estimateScale,
    planned: planned.reduce((sum, event) => sum + (weight(event) ?? 0), 0),
    completed: completed.reduce((sum, event) => sum + (weight(event) ?? 0), 0),
    plannedCount: planned.length,
    completedCount: completed.length,
    estimatedCount: planned.filter((event) => weight(event) !== null).length,
    burndown,
  };
}

export function startCycleSweep(db: Database, available: readonly ModuleId[]) {
  let running: Promise<void> | undefined;
  function tick() {
    running ??= sweepCycles(db, available)
      .catch((error) => console.error("[cycles] sweep failed", error))
      .finally(() => {
        running = undefined;
      });
  }
  const first = setTimeout(tick, 10_000);
  const timer = setInterval(tick, 60_000);
  return async () => {
    clearTimeout(first);
    clearInterval(timer);
    await running;
  };
}
