import {
  hasModuleLevel,
  RECRUITMENT_ANONYMISED_NAME,
  recruitmentCanSeeCandidates,
  recruitmentDefaultStages,
  recruitmentFeedbackVisible,
  recruitmentHiringTeam,
  recruitmentOfferIsLive,
  recruitmentOfferTransitions,
  recruitmentOpeningAcceptsApplications,
  type ModuleAccessMap,
  type ModuleId,
  type RecruitmentApplicationCreateInput,
  type RecruitmentApplicationListQuery,
  type RecruitmentApplicationMoveInput,
  type RecruitmentApplicationRejectInput,
  type RecruitmentApplicationStateInput,
  type RecruitmentApplicationStatus,
  type RecruitmentCandidateCreateInput,
  type RecruitmentCandidateListQuery,
  type RecruitmentCandidateUpdateInput,
  type RecruitmentEventKind,
  type RecruitmentFeedbackInput,
  type RecruitmentHireInput,
  type RecruitmentInterviewCreateInput,
  type RecruitmentInterviewListQuery,
  type RecruitmentInterviewUpdateInput,
  type RecruitmentOfferCreateInput,
  type RecruitmentOfferUpdateInput,
  type RecruitmentOpeningCreateInput,
  type RecruitmentOpeningListQuery,
  type RecruitmentOpeningStagesInput,
  type RecruitmentOpeningStatus,
  type RecruitmentOpeningUpdateInput,
  type RecruitmentSettingsUpdateInput,
} from "@knotworking/core";
import {
  lockWorkspaceLog,
  meetings,
  recordChanges,
  recruitmentApplicationEvents,
  recruitmentApplications,
  recruitmentCandidates,
  recruitmentInterviewFeedback,
  recruitmentInterviews,
  recruitmentOffers,
  recruitmentOpenings,
  recruitmentOpeningStages,
  recruitmentSettings,
  users,
  workspaceMembers,
  type ChangeInput,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { eraseCandidateFiles } from "./attachment-deletions";
import { monthsBefore } from "./retention-dates";
import {
  insertNotifications,
  memberAccess,
  type NotificationDraft,
  type NotificationRow,
  type NotifiedCallback,
} from "./notifications";
import { insertStaff } from "./ports/people";

/**
 * Recruitment module (`recruitment`): openings and their pipelines, candidates, applications,
 * interviews with blind feedback, offers, and hiring into People. See docs/recruitment.md.
 *
 * - **Who sees candidates.** Openings are visible to every reader. Everything about a candidate
 *   (the candidate, applications, history, interviews, feedback, offers, files) only to `manage`
 *   members and to `write` members on an opening's hiring team, for that opening's candidates.
 *   Every check joins through the opening (`openingScope`), the future facility anchor. A record
 *   outside the caller's scope is a 404.
 * - **Who changes what.** `manage`: settings, openings and their stages, offers, hiring, anonymising.
 *   Hiring team `write` members: candidates and applications on their openings, moving, rejecting,
 *   withdrawing, reopening and interviews. Interviewers are hiring team members with `write`.
 * - **Feedback is blind.** An interviewer sees no one else's feedback on an interview until they
 *   have submitted their own; submitted feedback is final.
 * - **Sync.** Openings and settings carry no candidate data. Applications carry ids, stage and
 *   status, plus the hiring team at write time so `redactChanges` can keep them to the team and
 *   managers. Candidates carry only their id and revision (managers only). Interviews, feedback
 *   and offers aren't in the log: their changes advance the application.
 * - **Retention.** `anonymiseExpiredCandidates` (from the privacy maintenance worker, independent of
 *   notifications and of whether the module is on) erases candidates whose applications all closed
 *   (rejected or withdrawn) longer ago than the workspace's setting.
 * - **Every write** takes the workspace's sync-log lock (`lockWorkspaceLog`) and checks the revision
 *   the caller saw where it names one.
 */

type OpeningRow = typeof recruitmentOpenings.$inferSelect;
type StageRow = typeof recruitmentOpeningStages.$inferSelect;
type CandidateRow = typeof recruitmentCandidates.$inferSelect;
type ApplicationRow = typeof recruitmentApplications.$inferSelect;
type InterviewRow = typeof recruitmentInterviews.$inferSelect;
type OfferRow = typeof recruitmentOffers.$inferSelect;

/** The caller: who they are and their recruitment level. */
export interface RecruitmentViewer {
  id: string;
  canWrite: boolean;
  canManage: boolean;
}

export const recruitmentViewer = (id: string, level: ModuleAccessMap[ModuleId]): RecruitmentViewer => ({
  id,
  canWrite: hasModuleLevel(level, "write"),
  canManage: hasModuleLevel(level, "manage"),
});

// ─── Sync ────────────────────────────────────────────────────────────────────

const openingChange = (row: OpeningRow): ChangeInput => ({
  entity: "recruitment_opening",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    title: row.title,
    department: row.department,
    location: row.location,
    employmentType: row.employmentType,
    hiringManagerId: row.hiringManagerId,
    hiringTeamIds: row.hiringTeamIds,
    headcount: row.headcount,
    status: row.status,
    revision: row.revision,
    updatedAt: row.updatedAt,
  },
});

/** `team` lets the sync filter keep the entry to the opening's hiring team and managers. */
const applicationChange = (row: ApplicationRow, opening: OpeningRow): ChangeInput => ({
  entity: "recruitment_application",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    openingId: row.openingId,
    candidateId: row.candidateId,
    stageId: row.stageId,
    status: row.status,
    revision: row.revision,
    updatedAt: row.updatedAt,
    team: recruitmentHiringTeam(opening),
  },
});

/** Only the id and revision: the candidate's details are read through the API. */
export const recruitmentCandidateChange = (row: Pick<CandidateRow, "id" | "revision">): ChangeInput => ({
  entity: "recruitment_candidate",
  entityId: row.id,
  action: "upsert",
  data: { id: row.id, revision: row.revision },
});

const settingsChange = (row: typeof recruitmentSettings.$inferSelect): ChangeInput => ({
  entity: "recruitment_settings",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    stageTemplate: row.stageTemplate,
    rejectedRetentionMonths: row.rejectedRetentionMonths,
    revision: row.revision,
  },
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const like = (q: string) => `%${q.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;

const changed = (what: string) =>
  new ApiError(409, "recruitment_changed", `This ${what} changed since you opened it; reload and try again`);

function checkRevision(expected: number | undefined, row: { revision: number }, what: string) {
  if (expected !== undefined && expected !== row.revision) throw changed(what);
}

/**
 * The SQL condition for openings whose candidates the viewer may see: all for managers, the
 * openings whose hiring team they're on for writers, none otherwise.
 */
function openingScope(viewer: RecruitmentViewer): SQL | undefined {
  if (viewer.canManage) return undefined;
  if (!viewer.canWrite) return sql`false`;
  return or(
    eq(recruitmentOpenings.hiringManagerId, viewer.id),
    sql`${viewer.id}::uuid = any(${recruitmentOpenings.hiringTeamIds})`,
  );
}

/** Candidates the viewer may see: managers all, writers those with an application on their openings. */
export function candidateScope(viewer: RecruitmentViewer): SQL | undefined {
  if (viewer.canManage) return undefined;
  if (!viewer.canWrite) return sql`false`;
  return sql`exists (
    select 1 from ${recruitmentApplications}
    join ${recruitmentOpenings} on ${recruitmentOpenings.id} = ${recruitmentApplications.openingId}
    where ${recruitmentApplications.candidateId} = ${recruitmentCandidates.id}
      and ${recruitmentApplications.deletedAt} is null
      and ${openingScope(viewer)}
  )`;
}

const restricted = () =>
  new ApiError(
    403,
    "recruitment_restricted",
    "Only recruitment managers and the opening's hiring team (with write access) can see its candidates",
  );

async function userNames(db: Executor, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ id: users.id, name: users.name })
    .from(users)
    .where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function assertMembers(db: Executor, workspaceId: string, ids: string[], what: string) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        inArray(workspaceMembers.userId, wanted),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (rows.length !== wanted.length) throw badRequest(`${what} must be members of this workspace`);
}

const candidateName = (c: Pick<CandidateRow, "firstName" | "lastName">) => `${c.firstName} ${c.lastName}`;

// ─── Settings ────────────────────────────────────────────────────────────────

async function settingsRow(db: Executor, workspaceId: string) {
  const [row] = await db
    .select()
    .from(recruitmentSettings)
    .where(and(eq(recruitmentSettings.workspaceId, workspaceId), isNull(recruitmentSettings.deletedAt)));
  return row ?? null;
}

export async function getRecruitmentSettings(db: Executor, workspaceId: string) {
  const row = await settingsRow(db, workspaceId);
  return {
    stageTemplate: row?.stageTemplate ?? recruitmentDefaultStages.map((s) => ({ ...s })),
    rejectedRetentionMonths: row?.rejectedRetentionMonths ?? null,
    revision: row?.revision ?? 0,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function updateRecruitmentSettings(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: RecruitmentSettingsUpdateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await settingsRow(tx, workspaceId);
    const { expectedRevision, ...patch } = input;
    if (expectedRevision !== undefined && expectedRevision !== (current?.revision ?? 0))
      throw changed("setting");
    let row: typeof recruitmentSettings.$inferSelect;
    if (current) {
      [row] = (await tx
        .update(recruitmentSettings)
        .set({ ...patch, revision: current.revision + 1 })
        .where(eq(recruitmentSettings.id, current.id))
        .returning()) as [typeof recruitmentSettings.$inferSelect];
    } else {
      [row] = (await tx
        .insert(recruitmentSettings)
        .values({
          workspaceId,
          stageTemplate: patch.stageTemplate ?? recruitmentDefaultStages.map((s) => ({ ...s })),
          rejectedRetentionMonths: patch.rejectedRetentionMonths ?? null,
        })
        .returning()) as [typeof recruitmentSettings.$inferSelect];
    }
    await recordChanges(tx, workspaceId, actorId, [settingsChange(row)]);
    return getRecruitmentSettings(tx, workspaceId);
  });
}

// ─── Openings ────────────────────────────────────────────────────────────────

async function findOpening(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(recruitmentOpenings)
    .where(
      and(
        eq(recruitmentOpenings.id, id),
        eq(recruitmentOpenings.workspaceId, workspaceId),
        isNull(recruitmentOpenings.deletedAt),
      ),
    );
  if (!row) throw notFound("Opening");
  return row;
}

async function openingStages(db: Executor, openingIds: string[]) {
  if (openingIds.length === 0) return [] as StageRow[];
  return db
    .select()
    .from(recruitmentOpeningStages)
    .where(
      and(
        inArray(recruitmentOpeningStages.openingId, openingIds),
        isNull(recruitmentOpeningStages.deletedAt),
      ),
    )
    .orderBy(asc(recruitmentOpeningStages.openingId), asc(recruitmentOpeningStages.position));
}

const serializeStage = (s: StageRow) => ({ id: s.id, name: s.name, kind: s.kind, position: s.position });

/**
 * Openings as every reader may see them: details, stages, and the number of applications per
 * stage (counts only), plus whether the viewer may see the candidates.
 */
async function describeOpenings(db: Executor, rows: OpeningRow[], viewer: RecruitmentViewer) {
  const ids = rows.map((r) => r.id);
  const stages = await openingStages(db, ids);
  const counts = ids.length
    ? await db
        .select({
          openingId: recruitmentApplications.openingId,
          stageId: recruitmentApplications.stageId,
          status: recruitmentApplications.status,
          n: count(),
        })
        .from(recruitmentApplications)
        .where(
          and(inArray(recruitmentApplications.openingId, ids), isNull(recruitmentApplications.deletedAt)),
        )
        .groupBy(
          recruitmentApplications.openingId,
          recruitmentApplications.stageId,
          recruitmentApplications.status,
        )
    : [];
  const names = await userNames(
    db,
    rows.flatMap((r) => [r.hiringManagerId, ...r.hiringTeamIds]),
  );
  return rows.map(({ workspaceId: _ws, deletedAt: _d, ...row }) => {
    const mine = counts.filter((c) => c.openingId === row.id);
    const active = (stageId: string) =>
      mine.filter((c) => c.stageId === stageId && c.status === "active").reduce((n, c) => n + Number(c.n), 0);
    const byStatus = (status: RecruitmentApplicationStatus) =>
      mine.filter((c) => c.status === status).reduce((n, c) => n + Number(c.n), 0);
    return {
      ...row,
      hiringManagerName: row.hiringManagerId ? (names.get(row.hiringManagerId) ?? null) : null,
      hiringTeam: recruitmentHiringTeam(row).map((id) => ({ id, name: names.get(id) ?? null })),
      stages: stages
        .filter((s) => s.openingId === row.id)
        .map((s) => ({
          ...serializeStage(s),
          activeCount: s.kind === "hired" ? byStatus("hired") : active(s.id),
        })),
      counts: {
        active: byStatus("active"),
        rejected: byStatus("rejected"),
        withdrawn: byStatus("withdrawn"),
        hired: byStatus("hired"),
      },
      canSeeCandidates: recruitmentCanSeeCandidates(viewer, row),
    };
  });
}

export async function listOpenings(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  query: RecruitmentOpeningListQuery,
) {
  const where = and(
    eq(recruitmentOpenings.workspaceId, workspaceId),
    isNull(recruitmentOpenings.deletedAt),
    query.status === "all"
      ? undefined
      : query.status === "live"
        ? ne(recruitmentOpenings.status, "closed")
        : eq(recruitmentOpenings.status, query.status),
    query.q
      ? or(
          sql`${recruitmentOpenings.title} ilike ${like(query.q)} escape '!'`,
          sql`${recruitmentOpenings.department} ilike ${like(query.q)} escape '!'`,
          sql`${recruitmentOpenings.location} ilike ${like(query.q)} escape '!'`,
        )
      : undefined,
    query.mine
      ? or(
          eq(recruitmentOpenings.hiringManagerId, viewer.id),
          sql`${viewer.id}::uuid = any(${recruitmentOpenings.hiringTeamIds})`,
        )
      : undefined,
  );
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(recruitmentOpenings)
      .where(where)
      .orderBy(desc(recruitmentOpenings.updatedAt), asc(recruitmentOpenings.id))
      .limit(query.limit)
      .offset(query.offset),
    db.select({ n: count() }).from(recruitmentOpenings).where(where),
  ]);
  return { openings: await describeOpenings(db, rows, viewer), total: Number(total?.n ?? 0) };
}

export async function getOpening(db: Executor, workspaceId: string, viewer: RecruitmentViewer, id: string) {
  const row = await findOpening(db, workspaceId, id);
  return (await describeOpenings(db, [row], viewer))[0]!;
}

export async function createOpening(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  input: RecruitmentOpeningCreateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const team = [...new Set(input.hiringTeamIds)].filter((id) => id !== input.hiringManagerId);
    await assertMembers(
      tx,
      workspaceId,
      [...(input.hiringManagerId ? [input.hiringManagerId] : []), ...team],
      "The hiring team",
    );
    const now = new Date();
    const [row] = await tx
      .insert(recruitmentOpenings)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        title: input.title,
        department: input.department ?? null,
        location: input.location ?? null,
        employmentType: input.employmentType,
        hiringManagerId: input.hiringManagerId ?? null,
        hiringTeamIds: team,
        headcount: input.headcount,
        status: input.status,
        description: input.description ?? null,
        openedAt: input.status === "open" ? now : null,
        createdBy: viewer.id,
      })
      .returning();
    const { stageTemplate } = await getRecruitmentSettings(tx, workspaceId);
    await tx.insert(recruitmentOpeningStages).values(
      stageTemplate.map((s, position) => ({
        workspaceId,
        openingId: row!.id,
        name: s.name,
        kind: s.kind,
        position,
      })),
    );
    await recordChanges(tx, workspaceId, viewer.id, [openingChange(row!)]);
    return getOpening(tx, workspaceId, viewer, row!.id);
  });
}

/** Applications of an opening, for advancing their sync entries when the opening changes. */
async function openingApplications(tx: Executor, openingId: string) {
  return tx
    .select()
    .from(recruitmentApplications)
    .where(and(eq(recruitmentApplications.openingId, openingId), isNull(recruitmentApplications.deletedAt)));
}

export async function updateOpening(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentOpeningUpdateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findOpening(tx, workspaceId, id);
    const { expectedRevision, ...patch } = input;
    checkRevision(expectedRevision, row, "opening");
    const managerId = patch.hiringManagerId !== undefined ? patch.hiringManagerId : row.hiringManagerId;
    const team =
      patch.hiringTeamIds !== undefined || patch.hiringManagerId !== undefined
        ? [...new Set(patch.hiringTeamIds ?? row.hiringTeamIds)].filter((m) => m !== managerId)
        : row.hiringTeamIds;
    if (patch.hiringTeamIds !== undefined || patch.hiringManagerId !== undefined)
      await assertMembers(tx, workspaceId, [...(managerId ? [managerId] : []), ...team], "The hiring team");
    const now = new Date();
    const status = patch.status ?? row.status;
    const ended = (s: RecruitmentOpeningStatus) => s === "filled" || s === "closed";
    const [updated] = await tx
      .update(recruitmentOpenings)
      .set({
        ...patch,
        hiringManagerId: managerId,
        hiringTeamIds: team,
        ...(status === "open" && !row.openedAt ? { openedAt: now } : {}),
        ...(patch.status && patch.status !== row.status ? { closedAt: ended(status) ? now : null } : {}),
        revision: row.revision + 1,
      })
      .where(eq(recruitmentOpenings.id, row.id))
      .returning();
    const changes = [openingChange(updated!)];
    // A new hiring team changes who receives the applications' sync entries.
    const teamChanged =
      recruitmentHiringTeam(updated!).sort().join() !== recruitmentHiringTeam(row).sort().join();
    if (teamChanged)
      for (const app of await openingApplications(tx, row.id)) changes.push(applicationChange(app, updated!));
    await recordChanges(tx, workspaceId, viewer.id, changes);
    return getOpening(tx, workspaceId, viewer, row.id);
  });
}

export async function setOpeningStages(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentOpeningStagesInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findOpening(tx, workspaceId, id);
    checkRevision(input.expectedRevision, row, "opening");
    const existing = await openingStages(tx, [row.id]);
    const known = new Map(existing.map((s) => [s.id, s]));
    for (const stage of input.stages)
      if (stage.id && !known.has(stage.id)) throw badRequest("A stage belongs to another opening");
    const kept = new Set(input.stages.flatMap((s) => (s.id ? [s.id] : [])));
    const removed = existing.filter((s) => !kept.has(s.id));
    if (removed.length) {
      const [used] = await tx
        .select({ n: count() })
        .from(recruitmentApplications)
        .where(
          and(
            inArray(
              recruitmentApplications.stageId,
              removed.map((s) => s.id),
            ),
            isNull(recruitmentApplications.deletedAt),
          ),
        );
      if (Number(used?.n ?? 0) > 0)
        throw new ApiError(409, "stage_in_use", "Move the applications out of a stage before removing it");
    }
    // A stage that holds applications keeps its kind (a hired stage stays the hired stage).
    for (const stage of input.stages) {
      const before = stage.id ? known.get(stage.id) : undefined;
      if (before && before.kind !== stage.kind) {
        const [used] = await tx
          .select({ n: count() })
          .from(recruitmentApplications)
          .where(
            and(eq(recruitmentApplications.stageId, before.id), isNull(recruitmentApplications.deletedAt)),
          );
        if (Number(used?.n ?? 0) > 0)
          throw new ApiError(409, "stage_in_use", "A stage holding applications can't change kind");
      }
    }
    const now = new Date();
    if (removed.length)
      await tx
        .update(recruitmentOpeningStages)
        .set({ deletedAt: now })
        .where(
          inArray(
            recruitmentOpeningStages.id,
            removed.map((s) => s.id),
          ),
        );
    for (const [position, stage] of input.stages.entries()) {
      if (stage.id)
        await tx
          .update(recruitmentOpeningStages)
          .set({ name: stage.name, kind: stage.kind, position })
          .where(eq(recruitmentOpeningStages.id, stage.id));
      else
        await tx
          .insert(recruitmentOpeningStages)
          .values({ workspaceId, openingId: row.id, name: stage.name, kind: stage.kind, position });
    }
    const [updated] = await tx
      .update(recruitmentOpenings)
      .set({ revision: row.revision + 1 })
      .where(eq(recruitmentOpenings.id, row.id))
      .returning();
    await recordChanges(tx, workspaceId, viewer.id, [openingChange(updated!)]);
    return getOpening(tx, workspaceId, viewer, row.id);
  });
}

/**
 * The pipeline board: the opening's stages with their applications (candidate name, status and
 * the next interview). Only for those who may see the opening's candidates.
 */
export async function getOpeningBoard(
  db: Executor,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
) {
  const opening = await getOpening(db, workspaceId, viewer, id);
  if (!opening.canSeeCandidates) throw restricted();
  const rows = await db
    .select({
      id: recruitmentApplications.id,
      candidateId: recruitmentApplications.candidateId,
      stageId: recruitmentApplications.stageId,
      status: recruitmentApplications.status,
      rejectionReason: recruitmentApplications.rejectionReason,
      revision: recruitmentApplications.revision,
      createdAt: recruitmentApplications.createdAt,
      updatedAt: recruitmentApplications.updatedAt,
      firstName: recruitmentCandidates.firstName,
      lastName: recruitmentCandidates.lastName,
      source: recruitmentCandidates.source,
    })
    .from(recruitmentApplications)
    .innerJoin(recruitmentCandidates, eq(recruitmentCandidates.id, recruitmentApplications.candidateId))
    .where(and(eq(recruitmentApplications.openingId, id), isNull(recruitmentApplications.deletedAt)))
    .orderBy(asc(recruitmentApplications.createdAt), asc(recruitmentApplications.id));
  const appIds = rows.map((r) => r.id);
  const upcoming = appIds.length
    ? await db
        .select({
          applicationId: recruitmentInterviews.applicationId,
          next: sql<Date>`min(${recruitmentInterviews.startsAt})`,
        })
        .from(recruitmentInterviews)
        .where(
          and(
            inArray(recruitmentInterviews.applicationId, appIds),
            isNull(recruitmentInterviews.deletedAt),
            eq(recruitmentInterviews.status, "scheduled"),
            gt(recruitmentInterviews.endsAt, new Date()),
          ),
        )
        .groupBy(recruitmentInterviews.applicationId)
    : [];
  const nextById = new Map(upcoming.map((u) => [u.applicationId, u.next ? new Date(u.next) : null]));
  return {
    opening,
    applications: rows.map(({ firstName, lastName, ...r }) => ({
      ...r,
      candidateName: `${firstName} ${lastName}`,
      nextInterviewAt: nextById.get(r.id) ?? null,
    })),
  };
}

// ─── Candidates ──────────────────────────────────────────────────────────────

async function findCandidate(db: Executor, workspaceId: string, viewer: RecruitmentViewer, id: string) {
  const [row] = await db
    .select()
    .from(recruitmentCandidates)
    .where(
      and(
        eq(recruitmentCandidates.id, id),
        eq(recruitmentCandidates.workspaceId, workspaceId),
        isNull(recruitmentCandidates.deletedAt),
        candidateScope(viewer),
      ),
    );
  if (!row) throw notFound("Candidate");
  return row;
}

/**
 * Whether the viewer may see a candidate (and so its files). Throws 404 otherwise. Used by the
 * attachment routes and signed links.
 */
export async function assertCandidateVisible(
  db: Executor,
  workspaceId: string,
  candidateId: string,
  viewer: RecruitmentViewer,
) {
  return findCandidate(db, workspaceId, viewer, candidateId);
}

const serializeCandidate = ({ workspaceId: _ws, deletedAt: _d, ...row }: CandidateRow) => ({
  ...row,
  name: candidateName(row),
});

export async function listCandidates(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  query: RecruitmentCandidateListQuery,
) {
  if (!viewer.canWrite) throw restricted();
  const where = and(
    eq(recruitmentCandidates.workspaceId, workspaceId),
    isNull(recruitmentCandidates.deletedAt),
    candidateScope(viewer),
    query.q
      ? or(
          sql`(${recruitmentCandidates.firstName} || ' ' || ${recruitmentCandidates.lastName}) ilike ${like(query.q)} escape '!'`,
          sql`${recruitmentCandidates.email} ilike ${like(query.q)} escape '!'`,
          sql`${recruitmentCandidates.phone} ilike ${like(query.q)} escape '!'`,
          sql`${recruitmentCandidates.source} ilike ${like(query.q)} escape '!'`,
        )
      : undefined,
    query.openingId
      ? sql`exists (select 1 from ${recruitmentApplications} where ${recruitmentApplications.candidateId} = ${recruitmentCandidates.id} and ${recruitmentApplications.openingId} = ${query.openingId} and ${recruitmentApplications.deletedAt} is null)`
      : undefined,
  );
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(recruitmentCandidates)
      .where(where)
      .orderBy(desc(recruitmentCandidates.updatedAt), asc(recruitmentCandidates.id))
      .limit(query.limit)
      .offset(query.offset),
    db.select({ n: count() }).from(recruitmentCandidates).where(where),
  ]);
  const apps = await visibleApplicationsOf(
    db,
    viewer,
    rows.map((r) => r.id),
  );
  return {
    candidates: rows.map((r) => ({
      ...serializeCandidate(r),
      applications: apps.filter((a) => a.candidateId === r.id),
    })),
    total: Number(total?.n ?? 0),
  };
}

/** A summary of the candidates' applications on openings the viewer may see. */
async function visibleApplicationsOf(db: Executor, viewer: RecruitmentViewer, candidateIds: string[]) {
  if (candidateIds.length === 0) return [];
  return db
    .select({
      id: recruitmentApplications.id,
      candidateId: recruitmentApplications.candidateId,
      openingId: recruitmentApplications.openingId,
      openingTitle: recruitmentOpenings.title,
      stageId: recruitmentApplications.stageId,
      stageName: recruitmentOpeningStages.name,
      status: recruitmentApplications.status,
      updatedAt: recruitmentApplications.updatedAt,
    })
    .from(recruitmentApplications)
    .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentApplications.openingId))
    .innerJoin(recruitmentOpeningStages, eq(recruitmentOpeningStages.id, recruitmentApplications.stageId))
    .where(
      and(
        inArray(recruitmentApplications.candidateId, candidateIds),
        isNull(recruitmentApplications.deletedAt),
        openingScope(viewer),
      ),
    )
    .orderBy(desc(recruitmentApplications.updatedAt));
}

export async function getCandidate(db: Executor, workspaceId: string, viewer: RecruitmentViewer, id: string) {
  const row = await findCandidate(db, workspaceId, viewer, id);
  return {
    ...serializeCandidate(row),
    applications: await visibleApplicationsOf(db, viewer, [row.id]),
  };
}

/** A candidate with the same email the viewer can see, refused as a duplicate. */
async function assertNoDuplicate(
  tx: Executor,
  workspaceId: string,
  viewer: RecruitmentViewer,
  email: string | null | undefined,
  exceptId?: string,
) {
  if (!email) return;
  const [dupe] = await tx
    .select({ id: recruitmentCandidates.id })
    .from(recruitmentCandidates)
    .where(
      and(
        eq(recruitmentCandidates.workspaceId, workspaceId),
        isNull(recruitmentCandidates.deletedAt),
        isNull(recruitmentCandidates.anonymisedAt),
        eq(recruitmentCandidates.email, email),
        exceptId ? ne(recruitmentCandidates.id, exceptId) : undefined,
        candidateScope(viewer),
      ),
    )
    .limit(1);
  if (dupe)
    throw new ApiError(409, "candidate_exists", "A candidate with this email already exists", {
      candidateId: dupe.id,
    });
}

async function insertCandidate(
  tx: Transaction,
  workspaceId: string,
  viewer: RecruitmentViewer,
  input: RecruitmentCandidateCreateInput,
) {
  await assertNoDuplicate(tx, workspaceId, viewer, input.email);
  const [row] = await tx
    .insert(recruitmentCandidates)
    .values({
      ...(input.id ? { id: input.id } : {}),
      workspaceId,
      firstName: input.firstName,
      lastName: input.lastName,
      email: input.email ?? null,
      phone: input.phone ?? null,
      source: input.source ?? null,
      notes: input.notes ?? null,
      createdBy: viewer.id,
    })
    .returning();
  return row!;
}

/** Adding a candidate on their own (without an application) is a manager's: only they would see it. */
export async function createCandidate(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  input: RecruitmentCandidateCreateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await insertCandidate(tx, workspaceId, viewer, input);
    await recordChanges(tx, workspaceId, viewer.id, [recruitmentCandidateChange(row)]);
    return getCandidate(tx, workspaceId, viewer, row.id);
  });
}

/** Sync changes that refresh the boards showing a candidate (one per application). */
async function candidateApplicationChanges(tx: Executor, candidateId: string) {
  const rows = await tx
    .select({ app: recruitmentApplications, opening: recruitmentOpenings })
    .from(recruitmentApplications)
    .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentApplications.openingId))
    .where(
      and(eq(recruitmentApplications.candidateId, candidateId), isNull(recruitmentApplications.deletedAt)),
    );
  return rows.map((r) => applicationChange(r.app, r.opening));
}

export async function updateCandidate(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentCandidateUpdateInput,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findCandidate(tx, workspaceId, viewer, id);
    if (row.anonymisedAt) throw new ApiError(409, "candidate_anonymised", "This candidate was anonymised");
    const { expectedRevision, ...patch } = input;
    checkRevision(expectedRevision, row, "candidate");
    if (patch.email !== undefined) await assertNoDuplicate(tx, workspaceId, viewer, patch.email, row.id);
    const [updated] = await tx
      .update(recruitmentCandidates)
      .set({ ...patch, revision: row.revision + 1 })
      .where(eq(recruitmentCandidates.id, row.id))
      .returning();
    await recordChanges(tx, workspaceId, viewer.id, [
      recruitmentCandidateChange(updated!),
      ...(await candidateApplicationChanges(tx, row.id)),
    ]);
    return getCandidate(tx, workspaceId, viewer, row.id);
  });
}

/**
 * Erases a candidate's personal data in place: the name becomes a placeholder; email, phone,
 * source and notes are cleared, with the free text of their history, feedback and offers; their
 * files become inaccessible and storage cleanup is queued. Ratings, stages, statuses and dates stay.
 */
async function anonymiseInTx(
  tx: Transaction,
  workspaceId: string,
  actorId: string | null,
  row: CandidateRow,
) {
  const now = new Date();
  const [updated] = await tx
    .update(recruitmentCandidates)
    .set({
      ...RECRUITMENT_ANONYMISED_NAME,
      email: null,
      phone: null,
      source: null,
      notes: null,
      anonymisedAt: now,
      revision: row.revision + 1,
    })
    .where(eq(recruitmentCandidates.id, row.id))
    .returning();
  const appIds = (
    await tx
      .select({ id: recruitmentApplications.id })
      .from(recruitmentApplications)
      .where(eq(recruitmentApplications.candidateId, row.id))
  ).map((r) => r.id);
  if (appIds.length) {
    await tx
      .update(recruitmentApplicationEvents)
      .set({ note: null })
      .where(inArray(recruitmentApplicationEvents.applicationId, appIds));
    await tx
      .update(recruitmentOffers)
      .set({ notes: null })
      .where(inArray(recruitmentOffers.applicationId, appIds));
    // An interview's title and location are free text that can name the candidate.
    const interviewIds = (
      await tx
        .update(recruitmentInterviews)
        .set({ title: "Interview", location: null })
        .where(inArray(recruitmentInterviews.applicationId, appIds))
        .returning({ id: recruitmentInterviews.id })
    ).map((r) => r.id);
    if (interviewIds.length)
      await tx
        .update(recruitmentInterviewFeedback)
        .set({ notes: null })
        .where(inArray(recruitmentInterviewFeedback.interviewId, interviewIds));
  }
  await eraseCandidateFiles(tx, workspaceId, row.id);
  await recordChanges(tx, workspaceId, actorId, [
    recruitmentCandidateChange(updated!),
    ...(await candidateApplicationChanges(tx, row.id)),
  ]);
}

/** A manager's erasure of one candidate now (an erasure request). Refused while an application is live. */
export async function anonymiseCandidate(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findCandidate(tx, workspaceId, viewer, id);
    if (row.anonymisedAt) return eraseCandidateFiles(tx, workspaceId, row.id);
    const [live] = await tx
      .select({ n: count() })
      .from(recruitmentApplications)
      .where(
        and(
          eq(recruitmentApplications.candidateId, row.id),
          isNull(recruitmentApplications.deletedAt),
          eq(recruitmentApplications.status, "active"),
        ),
      );
    if (Number(live?.n ?? 0) > 0)
      throw new ApiError(
        409,
        "application_in_progress",
        "Reject or withdraw the candidate's applications before anonymising them",
      );
    return anonymiseInTx(tx, workspaceId, viewer.id, row);
  });
  return getCandidate(db, workspaceId, viewer, id);
}

/**
 * Candidates the retention policy has made due: no active or hired application, and their last
 * application closed (or, with none, they were added) before the workspace's
 * `rejectedRetentionMonths`. Null when the workspace keeps candidates (no setting).
 */
async function expiredCandidatesQuery(db: Executor, workspaceId: string, now: Date) {
  const settings = await settingsRow(db, workspaceId);
  if (!settings?.rejectedRetentionMonths) return null;
  const cutoff = monthsBefore(now, settings.rejectedRetentionMonths);
  const lastClosed = db
    .select({
      candidateId: recruitmentApplications.candidateId,
      last: max(recruitmentApplications.closedAt).as("last"),
      live: sql<number>`count(*) filter (where ${recruitmentApplications.status} in ('active', 'hired'))`.as(
        "live",
      ),
    })
    .from(recruitmentApplications)
    .where(
      and(eq(recruitmentApplications.workspaceId, workspaceId), isNull(recruitmentApplications.deletedAt)),
    )
    .groupBy(recruitmentApplications.candidateId)
    .as("last_closed");
  return {
    lastClosed,
    where: and(
      eq(recruitmentCandidates.workspaceId, workspaceId),
      isNull(recruitmentCandidates.deletedAt),
      isNull(recruitmentCandidates.anonymisedAt),
      sql`coalesce(${lastClosed.live}, 0) = 0`,
      sql`coalesce(${lastClosed.last}, ${recruitmentCandidates.createdAt}) < ${cutoff.toISOString()}::timestamptz`,
    ),
  };
}

/** How many candidates are due for anonymisation now (the privacy maintenance backlog). */
export async function countExpiredCandidates(db: Executor, workspaceId: string, now: Date) {
  const query = await expiredCandidatesQuery(db, workspaceId, now);
  if (!query) return 0;
  const [row] = await db
    .select({ n: count() })
    .from(recruitmentCandidates)
    .leftJoin(query.lastClosed, eq(query.lastClosed.candidateId, recruitmentCandidates.id))
    .where(query.where);
  return Number(row?.n ?? 0);
}

/**
 * Retention: anonymises up to `limit` candidates the policy has made due (see
 * `expiredCandidatesQuery`) and returns their ids. Run by the privacy maintenance worker, whether
 * or not the recruitment module is on now; it repeats until fewer than `limit` come back.
 */
export async function anonymiseExpiredCandidates(
  tx: Transaction,
  workspaceId: string,
  now: Date,
  limit = 100,
) {
  // Serialise the policy and eligibility check with applications, manual erasure and file writes.
  await lockWorkspaceLog(tx, workspaceId);
  const query = await expiredCandidatesQuery(tx, workspaceId, now);
  if (!query) return [];
  const due = await tx
    .select({ candidate: recruitmentCandidates })
    .from(recruitmentCandidates)
    .leftJoin(query.lastClosed, eq(query.lastClosed.candidateId, recruitmentCandidates.id))
    .where(query.where)
    .orderBy(asc(recruitmentCandidates.id))
    .limit(limit);
  for (const { candidate } of due) await anonymiseInTx(tx, workspaceId, null, candidate);
  return due.map(({ candidate }) => candidate.id);
}

// ─── Applications ────────────────────────────────────────────────────────────

/** An application the viewer may see, with its opening. 404 otherwise. */
async function findApplication(db: Executor, workspaceId: string, viewer: RecruitmentViewer, id: string) {
  const [row] = await db
    .select({ app: recruitmentApplications, opening: recruitmentOpenings })
    .from(recruitmentApplications)
    .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentApplications.openingId))
    .where(
      and(
        eq(recruitmentApplications.id, id),
        eq(recruitmentApplications.workspaceId, workspaceId),
        isNull(recruitmentApplications.deletedAt),
        openingScope(viewer),
      ),
    );
  if (!row) throw notFound("Application");
  return row;
}

/** Whether the viewer may see the application (for attachments, links and the sweep). */
export async function canSeeApplication(
  db: Executor,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
) {
  return findApplication(db, workspaceId, viewer, id).then(
    () => true,
    () => false,
  );
}

async function findStage(db: Executor, openingId: string, stageId: string) {
  const [stage] = await db
    .select()
    .from(recruitmentOpeningStages)
    .where(
      and(
        eq(recruitmentOpeningStages.id, stageId),
        eq(recruitmentOpeningStages.openingId, openingId),
        isNull(recruitmentOpeningStages.deletedAt),
      ),
    );
  if (!stage) throw badRequest("That stage isn't in this opening's pipeline");
  return stage;
}

async function addEvent(
  tx: Executor,
  workspaceId: string,
  actorId: string | null,
  applicationId: string,
  kind: RecruitmentEventKind,
  extra: {
    from?: StageRow | null;
    to?: StageRow | null;
    note?: string | null;
    rejectionReason?: ApplicationRow["rejectionReason"];
  } = {},
) {
  await tx.insert(recruitmentApplicationEvents).values({
    workspaceId,
    applicationId,
    kind,
    fromStageId: extra.from?.id ?? null,
    fromStageName: extra.from?.name ?? null,
    toStageId: extra.to?.id ?? null,
    toStageName: extra.to?.name ?? null,
    rejectionReason: extra.rejectionReason ?? null,
    note: extra.note ?? null,
    actorId,
  });
}

/** Members who can see an opening's candidates, from their module levels. */
function seeingTeam(
  access: Map<string, ModuleAccessMap>,
  opening: Pick<OpeningRow, "hiringManagerId" | "hiringTeamIds">,
) {
  return recruitmentHiringTeam(opening).filter((id) => {
    const level = access.get(id)?.recruitment;
    return hasModuleLevel(level, "write");
  });
}

export async function listApplications(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  query: RecruitmentApplicationListQuery,
) {
  if (!viewer.canWrite) throw restricted();
  const where = and(
    eq(recruitmentApplications.workspaceId, workspaceId),
    isNull(recruitmentApplications.deletedAt),
    openingScope(viewer),
    query.openingId ? eq(recruitmentApplications.openingId, query.openingId) : undefined,
    query.candidateId ? eq(recruitmentApplications.candidateId, query.candidateId) : undefined,
    query.stageId ? eq(recruitmentApplications.stageId, query.stageId) : undefined,
    query.status !== "all" ? eq(recruitmentApplications.status, query.status) : undefined,
  );
  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: recruitmentApplications.id,
        openingId: recruitmentApplications.openingId,
        openingTitle: recruitmentOpenings.title,
        candidateId: recruitmentApplications.candidateId,
        firstName: recruitmentCandidates.firstName,
        lastName: recruitmentCandidates.lastName,
        stageId: recruitmentApplications.stageId,
        stageName: recruitmentOpeningStages.name,
        status: recruitmentApplications.status,
        rejectionReason: recruitmentApplications.rejectionReason,
        revision: recruitmentApplications.revision,
        createdAt: recruitmentApplications.createdAt,
        updatedAt: recruitmentApplications.updatedAt,
      })
      .from(recruitmentApplications)
      .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentApplications.openingId))
      .innerJoin(recruitmentCandidates, eq(recruitmentCandidates.id, recruitmentApplications.candidateId))
      .innerJoin(recruitmentOpeningStages, eq(recruitmentOpeningStages.id, recruitmentApplications.stageId))
      .where(where)
      .orderBy(desc(recruitmentApplications.updatedAt), asc(recruitmentApplications.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(recruitmentApplications)
      .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentApplications.openingId))
      .where(where),
  ]);
  return {
    applications: rows.map(({ firstName, lastName, ...r }) => ({
      ...r,
      candidateName: `${firstName} ${lastName}`,
    })),
    total: Number(total?.n ?? 0),
  };
}

/** One application with everything about it the viewer may see. */
export async function getApplication(
  db: Executor,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
) {
  const { app, opening } = await findApplication(db, workspaceId, viewer, id);
  const [candidate] = await db
    .select()
    .from(recruitmentCandidates)
    .where(eq(recruitmentCandidates.id, app.candidateId));
  const stages = await openingStages(db, [opening.id]);
  const events = await db
    .select()
    .from(recruitmentApplicationEvents)
    .where(eq(recruitmentApplicationEvents.applicationId, app.id))
    .orderBy(asc(recruitmentApplicationEvents.at), asc(recruitmentApplicationEvents.id));
  const interviews = await db
    .select()
    .from(recruitmentInterviews)
    .where(and(eq(recruitmentInterviews.applicationId, app.id), isNull(recruitmentInterviews.deletedAt)))
    .orderBy(asc(recruitmentInterviews.startsAt));
  const feedback = interviews.length
    ? await db
        .select()
        .from(recruitmentInterviewFeedback)
        .where(
          and(
            inArray(
              recruitmentInterviewFeedback.interviewId,
              interviews.map((i) => i.id),
            ),
            isNull(recruitmentInterviewFeedback.deletedAt),
          ),
        )
    : [];
  const offers = await db
    .select()
    .from(recruitmentOffers)
    .where(and(eq(recruitmentOffers.applicationId, app.id), isNull(recruitmentOffers.deletedAt)))
    .orderBy(desc(recruitmentOffers.createdAt));
  const names = await userNames(db, [
    ...events.map((e) => e.actorId),
    ...feedback.map((f) => f.interviewerId),
    opening.hiringManagerId,
    ...opening.hiringTeamIds,
  ]);
  // Blind across the application: while the viewer still owes feedback on any of its interviews
  // (not cancelled), they see no one else's ratings on any of them.
  const cancelled = new Set(interviews.filter((i) => i.status === "cancelled").map((i) => i.id));
  const pendingHere = feedback.some(
    (f) => f.interviewerId === viewer.id && f.submittedAt == null && !cancelled.has(f.interviewId),
  );
  const { workspaceId: _ws, deletedAt: _d, ...rest } = app;
  return {
    ...rest,
    candidate: serializeCandidate(candidate!),
    opening: {
      id: opening.id,
      title: opening.title,
      department: opening.department,
      status: opening.status,
      hiringManagerId: opening.hiringManagerId,
      hiringTeam: recruitmentHiringTeam(opening).map((uid) => ({ id: uid, name: names.get(uid) ?? null })),
    },
    stage: ((stage) => (stage ? serializeStage(stage) : null))(stages.find((s) => s.id === app.stageId)),
    stages: stages.map(serializeStage),
    events: events.map(({ workspaceId: _w, ...e }) => ({
      ...e,
      actorName: e.actorId ? (names.get(e.actorId) ?? null) : null,
    })),
    interviews: interviews.map((i) => describeInterview(i, feedback, names, viewer, pendingHere)),
    offers: offers.map(serializeOffer),
  };
}

type FeedbackRow = typeof recruitmentInterviewFeedback.$inferSelect;

/**
 * An interview with its interviewers' feedback as the viewer may see it: an interviewer who hasn't
 * submitted (here, or on another live interview of the same application: `pendingElsewhere`) sees
 * only whether the others have (`submitted`), not their ratings or notes.
 */
function describeInterview(
  row: InterviewRow,
  allFeedback: FeedbackRow[],
  names: Map<string, string>,
  viewer: RecruitmentViewer,
  pendingElsewhere: boolean,
) {
  const feedback = allFeedback.filter((f) => f.interviewId === row.id);
  const visible = recruitmentFeedbackVisible(viewer.id, feedback) && !pendingElsewhere;
  const { workspaceId: _ws, deletedAt: _d, ...rest } = row;
  return {
    ...rest,
    feedbackVisible: visible,
    interviewers: feedback.map((f) => {
      const shown = f.submittedAt != null && (visible || f.interviewerId === viewer.id);
      return {
        userId: f.interviewerId,
        name: names.get(f.interviewerId) ?? null,
        submitted: f.submittedAt != null,
        submittedAt: f.submittedAt,
        rating: shown ? f.rating : null,
        recommendation: shown ? f.recommendation : null,
        notes: shown ? f.notes : null,
      };
    }),
  };
}

const serializeOffer = ({ workspaceId: _ws, deletedAt: _d, ...row }: OfferRow) => row;

export async function createApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  active: readonly ModuleId[],
  input: RecruitmentApplicationCreateInput,
  onNotified: NotifiedCallback,
) {
  let notified: NotificationRow[] = [];
  const id = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const opening = await findOpening(tx, workspaceId, input.openingId);
    if (!recruitmentCanSeeCandidates(viewer, opening)) throw restricted();
    if (!recruitmentOpeningAcceptsApplications(opening.status))
      throw new ApiError(409, "opening_not_open", "This opening is filled or closed");
    const stages = await openingStages(tx, [opening.id]);
    const stage = input.stageId ? await findStage(tx, opening.id, input.stageId) : stages[0]!;
    if (stage.kind === "hired")
      throw new ApiError(409, "use_hire", "Hire the candidate to put them in the hired stage");
    const changes: ChangeInput[] = [];
    let candidate: CandidateRow;
    if (input.candidateId) {
      candidate = await findCandidate(tx, workspaceId, viewer, input.candidateId);
      if (candidate.anonymisedAt)
        throw new ApiError(409, "candidate_anonymised", "This candidate was anonymised");
    } else {
      candidate = await insertCandidate(tx, workspaceId, viewer, input.candidate!);
      changes.push(recruitmentCandidateChange(candidate));
    }
    const [existing] = await tx
      .select({ id: recruitmentApplications.id })
      .from(recruitmentApplications)
      .where(
        and(
          eq(recruitmentApplications.openingId, opening.id),
          eq(recruitmentApplications.candidateId, candidate.id),
          isNull(recruitmentApplications.deletedAt),
        ),
      );
    if (existing)
      throw new ApiError(409, "application_exists", "This candidate already applied to this opening", {
        applicationId: existing.id,
      });
    const [row] = await tx
      .insert(recruitmentApplications)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        openingId: opening.id,
        candidateId: candidate.id,
        stageId: stage.id,
        createdBy: viewer.id,
      })
      .returning();
    await addEvent(tx, workspaceId, viewer.id, row!.id, "created", { to: stage, note: input.note ?? null });
    changes.push(applicationChange(row!, opening));
    await recordChanges(tx, workspaceId, viewer.id, changes);
    const access = await memberAccess(tx, workspaceId, active);
    notified = await insertNotifications(
      tx,
      workspaceId,
      viewer.id,
      seeingTeam(access, opening)
        .filter((uid) => uid !== viewer.id)
        .map((userId) => ({
          userId,
          type: "recruitment_application_received" as const,
          module: "recruitment" as const,
          data: { title: opening.title, subjectId: row!.id },
        })),
    );
    return row!.id;
  });
  if (notified.length) onNotified(notified);
  return getApplication(db, workspaceId, viewer, id);
}

/** Runs a change to one application: lock, load (in scope), check revision, then `fn`. */
async function withApplication<T>(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  expectedRevision: number | undefined,
  fn: (tx: Transaction, row: ApplicationRow, opening: OpeningRow) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const { app, opening } = await findApplication(tx, workspaceId, viewer, id);
    checkRevision(expectedRevision, app, "application");
    return fn(tx, app, opening);
  });
}

async function bumpApplication(
  tx: Transaction,
  workspaceId: string,
  actorId: string,
  row: ApplicationRow,
  opening: OpeningRow,
  set: Partial<typeof recruitmentApplications.$inferInsert> = {},
) {
  const [updated] = await tx
    .update(recruitmentApplications)
    .set({ ...set, revision: row.revision + 1 })
    .where(eq(recruitmentApplications.id, row.id))
    .returning();
  await recordChanges(tx, workspaceId, actorId, [applicationChange(updated!, opening)]);
  return updated!;
}

const notActive = (row: ApplicationRow) =>
  new ApiError(409, "application_closed", `This application is ${row.status}; reopen it first`);

export async function moveApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentApplicationMoveInput,
) {
  await withApplication(db, workspaceId, viewer, id, input.expectedRevision, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    const to = await findStage(tx, opening.id, input.stageId);
    if (to.kind === "hired")
      throw new ApiError(409, "use_hire", "Hire the candidate to put them in the hired stage");
    if (to.id === row.stageId) return;
    const [from] = await tx
      .select()
      .from(recruitmentOpeningStages)
      .where(eq(recruitmentOpeningStages.id, row.stageId));
    await addEvent(tx, workspaceId, viewer.id, row.id, "moved", { from, to, note: input.note ?? null });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening, { stageId: to.id });
  });
  return getApplication(db, workspaceId, viewer, id);
}

export async function rejectApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentApplicationRejectInput,
) {
  await withApplication(db, workspaceId, viewer, id, input.expectedRevision, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    await addEvent(tx, workspaceId, viewer.id, row.id, "rejected", {
      rejectionReason: input.reason,
      note: input.note ?? null,
    });
    await withdrawLiveOffer(tx, row.id);
    await bumpApplication(tx, workspaceId, viewer.id, row, opening, {
      status: "rejected",
      rejectionReason: input.reason,
      closedAt: new Date(),
    });
  });
  return getApplication(db, workspaceId, viewer, id);
}

/** A stopped application's live offer is withdrawn with it. */
async function withdrawLiveOffer(tx: Transaction, applicationId: string) {
  await tx
    .update(recruitmentOffers)
    .set({ status: "withdrawn", decidedAt: new Date(), revision: sql`${recruitmentOffers.revision} + 1` })
    .where(
      and(
        eq(recruitmentOffers.applicationId, applicationId),
        isNull(recruitmentOffers.deletedAt),
        inArray(recruitmentOffers.status, ["draft", "made", "accepted"]),
      ),
    );
}

export async function withdrawApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentApplicationStateInput,
) {
  await withApplication(db, workspaceId, viewer, id, input.expectedRevision, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    await addEvent(tx, workspaceId, viewer.id, row.id, "withdrawn", { note: input.note ?? null });
    await withdrawLiveOffer(tx, row.id);
    await bumpApplication(tx, workspaceId, viewer.id, row, opening, {
      status: "withdrawn",
      closedAt: new Date(),
    });
  });
  return getApplication(db, workspaceId, viewer, id);
}

export async function reopenApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentApplicationStateInput,
) {
  await withApplication(db, workspaceId, viewer, id, input.expectedRevision, async (tx, row, opening) => {
    if (row.status !== "rejected" && row.status !== "withdrawn")
      throw new ApiError(
        409,
        "application_not_closed",
        "Only rejected or withdrawn applications can be reopened",
      );
    const [candidate] = await tx
      .select({ anonymisedAt: recruitmentCandidates.anonymisedAt })
      .from(recruitmentCandidates)
      .where(eq(recruitmentCandidates.id, row.candidateId));
    if (candidate?.anonymisedAt)
      throw new ApiError(409, "candidate_anonymised", "This candidate was anonymised");
    if (!recruitmentOpeningAcceptsApplications(opening.status))
      throw new ApiError(409, "opening_not_open", "This opening is filled or closed");
    await addEvent(tx, workspaceId, viewer.id, row.id, "reopened", { note: input.note ?? null });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening, {
      status: "active",
      rejectionReason: null,
      closedAt: null,
    });
  });
  return getApplication(db, workspaceId, viewer, id);
}

/**
 * Hires the candidate: creates their People staff record (name, the opening's title and
 * department, the start date) and closes the application as hired. Fills the opening when the
 * hires reach its headcount. Refused while an offer is a draft or not yet accepted.
 */
export async function hireApplication(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentHireInput,
) {
  await withApplication(db, workspaceId, viewer, id, input.expectedRevision, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    const [candidate] = await tx
      .select()
      .from(recruitmentCandidates)
      .where(eq(recruitmentCandidates.id, row.candidateId));
    if (!candidate || candidate.anonymisedAt)
      throw new ApiError(409, "candidate_anonymised", "This candidate was anonymised");
    const [offer] = await tx
      .select()
      .from(recruitmentOffers)
      .where(
        and(
          eq(recruitmentOffers.applicationId, row.id),
          isNull(recruitmentOffers.deletedAt),
          inArray(recruitmentOffers.status, ["draft", "made", "accepted"]),
        ),
      );
    if (offer && offer.status !== "accepted")
      throw new ApiError(409, "offer_not_accepted", "The candidate hasn't accepted the offer yet");
    const stages = await openingStages(tx, [opening.id]);
    const hiredStage = stages.find((s) => s.kind === "hired")!;
    const [from] = stages.filter((s) => s.id === row.stageId);
    const staffId = await insertStaff(tx, workspaceId, viewer.id, {
      firstName: candidate.firstName,
      lastName: candidate.lastName,
      jobTitle: opening.title,
      department: opening.department,
      startDate: input.startDate ?? offer?.startDate ?? null,
      ...(input.staffNumber ? { staffNumber: input.staffNumber } : {}),
    });
    await addEvent(tx, workspaceId, viewer.id, row.id, "hired", { from, to: hiredStage });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening, {
      status: "hired",
      stageId: hiredStage.id,
      closedAt: new Date(),
      staffId,
    });
    const [hires] = await tx
      .select({ n: count() })
      .from(recruitmentApplications)
      .where(
        and(
          eq(recruitmentApplications.openingId, opening.id),
          eq(recruitmentApplications.status, "hired"),
          isNull(recruitmentApplications.deletedAt),
        ),
      );
    if (
      Number(hires?.n ?? 0) >= opening.headcount &&
      (opening.status === "open" || opening.status === "on_hold")
    ) {
      const [filled] = await tx
        .update(recruitmentOpenings)
        .set({ status: "filled", closedAt: new Date(), revision: opening.revision + 1 })
        .where(eq(recruitmentOpenings.id, opening.id))
        .returning();
      await recordChanges(tx, workspaceId, viewer.id, [openingChange(filled!)]);
    }
  });
  return getApplication(db, workspaceId, viewer, id);
}

// ─── Interviews ──────────────────────────────────────────────────────────────

/** Interviewers must be on the opening's hiring team with write access, so they can see the candidate. */
async function assertInterviewers(
  tx: Executor,
  workspaceId: string,
  active: readonly ModuleId[],
  opening: OpeningRow,
  ids: string[],
) {
  const access = await memberAccess(tx, workspaceId, active);
  const team = new Set(recruitmentHiringTeam(opening));
  for (const id of ids) {
    const level = access.get(id)?.recruitment;
    const ok = hasModuleLevel(level, "manage") || (team.has(id) && hasModuleLevel(level, "write"));
    if (!ok)
      throw new ApiError(
        400,
        "not_on_hiring_team",
        "Interviewers must be on the opening's hiring team with write access to Recruitment",
        { userId: id },
      );
  }
}

async function assertMeeting(db: Executor, workspaceId: string, meetingId: string) {
  const [row] = await db
    .select({ id: meetings.id })
    .from(meetings)
    .where(
      and(eq(meetings.id, meetingId), eq(meetings.workspaceId, workspaceId), isNull(meetings.deletedAt)),
    );
  if (!row) throw notFound("Meeting");
}

function interviewAssignedDrafts(
  opening: OpeningRow,
  applicationId: string,
  interviewId: string,
  userIds: string[],
  actorId: string,
): NotificationDraft[] {
  return userIds
    .filter((u) => u !== actorId)
    .map((userId) => ({
      userId,
      type: "recruitment_interview_assigned",
      module: "recruitment",
      data: { title: opening.title, subjectId: applicationId },
      dedupeKey: `recruitment-interview:${interviewId}`,
    }));
}

export async function createInterview(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  active: readonly ModuleId[],
  applicationId: string,
  input: RecruitmentInterviewCreateInput,
  onNotified: NotifiedCallback,
) {
  let notified: NotificationRow[] = [];
  await withApplication(db, workspaceId, viewer, applicationId, undefined, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    const interviewers = [...new Set(input.interviewerIds)];
    await assertInterviewers(tx, workspaceId, active, opening, interviewers);
    if (input.meetingId) await assertMeeting(tx, workspaceId, input.meetingId);
    const [stage] = await tx
      .select()
      .from(recruitmentOpeningStages)
      .where(eq(recruitmentOpeningStages.id, row.stageId));
    const [interview] = await tx
      .insert(recruitmentInterviews)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        applicationId: row.id,
        openingId: opening.id,
        title: input.title ?? stage?.name ?? "Interview",
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        location: input.location ?? null,
        meetingId: input.meetingId ?? null,
        createdBy: viewer.id,
      })
      .returning();
    await tx
      .insert(recruitmentInterviewFeedback)
      .values(
        interviewers.map((interviewerId) => ({ workspaceId, interviewId: interview!.id, interviewerId })),
      );
    await addEvent(tx, workspaceId, viewer.id, row.id, "interview_scheduled", { note: interview!.title });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening);
    notified = await insertNotifications(
      tx,
      workspaceId,
      viewer.id,
      interviewAssignedDrafts(opening, row.id, interview!.id, interviewers, viewer.id),
    );
  });
  if (notified.length) onNotified(notified);
  return getApplication(db, workspaceId, viewer, applicationId);
}

async function findInterview(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(recruitmentInterviews)
    .where(
      and(
        eq(recruitmentInterviews.id, id),
        eq(recruitmentInterviews.workspaceId, workspaceId),
        isNull(recruitmentInterviews.deletedAt),
      ),
    );
  if (!row) throw notFound("Interview");
  return row;
}

export async function updateInterview(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  active: readonly ModuleId[],
  id: string,
  input: RecruitmentInterviewUpdateInput,
  onNotified: NotifiedCallback,
) {
  const interview = await findInterview(db, workspaceId, id);
  let notified: NotificationRow[] = [];
  await withApplication(
    db,
    workspaceId,
    viewer,
    interview.applicationId,
    undefined,
    async (tx, row, opening) => {
      const current = await findInterview(tx, workspaceId, id);
      const { expectedRevision, interviewerIds, ...patch } = input;
      checkRevision(expectedRevision, current, "interview");
      if (current.status === "cancelled")
        throw new ApiError(409, "interview_cancelled", "This interview was cancelled");
      if (patch.meetingId) await assertMeeting(tx, workspaceId, patch.meetingId);
      const startsAt = patch.startsAt ? new Date(patch.startsAt) : current.startsAt;
      const endsAt = patch.endsAt ? new Date(patch.endsAt) : current.endsAt;
      if (endsAt <= startsAt) throw badRequest("An interview ends after it starts");
      let added: string[] = [];
      if (interviewerIds) {
        const wanted = [...new Set(interviewerIds)];
        const existing = await tx
          .select()
          .from(recruitmentInterviewFeedback)
          .where(
            and(
              eq(recruitmentInterviewFeedback.interviewId, id),
              isNull(recruitmentInterviewFeedback.deletedAt),
            ),
          );
        added = wanted.filter((u) => !existing.some((f) => f.interviewerId === u));
        await assertInterviewers(tx, workspaceId, active, opening, added);
        const dropped = existing.filter((f) => !wanted.includes(f.interviewerId));
        if (dropped.some((f) => f.submittedAt))
          throw new ApiError(
            409,
            "feedback_submitted",
            "An interviewer who has submitted feedback can't be removed",
          );
        if (dropped.length)
          await tx
            .update(recruitmentInterviewFeedback)
            .set({ deletedAt: new Date() })
            .where(
              inArray(
                recruitmentInterviewFeedback.id,
                dropped.map((f) => f.id),
              ),
            );
        if (added.length)
          await tx
            .insert(recruitmentInterviewFeedback)
            .values(added.map((interviewerId) => ({ workspaceId, interviewId: id, interviewerId })));
      }
      await tx
        .update(recruitmentInterviews)
        .set({
          ...patch,
          startsAt,
          endsAt,
          revision: current.revision + 1,
        })
        .where(eq(recruitmentInterviews.id, id));
      await addEvent(tx, workspaceId, viewer.id, row.id, "interview_changed", {
        note: patch.status === "cancelled" ? `${current.title} cancelled` : current.title,
      });
      await bumpApplication(tx, workspaceId, viewer.id, row, opening);
      if (added.length)
        notified = await insertNotifications(
          tx,
          workspaceId,
          viewer.id,
          interviewAssignedDrafts(opening, row.id, id, added, viewer.id),
        );
    },
  );
  if (notified.length) onNotified(notified);
  return getApplication(db, workspaceId, viewer, interview.applicationId);
}

/** The caller's own feedback, once. Only an interviewer of the interview, who can still see it. */
export async function submitFeedback(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentFeedbackInput,
) {
  const interview = await findInterview(db, workspaceId, id);
  await withApplication(
    db,
    workspaceId,
    viewer,
    interview.applicationId,
    undefined,
    async (tx, row, opening) => {
      const [own] = await tx
        .select()
        .from(recruitmentInterviewFeedback)
        .where(
          and(
            eq(recruitmentInterviewFeedback.interviewId, id),
            eq(recruitmentInterviewFeedback.interviewerId, viewer.id),
            isNull(recruitmentInterviewFeedback.deletedAt),
          ),
        );
      if (!own)
        throw new ApiError(403, "not_an_interviewer", "Only this interview's interviewers give feedback");
      if (own.submittedAt)
        throw new ApiError(409, "feedback_submitted", "Your feedback is already in and is final");
      const current = await findInterview(tx, workspaceId, id);
      if (current.status === "cancelled")
        throw new ApiError(409, "interview_cancelled", "This interview was cancelled");
      await tx
        .update(recruitmentInterviewFeedback)
        .set({
          rating: input.rating,
          recommendation: input.recommendation,
          notes: input.notes ?? null,
          submittedAt: new Date(),
        })
        .where(eq(recruitmentInterviewFeedback.id, own.id));
      await bumpApplication(tx, workspaceId, viewer.id, row, opening);
    },
  );
  return getApplication(db, workspaceId, viewer, interview.applicationId);
}

/**
 * Interviews the viewer may see: by default their own (as an interviewer), with whether their
 * feedback is due (the interview ended and they haven't submitted).
 */
export async function listInterviews(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  query: RecruitmentInterviewListQuery,
  now = new Date(),
) {
  if (!viewer.canWrite) throw restricted();
  const own = db
    .select({
      interviewId: recruitmentInterviewFeedback.interviewId,
      submittedAt: recruitmentInterviewFeedback.submittedAt,
    })
    .from(recruitmentInterviewFeedback)
    .where(
      and(
        eq(recruitmentInterviewFeedback.interviewerId, viewer.id),
        isNull(recruitmentInterviewFeedback.deletedAt),
      ),
    )
    .as("own");
  const where = and(
    eq(recruitmentInterviews.workspaceId, workspaceId),
    isNull(recruitmentInterviews.deletedAt),
    openingScope(viewer),
    query.mine ? isNotNull(own.interviewId) : undefined,
    query.feedbackDue
      ? and(
          isNotNull(own.interviewId),
          isNull(own.submittedAt),
          ne(recruitmentInterviews.status, "cancelled"),
          lt(recruitmentInterviews.endsAt, now),
        )
      : undefined,
    query.applicationId ? eq(recruitmentInterviews.applicationId, query.applicationId) : undefined,
    query.from ? gte(recruitmentInterviews.endsAt, new Date(query.from)) : undefined,
    query.to ? lt(recruitmentInterviews.startsAt, new Date(query.to)) : undefined,
  );
  const rows = await db
    .select({
      interview: recruitmentInterviews,
      openingTitle: recruitmentOpenings.title,
      firstName: recruitmentCandidates.firstName,
      lastName: recruitmentCandidates.lastName,
      candidateId: recruitmentCandidates.id,
      ownInterviewId: own.interviewId,
      ownSubmittedAt: own.submittedAt,
    })
    .from(recruitmentInterviews)
    .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentInterviews.openingId))
    .innerJoin(recruitmentApplications, eq(recruitmentApplications.id, recruitmentInterviews.applicationId))
    .innerJoin(recruitmentCandidates, eq(recruitmentCandidates.id, recruitmentApplications.candidateId))
    .leftJoin(own, eq(own.interviewId, recruitmentInterviews.id))
    .where(where)
    .orderBy(asc(recruitmentInterviews.startsAt), asc(recruitmentInterviews.id))
    .limit(query.limit)
    .offset(query.offset);
  return {
    interviews: rows.map((r) => {
      const { workspaceId: _ws, deletedAt: _d, ...interview } = r.interview;
      const isInterviewer = r.ownInterviewId != null;
      return {
        ...interview,
        openingTitle: r.openingTitle,
        candidateId: r.candidateId,
        candidateName: `${r.firstName} ${r.lastName}`,
        isInterviewer,
        feedbackSubmittedAt: r.ownSubmittedAt,
        feedbackDue:
          isInterviewer &&
          r.ownSubmittedAt == null &&
          interview.status !== "cancelled" &&
          interview.endsAt < now,
      };
    }),
  };
}

/**
 * Feedback still owed for interviews that ended between `since` and `now` and weren't cancelled,
 * for the sweep's `recruitment_feedback_due`.
 */
export async function feedbackDue(db: Executor, workspaceId: string, since: Date, now: Date) {
  return db
    .select({
      interviewId: recruitmentInterviews.id,
      applicationId: recruitmentInterviews.applicationId,
      endsAt: recruitmentInterviews.endsAt,
      interviewerId: recruitmentInterviewFeedback.interviewerId,
      opening: recruitmentOpenings,
    })
    .from(recruitmentInterviewFeedback)
    .innerJoin(recruitmentInterviews, eq(recruitmentInterviews.id, recruitmentInterviewFeedback.interviewId))
    .innerJoin(recruitmentOpenings, eq(recruitmentOpenings.id, recruitmentInterviews.openingId))
    .innerJoin(recruitmentApplications, eq(recruitmentApplications.id, recruitmentInterviews.applicationId))
    .where(
      and(
        eq(recruitmentInterviews.workspaceId, workspaceId),
        isNull(recruitmentInterviews.deletedAt),
        isNull(recruitmentInterviewFeedback.deletedAt),
        isNull(recruitmentInterviewFeedback.submittedAt),
        ne(recruitmentInterviews.status, "cancelled"),
        eq(recruitmentApplications.status, "active"),
        lt(recruitmentInterviews.endsAt, now),
        gte(recruitmentInterviews.endsAt, since),
      ),
    );
}

// ─── Offers ──────────────────────────────────────────────────────────────────

export async function createOffer(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  applicationId: string,
  input: RecruitmentOfferCreateInput,
) {
  await withApplication(db, workspaceId, viewer, applicationId, undefined, async (tx, row, opening) => {
    if (row.status !== "active") throw notActive(row);
    const [live] = await tx
      .select({ id: recruitmentOffers.id })
      .from(recruitmentOffers)
      .where(
        and(
          eq(recruitmentOffers.applicationId, row.id),
          isNull(recruitmentOffers.deletedAt),
          inArray(recruitmentOffers.status, ["draft", "made", "accepted"]),
        ),
      );
    if (live)
      throw new ApiError(409, "offer_exists", "Withdraw or settle the current offer first", {
        offerId: live.id,
      });
    await tx.insert(recruitmentOffers).values({
      ...(input.id ? { id: input.id } : {}),
      workspaceId,
      applicationId: row.id,
      salary: input.salary,
      salaryPeriod: input.salaryPeriod,
      startDate: input.startDate ?? null,
      notes: input.notes ?? null,
      status: input.status,
      createdBy: viewer.id,
    });
    await addEvent(tx, workspaceId, viewer.id, row.id, "offer_created", { note: input.status });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening);
  });
  return getApplication(db, workspaceId, viewer, applicationId);
}

export async function updateOffer(
  db: Database,
  workspaceId: string,
  viewer: RecruitmentViewer,
  id: string,
  input: RecruitmentOfferUpdateInput,
) {
  const [offer] = await db
    .select()
    .from(recruitmentOffers)
    .where(
      and(
        eq(recruitmentOffers.id, id),
        eq(recruitmentOffers.workspaceId, workspaceId),
        isNull(recruitmentOffers.deletedAt),
      ),
    );
  if (!offer) throw notFound("Offer");
  await withApplication(db, workspaceId, viewer, offer.applicationId, undefined, async (tx, row, opening) => {
    const [current] = await tx.select().from(recruitmentOffers).where(eq(recruitmentOffers.id, id));
    const { expectedRevision, status, ...patch } = input;
    checkRevision(expectedRevision, current!, "offer");
    if (!recruitmentOfferIsLive(current!.status))
      throw new ApiError(409, "offer_closed", `This offer was ${current!.status}`);
    if (
      status &&
      status !== current!.status &&
      !recruitmentOfferTransitions[current!.status].includes(status)
    )
      throw new ApiError(
        409,
        "offer_transition",
        `An offer that is ${current!.status} can't become ${status}`,
      );
    if (Object.keys(patch).length && current!.status !== "draft" && current!.status !== "made")
      throw new ApiError(409, "offer_closed", "Only a draft or made offer can be changed");
    if (row.status !== "active" && status !== "withdrawn") throw notActive(row);
    const decided = status === "accepted" || status === "declined" || status === "withdrawn";
    await tx
      .update(recruitmentOffers)
      .set({
        ...patch,
        ...(status ? { status } : {}),
        ...(decided ? { decidedAt: new Date() } : {}),
        revision: current!.revision + 1,
      })
      .where(eq(recruitmentOffers.id, id));
    await addEvent(tx, workspaceId, viewer.id, row.id, "offer_changed", { note: status ?? "updated" });
    await bumpApplication(tx, workspaceId, viewer.id, row, opening);
  });
  return getApplication(db, workspaceId, viewer, offer.applicationId);
}

// ─── Access summary for other platform features ──────────────────────────────

/** Whether a member with these levels may see candidates of this opening (notifications and the sweep). */
export function memberSeesOpening(
  userId: string,
  levels: ModuleAccessMap | undefined,
  opening: Pick<OpeningRow, "hiringManagerId" | "hiringTeamIds">,
) {
  return recruitmentCanSeeCandidates(recruitmentViewer(userId, levels?.recruitment), opening);
}
