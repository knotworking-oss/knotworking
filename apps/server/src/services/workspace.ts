import {
  getLatestCursor,
  labels,
  meetingAttendees,
  meetings,
  projects,
  projectTeams,
  recordChanges,
  taskLabels,
  taskRelations,
  timeEntries,
  teamMembers,
  teams,
  users,
  workflowStates,
  workspaceMembers,
  workspaces,
  type Database,
  type Executor,
} from "@knotworking/db";
import {
  ALL_FACILITIES,
  canSeeFacility,
  hasModuleLevel,
  type FacilityAccess,
  type ModuleAccessMap,
  type ModuleId,
  effectiveCurrency,
  effectiveFinancialYearStartMonth,
  effectiveTimeZone,
  DEFAULT_CLOSED_TASK_WINDOW_DAYS,
  addDaysToIsoDate,
  startOfDayInZone,
  todayInZone,
  type WorkspaceSettings,
  type WorkspaceSettingsUpdateInput,
} from "@knotworking/core";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { ApiError } from "../errors";
import { cycleBootstrap } from "./cycles";
import { listVisibleFacilities } from "./facilities";
import { listDocuments } from "./documents";
import { listInitiatives } from "./roadmap";
import { listProjectMilestones } from "./project-milestones";
import { listProjectSections } from "./project-sections";
import { listTaskRelations } from "./task-relations";
import { listTaskSummaryRows, serializeTask } from "./tasks";
import { listTaskViews } from "./task-views";
import { taskWindowSummary, uuidArrayParam } from "./task-window";
import { forgetWorkspaceTimeZone } from "./time-zone";
import { hasPassword } from "./two-factor";
import { listWorkspaceTimeEntries } from "./time-entries";

export async function listMyWorkspaces(db: Database, userId: string) {
  return db
    .select({
      id: workspaces.id,
      slug: workspaces.slug,
      name: workspaces.name,
      icon: workspaces.icon,
      role: workspaceMembers.role,
      requireTwoFactor: workspaces.requireTwoFactor,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
        isNull(workspaces.deletedAt),
      ),
    )
    .orderBy(asc(workspaces.name));
}

/**
 * Initial sync payload. Everything a client needs to render the workspace and
 * then stay current via `/sync?after=cursor`. Heavy fields (task descriptions,
 * document content) are loaded lazily per entity.
 *
 * The cursor is read *before* the snapshot so any change racing the snapshot is
 * replayed by the next sync (applying an upsert twice is harmless).
 */
export async function bootstrap(
  db: Executor,
  workspaceId: string,
  options: {
    hideEmails?: boolean;
    modules?: ModuleAccessMap;
    /** The viewer's facility scope; without it every facility is included (internal callers, tests). */
    facilities?: FacilityAccess;
    recentTasks?: boolean;
    userId?: string;
  } = {},
) {
  // Modules the viewer can't read (or that are switched off) contribute empty lists, so the
  // response keeps one shape. Without `modules` everything is included (internal callers, tests).
  const can = (id: ModuleId) => !options.modules || hasModuleLevel(options.modules[id], "read");
  const none = Promise.resolve([] as never[]);
  const cursor = await getLatestCursor(db, workspaceId);
  const live = (t: { workspaceId: AnyPgColumn; deletedAt: AnyPgColumn }) =>
    and(eq(t.workspaceId, workspaceId), isNull(t.deletedAt));

  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  const { enabledModules: _enabledModules, ...publicWorkspace } = workspace!;
  const zone = effectiveTimeZone(publicWorkspace.timeZone).timeZone;
  const cutoff =
    options.recentTasks && can("tasks")
      ? startOfDayInZone(
          addDaysToIsoDate(todayInZone(zone), -publicWorkspace.closedTaskWindowDays),
          zone,
        ).toISOString()
      : undefined;
  // Fetch the windowed (or full) task rows once so dependent task_labels, task_relations and
  // time_entries queries key directly on the returned IDs instead of re-evaluating the window
  // subquery across `tasks` and double-fetching `task_labels`.
  const rawTaskRows = can("tasks")
    ? await listTaskSummaryRows(db, workspaceId, { windowCutoff: cutoff })
    : [];
  const recentIds = cutoff ? rawTaskRows.map((row) => row.id) : undefined;
  const recentIdsParam = recentIds && recentIds.length > 0 ? uuidArrayParam(recentIds) : undefined;
  const [
    members,
    teamRows,
    teamMemberRows,
    stateRows,
    labelRows,
    projectRows,
    projectTeamRows,
    taskLabelRows,
    taskRelationRows,
    docRows,
    meetingRows,
    attendeeRows,
    timeEntryRows,
    closedWindow,
    viewRows,
    milestoneRows,
    sectionRows,
    initiativeRows,
    cycleRows,
    facilityRows,
    viewerMembership,
  ] = await Promise.all([
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        avatarUrl: users.avatarUrl,
        role: workspaceMembers.role,
        title: workspaceMembers.title,
        department: workspaceMembers.department,
        reportsToUserId: workspaceMembers.reportsToUserId,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(live(workspaceMembers))
      .orderBy(asc(users.name)),
    db.select().from(teams).where(live(teams)).orderBy(asc(teams.name)),
    db.select().from(teamMembers).where(live(teamMembers)),
    can("tasks")
      ? db.select().from(workflowStates).where(live(workflowStates)).orderBy(asc(workflowStates.sortOrder))
      : none,
    can("tasks") ? db.select().from(labels).where(live(labels)).orderBy(asc(labels.name)) : none,
    can("tasks") ? db.select().from(projects).where(live(projects)).orderBy(asc(projects.sortOrder)) : none,
    can("tasks") ? db.select().from(projectTeams).where(live(projectTeams)) : none,
    can("tasks")
      ? recentIds
        ? recentIdsParam
          ? db
              .select()
              .from(taskLabels)
              .where(and(live(taskLabels), sql`${taskLabels.taskId} = any(${recentIdsParam})`))
          : none
        : db.select().from(taskLabels).where(live(taskLabels))
      : none,
    can("tasks")
      ? recentIds
        ? recentIdsParam
          ? listTaskRelations(
              db,
              workspaceId,
              and(
                sql`${taskRelations.blockingTaskId} = any(${recentIdsParam})`,
                sql`${taskRelations.blockedTaskId} = any(${recentIdsParam})`,
              ),
            )
          : none
        : listTaskRelations(db, workspaceId)
      : none,
    can("docs") ? listDocuments(db, workspaceId) : none,
    can("calendar") ? db.select().from(meetings).where(live(meetings)) : none,
    can("calendar") ? db.select().from(meetingAttendees).where(live(meetingAttendees)) : none,
    can("time")
      ? listWorkspaceTimeEntries(
          db,
          workspaceId,
          recentIds
            ? recentIdsParam
              ? or(sql`${timeEntries.taskId} = any(${recentIdsParam})`, isNull(timeEntries.minutes))
              : isNull(timeEntries.minutes)
            : undefined,
        )
      : none,
    cutoff ? taskWindowSummary(db, workspaceId, cutoff, can("time")) : null,
    can("tasks") ? listTaskViews(db, workspaceId, options.userId, can("cycles")) : none,
    can("tasks") ? listProjectMilestones(db, workspaceId) : none,
    can("tasks") ? listProjectSections(db, workspaceId) : none,
    can("roadmap") ? listInitiatives(db, workspaceId) : none,
    can("tasks") && can("cycles") ? cycleBootstrap(db, workspaceId) : { cycles: [], cycleSettings: [] },
    listVisibleFacilities(db, workspaceId, options.facilities ?? ALL_FACILITIES),
    options.userId
      ? db
          .select({ defaultFacilityId: workspaceMembers.defaultFacilityId })
          .from(workspaceMembers)
          .where(
            and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, options.userId)),
          )
      : [],
  ]);

  const labelMap = new Map<string, string[]>();
  for (const link of taskLabelRows) {
    const list = labelMap.get(link.taskId);
    if (list) list.push(link.labelId);
    else labelMap.set(link.taskId, [link.labelId]);
  }
  const taskRows = rawTaskRows.map((row) =>
    serializeTask(row, labelMap.get(row.id) ?? [], false, can("cycles")),
  );

  // A facility id the viewer can't see never leaves the server, even as a label: the primary
  // facility and a team's label read as unset instead (docs/facilities.md).
  const access = options.facilities ?? ALL_FACILITIES;
  const visibleRef = (id: string | null) => (canSeeFacility(access, id) ? id : null);

  return {
    cursor,
    workspace: withEffectiveZone({
      ...publicWorkspace,
      primaryFacilityId: visibleRef(publicWorkspace.primaryFacilityId),
    }),
    // Guests (outside collaborators) don't get the team's email addresses.
    // Guests get neither the team's email addresses nor its org chart.
    users: options.hideEmails
      ? members.map((m) => ({ ...m, email: "", title: null, department: null, reportsToUserId: null }))
      : members,
    teams: access.all ? teamRows : teamRows.map((t) => ({ ...t, facilityId: visibleRef(t.facilityId) })),
    teamMembers: teamMemberRows,
    workflowStates: stateRows,
    labels: labelRows,
    projects: projectRows,
    projectTeams: projectTeamRows,
    tasks: taskRows,
    ...cycleRows,
    taskViews: viewRows,
    projectMilestones: milestoneRows,
    projectSections: sectionRows,
    initiatives: initiativeRows,
    ...(closedWindow ? { closedWindow } : {}),
    /** Label links with their IDs, so clients can apply `task_label` changes (tasks also carry `labelIds`). */
    taskLabels: taskLabelRows,
    /** Dependencies between visible tasks (`blockingTaskId` blocks `blockedTaskId`). */
    taskRelations: taskRelationRows,
    documents: docRows,
    meetings: meetingRows,
    meetingAttendees: options.hideEmails ? attendeeRows.map((a) => ({ ...a, email: "" })) : attendeeRows,
    /** Logged time and running timers on live tasks (`minutes` is null while a timer runs). */
    timeEntries: timeEntryRows,
    /** The facilities the viewer can see (archived ones included), each with the viewer's `cap`. */
    facilities: facilityRows,
    /**
     * The viewer's own facility scope: `all` (every facility, including ones added later; false for
     * a token narrowed by its allowlist) and where their switcher starts, when it is still visible.
     */
    viewerFacilities: {
      all: (options.facilities ?? ALL_FACILITIES).all,
      defaultFacilityId: visibleDefault(viewerMembership[0]?.defaultFacilityId ?? null, facilityRows),
    },
  };
}

/** A member's default facility, only while it is one of the facilities they can see. */
const visibleDefault = (id: string | null, visible: readonly { id: string }[]) =>
  id && visible.some((f) => f.id === id) ? id : null;

/** Whether the user still has a live membership in a live workspace (used to keep `/events` streams honest). */
export async function hasWorkspaceAccess(db: Database, workspaceId: string, userId: string) {
  const [row] = await db
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
        isNull(workspaces.deletedAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * A workspace row with the zone actually in effect, plus `timeZoneInvalid` when the stored one was
 * refused (the settings page then asks an admin to pick a proper zone).
 */
function withEffectiveZone<T extends { timeZone: string; currency: string; financialYearStartMonth: number }>(
  row: T,
) {
  const { timeZone, invalid } = effectiveTimeZone(row.timeZone);
  return {
    ...row,
    timeZone,
    timeZoneInvalid: invalid,
    currency: effectiveCurrency(row.currency),
    financialYearStartMonth: effectiveFinancialYearStartMonth(row.financialYearStartMonth),
  };
}

/**
 * The workspace's general settings (every member and token may read them): the zone in effect and
 * whether the stored one was invalid and replaced by the default.
 */
export async function getWorkspaceSettings(
  db: Executor,
  workspaceId: string,
): Promise<WorkspaceSettings & { timeZoneInvalid: boolean }> {
  const [row] = await db
    .select({
      timeZone: workspaces.timeZone,
      currency: workspaces.currency,
      financialYearStartMonth: workspaces.financialYearStartMonth,
      closedTaskWindowDays: workspaces.closedTaskWindowDays,
      requireTwoFactor: workspaces.requireTwoFactor,
      assistantRetentionMonths: workspaces.assistantRetentionMonths,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  const { timeZone, invalid } = effectiveTimeZone(row?.timeZone);
  return {
    timeZone,
    timeZoneInvalid: invalid,
    currency: effectiveCurrency(row?.currency),
    financialYearStartMonth: effectiveFinancialYearStartMonth(row?.financialYearStartMonth),
    closedTaskWindowDays: row?.closedTaskWindowDays ?? DEFAULT_CLOSED_TASK_WINDOW_DAYS,
    requireTwoFactor: row?.requireTwoFactor ?? false,
    assistantRetentionMonths: row?.assistantRetentionMonths ?? null,
  };
}

/**
 * Owners and admins change the workspace's general settings. Synced as a `workspace` change.
 * Requiring two-factor sign-in needs the person turning it on to have it on themselves if they sign
 * in with a password, so nobody locks themselves out of the workspace they are configuring. An
 * account with no password (OAuth only) is exempt from the requirement, so it may turn it on.
 */
export async function updateWorkspaceSettings(
  db: Database,
  workspaceId: string,
  actorId: string,
  patch: WorkspaceSettingsUpdateInput,
): Promise<WorkspaceSettings & { timeZoneInvalid: boolean }> {
  return db.transaction(async (tx) => {
    if (patch.requireTwoFactor) {
      const [actor] = await tx
        .select({ twoFactorEnabled: users.twoFactorEnabled })
        .from(users)
        .where(eq(users.id, actorId));
      if (!actor?.twoFactorEnabled && (await hasPassword(tx, actorId))) {
        throw new ApiError(
          409,
          "two_factor_not_enabled",
          "Turn on two-factor authentication for your own account before requiring it for members",
        );
      }
    }
    const [row] = await tx
      .update(workspaces)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(workspaces.id, workspaceId))
      .returning();
    const { enabledModules: _enabledModules, ...publicWorkspace } = row!;
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "workspace", entityId: workspaceId, action: "upsert", data: publicWorkspace },
    ]);
    forgetWorkspaceTimeZone(workspaceId);
    return {
      timeZone: row!.timeZone,
      timeZoneInvalid: false,
      currency: effectiveCurrency(row!.currency),
      financialYearStartMonth: effectiveFinancialYearStartMonth(row!.financialYearStartMonth),
      closedTaskWindowDays: row!.closedTaskWindowDays,
      requireTwoFactor: row!.requireTwoFactor,
      assistantRetentionMonths: row!.assistantRetentionMonths,
    };
  });
}
