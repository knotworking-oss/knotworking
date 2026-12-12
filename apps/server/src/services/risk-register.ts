import {
  ALL_FACILITIES,
  addDaysToIsoDate,
  assessRisk,
  defaultRiskMatrix,
  newId,
  type FacilityAccess,
  type riskActionSchema,
  type riskControlSchema,
  type riskCreateTaskSchema,
  type riskListSchema,
  type riskMatrixUpdateSchema,
  type riskReferenceSchema,
  type riskReviewSchema,
  type riskUpdateSchema,
  type riskWriteSchema,
} from "@knotworking/core";
import {
  governanceObjectives,
  hseRecords,
  lockWorkspaceLog,
  recordChanges,
  riskRegisterActions,
  riskRegisterActivity,
  riskRegisterControls,
  riskRegisterMatrix,
  riskRegisterReferences,
  riskRegisterReviews,
  riskRegisterRisks,
  tasks,
  teams,
  users,
  workspaceMembers,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gte, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { ApiError, badRequest, notFound } from "../errors";
import { facilityPredicate } from "../middleware/facilities";
import { createTask } from "./tasks";

type Risk = typeof riskRegisterRisks.$inferSelect;
type Actor = { id: string; source: "session" | "token" | "internal" };
type Kind = typeof riskRegisterActivity.$inferSelect.kind;
type Page = { limit: number; offset: number };
type Visibility = { tasks: boolean; governance: boolean; hse: boolean; facilities?: FacilityAccess };

export async function getRiskMatrix(db: Executor, workspaceId: string) {
  const [matrix] = await db
    .select()
    .from(riskRegisterMatrix)
    .where(eq(riskRegisterMatrix.workspaceId, workspaceId));
  return (
    matrix ?? { workspaceId, matrix: defaultRiskMatrix, revision: null, updatedAt: null, updatedBy: null }
  );
}

export async function saveRiskMatrix(
  db: Database,
  workspaceId: string,
  actor: Actor,
  input: z.infer<typeof riskMatrixUpdateSchema>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await getRiskMatrix(tx, workspaceId);
    assertRevision(current.revision, input.revision);
    const values = { matrix: input.matrix, revision: newId(), updatedAt: new Date(), updatedBy: actor.id };
    const [row] = await tx
      .insert(riskRegisterMatrix)
      .values({ workspaceId, ...values })
      .onConflictDoUpdate({ target: riskRegisterMatrix.workspaceId, set: values })
      .returning();
    await recordChanges(tx, workspaceId, actor.id, [
      { entity: "risk_register_matrix", entityId: workspaceId, action: "upsert" },
    ]);
    return row!;
  });
}

function assess(matrix: typeof defaultRiskMatrix, risk: Pick<Risk, "inherent" | "residual">) {
  return { inherent: assessRisk(matrix, risk.inherent), residual: assessRisk(matrix, risk.residual) };
}

function revisionConflict() {
  return new ApiError(409, "revision_conflict", "This record changed. Refresh it and try again.");
}

function assertRevision(current: string | null, expected: string | null) {
  if (current !== expected) throw revisionConflict();
}

async function getRiskRow(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(riskRegisterRisks)
    .where(and(eq(riskRegisterRisks.workspaceId, workspaceId), eq(riskRegisterRisks.id, id)));
  if (!row) throw notFound("Risk");
  return row;
}

function childScope(
  table:
    | typeof riskRegisterActions
    | typeof riskRegisterControls
    | typeof riskRegisterReferences
    | typeof riskRegisterReviews
    | typeof riskRegisterActivity,
  workspaceId: string,
  riskId: string,
) {
  return and(eq(table.workspaceId, workspaceId), eq(table.riskId, riskId));
}

async function assertMember(db: Executor, workspaceId: string, userId: string) {
  const [row] = await db
    .select({ id: users.id })
    .from(workspaceMembers)
    .innerJoin(users, and(eq(users.id, workspaceMembers.userId), isNull(users.deletedAt)))
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        isNull(workspaceMembers.deletedAt),
      ),
    );
  if (!row) throw badRequest("Select an active workspace member as owner");
}

async function recordRiskActivity(
  tx: Transaction,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  kind: Kind,
  subjectId?: string,
  fields?: string[],
) {
  await tx
    .insert(riskRegisterActivity)
    .values({ workspaceId, riskId, actorId: actor.id, source: actor.source, kind, subjectId, fields });
  await recordChanges(tx, workspaceId, actor.id, [
    { entity: "risk_register_risk", entityId: riskId, action: "upsert" },
  ]);
}

/** Risk mutations take the same lock as the matrix and the task writer before reading state. */
async function changeRisk<T>(
  db: Database,
  workspaceId: string,
  riskId: string,
  fn: (tx: Transaction, row: Risk) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    return fn(tx, await getRiskRow(tx, workspaceId, riskId));
  });
}

export async function listRisks(
  db: Database,
  workspaceId: string,
  today: string,
  f: z.infer<typeof riskListSchema>,
) {
  const r = riskRegisterRisks;
  const pattern = f.q ? `%${f.q.replace(/[!%_]/g, (ch) => `!${ch}`)}%` : null;
  const [rows, { matrix }, categories] = await Promise.all([
    db
      .select()
      .from(r)
      .where(
        and(
          eq(r.workspaceId, workspaceId),
          f.status ? eq(r.status, f.status) : undefined,
          f.category ? eq(r.category, f.category) : undefined,
          f.ownerId ? eq(r.ownerId, f.ownerId) : undefined,
          f.review || (!f.status && (f.likelihood || f.impact)) ? ne(r.status, "closed") : undefined,
          f.review === "due" ? eq(r.nextReviewOn, today) : undefined,
          f.review === "overdue" ? lt(r.nextReviewOn, today) : undefined,
          f.likelihood ? eq(sql<number>`(${r.residual}->>'likelihood')::integer`, f.likelihood) : undefined,
          f.impact ? eq(sql<number>`(${r.residual}->>'impact')::integer`, f.impact) : undefined,
          pattern
            ? sql`concat_ws(chr(10), ${r.title}, ${r.category}, ${r.description}, ${r.cause}, ${r.consequence}) ilike ${pattern} escape '!'`
            : undefined,
        ),
      )
      .orderBy(desc(r.updatedAt), desc(r.id))
      .limit(f.limit + 1)
      .offset(f.offset),
    getRiskMatrix(db, workspaceId),
    db
      .selectDistinct({ category: r.category })
      .from(r)
      .where(eq(r.workspaceId, workspaceId))
      .orderBy(asc(r.category)),
  ]);
  return {
    ...pageOf(
      rows.map((row) => ({ ...row, scores: assess(matrix, row) })),
      f,
    ),
    categories: categories.map((r) => r.category),
    today,
  };
}

function pageOf<T>(rows: T[], page: Page) {
  return {
    rows: rows.slice(0, page.limit),
    nextOffset: rows.length > page.limit ? page.offset + page.limit : null,
  };
}

export async function riskHeatMap(db: Database, workspaceId: string) {
  const r = riskRegisterRisks;
  const [{ matrix }, groups] = await Promise.all([
    getRiskMatrix(db, workspaceId),
    db
      .select({ rating: r.residual, total: count() })
      .from(r)
      .where(and(eq(r.workspaceId, workspaceId), ne(r.status, "closed")))
      .groupBy(r.residual),
  ]);
  const counts = new Map(groups.map(({ rating, total }) => [`${rating.likelihood}:${rating.impact}`, total]));
  const cells = matrix.likelihood.flatMap((_, l) =>
    matrix.impact.map((_, i) => ({
      ...assessRisk(matrix, { likelihood: l + 1, impact: i + 1 }),
      count: counts.get(`${l + 1}:${i + 1}`) ?? 0,
    })),
  );
  return { matrix, cells };
}

export async function getRiskDetail(db: Database, workspaceId: string, id: string, visible: Visibility) {
  const row = await getRiskRow(db, workspaceId, id);
  const a = riskRegisterActions;
  const r = riskRegisterReferences;
  const [{ matrix, revision: matrixRevision }, controls, actions, references] = await Promise.all([
    getRiskMatrix(db, workspaceId),
    db
      .select()
      .from(riskRegisterControls)
      .where(childScope(riskRegisterControls, workspaceId, id))
      .orderBy(asc(riskRegisterControls.createdAt), asc(riskRegisterControls.id)),
    db
      .select({
        id: a.id,
        description: a.description,
        completedAt: a.completedAt,
        taskId: a.taskId,
        task: { id: tasks.id, title: tasks.title, completedAt: tasks.completedAt },
      })
      .from(a)
      .leftJoin(
        tasks,
        and(
          eq(tasks.id, a.taskId),
          eq(tasks.workspaceId, workspaceId),
          isNull(tasks.deletedAt),
          sql`${visible.tasks}`,
          sql`exists (select 1 from ${teams} where ${teams.id} = ${tasks.teamId} and ${teams.deletedAt} is null)`,
        ),
      )
      .where(childScope(a, workspaceId, id))
      .orderBy(asc(a.createdAt), asc(a.id)),
    db
      .select({
        id: r.id,
        objectiveId: r.objectiveId,
        hseRecordId: r.hseRecordId,
        objective: { id: governanceObjectives.id, title: governanceObjectives.title },
        hseRecord: { id: hseRecords.id, title: hseRecords.title },
      })
      .from(r)
      .leftJoin(
        governanceObjectives,
        and(
          eq(governanceObjectives.id, r.objectiveId),
          eq(governanceObjectives.workspaceId, workspaceId),
          isNull(governanceObjectives.deletedAt),
          sql`${visible.governance}`,
        ),
      )
      .leftJoin(
        hseRecords,
        and(
          eq(hseRecords.id, r.hseRecordId),
          eq(hseRecords.workspaceId, workspaceId),
          sql`${visible.hse}`,
          facilityPredicate(visible.facilities ?? ALL_FACILITIES, hseRecords.facilityId, "optional"),
        ),
      )
      .where(childScope(r, workspaceId, id))
      .orderBy(asc(r.createdAt), asc(r.id)),
  ]);
  return {
    risk: { ...row, scores: assess(matrix, row) },
    matrix,
    matrixRevision,
    controls,
    actions,
    references,
  };
}

export async function createRisk(
  db: Database,
  workspaceId: string,
  actor: Actor,
  input: z.infer<typeof riskWriteSchema>,
  today: string,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await assertMember(tx, workspaceId, input.ownerId);
    const [row] = await tx
      .insert(riskRegisterRisks)
      .values({
        ...input,
        workspaceId,
        revision: newId(),
        nextReviewOn: input.nextReviewOn ?? addDaysToIsoDate(today, input.reviewEveryDays),
      })
      .returning();
    await recordRiskActivity(tx, workspaceId, row!.id, actor, "created");
    return row!;
  });
}

export async function updateRisk(
  db: Database,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  input: z.infer<typeof riskUpdateSchema>,
  today: string,
) {
  return changeRisk(db, workspaceId, riskId, async (tx, row) => {
    const { revision, ...patch } = input;
    assertRevision(row.revision, revision);
    if (patch.ownerId && patch.ownerId !== row.ownerId) await assertMember(tx, workspaceId, patch.ownerId);
    if (!patch.nextReviewOn && patch.reviewEveryDays && patch.reviewEveryDays !== row.reviewEveryDays) {
      patch.nextReviewOn = addDaysToIsoDate(today, patch.reviewEveryDays);
    }
    const fields = (Object.keys(patch) as (keyof typeof patch)[]).filter((key) => {
      if (key === "inherent" || key === "residual") {
        const rating = patch[key];
        return rating && (rating.likelihood !== row[key].likelihood || rating.impact !== row[key].impact);
      }
      return patch[key] !== row[key];
    });
    if (!fields.length) return row;
    const [updated] = await tx
      .update(riskRegisterRisks)
      .set({ ...patch, revision: newId(), updatedAt: new Date() })
      .where(eq(riskRegisterRisks.id, riskId))
      .returning();
    await recordRiskActivity(tx, workspaceId, riskId, actor, "updated", undefined, fields);
    return updated!;
  });
}

export async function saveRiskControl(
  db: Database,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  input: z.infer<typeof riskControlSchema>,
  id?: string,
) {
  return changeRisk(db, workspaceId, riskId, async (tx) => {
    await assertMember(tx, workspaceId, input.ownerId);
    const table = riskRegisterControls;
    const [row] = id
      ? await tx
          .update(table)
          .set(input)
          .where(and(childScope(table, workspaceId, riskId), eq(table.id, id)))
          .returning()
      : await tx
          .insert(table)
          .values({ ...input, workspaceId, riskId })
          .returning();
    if (!row) throw notFound("Risk control");
    await recordRiskActivity(
      tx,
      workspaceId,
      riskId,
      actor,
      id ? "control_updated" : "control_added",
      row.id,
    );
    return row;
  });
}

async function getRiskAction(db: Executor, workspaceId: string, riskId: string, id: string) {
  const a = riskRegisterActions;
  const [row] = await db
    .select()
    .from(a)
    .where(and(childScope(a, workspaceId, riskId), eq(a.id, id)));
  if (!row) throw notFound("Treatment action");
  return row;
}

async function assertTask(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(and(eq(tasks.id, id), eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)));
  if (!row) throw notFound("Task");
}

export async function saveRiskAction(
  db: Database,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  input: z.infer<typeof riskActionSchema>,
  id?: string,
) {
  return changeRisk(db, workspaceId, riskId, async (tx) => {
    const current = id ? await getRiskAction(tx, workspaceId, riskId, id) : null;
    if (input.taskId && input.taskId !== current?.taskId) await assertTask(tx, workspaceId, input.taskId);
    const a = riskRegisterActions;
    const values = {
      description: input.description,
      completedAt: input.completed ? (current?.completedAt ?? new Date()) : null,
      taskId: input.taskId,
    };
    const [row] = id
      ? await tx.update(a).set(values).where(eq(a.id, id)).returning()
      : await tx
          .insert(a)
          .values({ ...values, workspaceId, riskId })
          .returning();
    await recordRiskActivity(tx, workspaceId, riskId, actor, id ? "action_updated" : "action_added", row!.id);
    return row!;
  });
}

export async function createRiskTask(
  db: Database,
  workspaceId: string,
  riskId: string,
  id: string,
  actor: Actor,
  input: z.infer<typeof riskCreateTaskSchema>,
  onNotified?: Parameters<typeof createTask>[4],
) {
  let pending: Parameters<NonNullable<typeof onNotified>>[0] = [];
  const result = await changeRisk(db, workspaceId, riskId, async (tx) => {
    const action = await getRiskAction(tx, workspaceId, riskId, id);
    if (action.taskId)
      throw new ApiError(409, "task_already_linked", "This treatment action already has a linked task");
    const task = await createTask(
      tx,
      workspaceId,
      actor.id,
      input,
      (notifications) => {
        pending = notifications;
      },
      actor.source,
    );
    await tx.update(riskRegisterActions).set({ taskId: task.id }).where(eq(riskRegisterActions.id, id));
    await recordRiskActivity(tx, workspaceId, riskId, actor, "task_created", id);
    return { taskId: task.id };
  });
  if (pending.length) onNotified?.(pending);
  return result;
}

export async function removeRiskChild(
  db: Database,
  workspaceId: string,
  riskId: string,
  id: string,
  actor: Actor,
  kind: "control" | "action" | "reference",
  checkModule?: (kind: "objective" | "hse_record") => void,
) {
  return changeRisk(db, workspaceId, riskId, async (tx) => {
    const table =
      kind === "control"
        ? riskRegisterControls
        : kind === "action"
          ? riskRegisterActions
          : riskRegisterReferences;
    if (kind === "reference") {
      const ref = riskRegisterReferences;
      const [row] = await tx
        .select()
        .from(ref)
        .where(and(childScope(ref, workspaceId, riskId), eq(ref.id, id)));
      if (!row) throw notFound("Risk reference");
      checkModule?.(row.objectiveId ? "objective" : "hse_record");
    }
    const [row] = await tx
      .delete(table)
      .where(and(childScope(table, workspaceId, riskId), eq(table.id, id)))
      .returning({ id: table.id });
    if (!row) throw notFound("Risk " + kind);
    await recordRiskActivity(tx, workspaceId, riskId, actor, `${kind}_removed`, id);
    return { ok: true };
  });
}

export async function addRiskReference(
  db: Database,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  input: z.infer<typeof riskReferenceSchema>,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return changeRisk(db, workspaceId, riskId, async (tx) => {
    const objective = input.kind === "objective";
    const target = objective ? governanceObjectives : hseRecords;
    const [found] = await tx
      .select({ id: target.id })
      .from(target)
      .where(
        and(
          eq(target.id, input.targetId),
          eq(target.workspaceId, workspaceId),
          objective
            ? isNull(governanceObjectives.deletedAt)
            : facilityPredicate(access, hseRecords.facilityId, "optional"),
        ),
      );
    if (!found) throw notFound(objective ? "Governance objective" : "HSE register");
    const r = riskRegisterReferences;
    const values = objective ? { objectiveId: input.targetId } : { hseRecordId: input.targetId };
    const [row] = await tx
      .insert(r)
      .values({ ...values, workspaceId, riskId })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError(409, "reference_exists", "This record is already linked to the risk");
    await recordRiskActivity(tx, workspaceId, riskId, actor, "reference_added", row.id);
    return row;
  });
}

export async function recordRiskReview(
  db: Database,
  workspaceId: string,
  riskId: string,
  actor: Actor,
  input: z.infer<typeof riskReviewSchema>,
  today: string,
) {
  return changeRisk(db, workspaceId, riskId, async (tx, row) => {
    assertRevision(row.revision, input.revision);
    if (row.status === "closed")
      throw new ApiError(409, "risk_closed", "Reopen the risk before recording a review");
    const { matrix, revision: matrixRevision } = await getRiskMatrix(tx, workspaceId);
    assertRevision(matrixRevision, input.matrixRevision);
    const nextReviewOn = addDaysToIsoDate(today, row.reviewEveryDays);
    const [review] = await tx
      .insert(riskRegisterReviews)
      .values({
        workspaceId,
        riskId,
        actorId: actor.id,
        reviewedOn: today,
        nextReviewOn,
        notes: input.notes,
        scores: assess(matrix, input),
      })
      .returning();
    await tx
      .update(riskRegisterRisks)
      .set({
        nextReviewOn,
        inherent: input.inherent,
        residual: input.residual,
        revision: newId(),
        updatedAt: new Date(),
      })
      .where(eq(riskRegisterRisks.id, riskId));
    await recordRiskActivity(tx, workspaceId, riskId, actor, "review_recorded", review!.id);
    return review!;
  });
}

export async function listRiskReviews(db: Database, workspaceId: string, riskId: string, page: Page) {
  await getRiskRow(db, workspaceId, riskId);
  const r = riskRegisterReviews;
  return pageOf(
    await db
      .select()
      .from(r)
      .where(childScope(r, workspaceId, riskId))
      .orderBy(desc(r.createdAt), desc(r.id))
      .limit(page.limit + 1)
      .offset(page.offset),
    page,
  );
}

export async function listRiskActivity(db: Database, workspaceId: string, riskId: string, page: Page) {
  await getRiskRow(db, workspaceId, riskId);
  const a = riskRegisterActivity;
  return pageOf(
    await db
      .select()
      .from(a)
      .where(childScope(a, workspaceId, riskId))
      .orderBy(desc(a.createdAt), desc(a.id))
      .limit(page.limit + 1)
      .offset(page.offset),
    page,
  );
}

export async function risksDueForReview(db: Executor, workspaceId: string, today: string, cutoff: string) {
  const r = riskRegisterRisks;
  return db
    .select({ id: r.id, title: r.title, ownerId: r.ownerId, nextReviewOn: r.nextReviewOn })
    .from(r)
    .where(
      and(
        eq(r.workspaceId, workspaceId),
        ne(r.status, "closed"),
        gte(r.nextReviewOn, cutoff),
        lte(r.nextReviewOn, today),
      ),
    );
}
