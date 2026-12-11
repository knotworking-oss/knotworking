import { createHash } from "node:crypto";
import {
  ALL_FACILITIES,
  type FacilityAccess,
  type SyncChange,
  type JobCardsCreateInput,
  JOB_CARD_MAX_LOG_MINUTES,
  batchFactor,
  addDays,
  planJobSchedule,
  workingCalendar,
  workCentreStationMinutes,
  type JobScheduleRange,
  openBatchStatuses,
  blockingPrevious,
  expectedOperationMinutes,
  jobCardStatusLabels,
  newId,
  openJobCardStatuses,
  remainingFromPrevious,
  roundQuantity,
  stockAmount,
  stoppedTimer,
  workCentreCost,
  type JobCardCompleteInput,
  type JobCardExceptionInput,
  type JobCardExceptionResolveInput,
  type JobCardListQuery,
  type JobCardProgress,
  type JobCardQuantityInput,
  type JobCardTimeEntryInput,
  type JobCardTimerStartInput,
  type ProductionConsumptionInput,
  type ProductionOutputInput,
  type RoutingCreateInput,
  type RoutingDraftInput,
  type RoutingListQuery,
  type RoutingUpdateInput,
  type WorkCentreCreateInput,
  type WorkCentreListQuery,
  type WorkCentreUpdateInput,
} from "@knotworking/core";
import {
  facilities,
  items,
  jobCardExceptions,
  jobCardQuantities,
  jobCardRecords,
  jobCards,
  jobCardTimeLogs,
  lockWorkspaceLog,
  productionBatches,
  productionLines,
  productionRecords,
  recipes,
  recipeVersions,
  recordChanges,
  routingOperations,
  routings,
  routingVersions,
  stockLocations,
  stockLots,
  workCentres,
  type ChangeInput,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, inArray, isNull, gte, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { assertFacilityAccess, facilityPredicate, narrowFacilityAccess } from "../middleware/facilities";
import { assertActiveFacility, assertGroupWrite, chooseNewFacility } from "./production-facilities";
import { executeLedgerCommand } from "./ledger-command";
import { listNonWorkingDays, loadCalendar } from "./production-calendar";
import { shiftsOf } from "./production-lines";
import { findBatch, recordConsumption, recordOutput, userNames } from "./ports/production";
import { findItem, toBase } from "./ports/stock";

/**
 * Routings module (`routings`): discrete manufacturing on top of Production.
 *
 * - **Work centres** carry capacity (hours a day, stations) and a cost per hour. Archived, never
 *   deleted; an archived centre can't go into a new routing version.
 * - **Routings** are per bill of materials (recipe), versioned like the bill: one draft, one
 *   approved, earlier ones superseded. Approving is a person's sign-off (`manage`).
 * - **Job cards** are made from a batch's routing (its approved version), one per operation, with
 *   the expected minutes and the work centre's rate copied onto them. Time (timers or entries),
 *   good and scrap quantities are append-only and voided with a reason. An operation can't report
 *   more than the one before it passed as good, and can't complete before it.
 * - **Production stays the ledger.** Materials used and output made at an operation are posted as
 *   the batch's own consumption and output (`recordConsumption`, `recordOutput` with hooks), linked
 *   to the card in `job_card_records`, so tracing, QA release and costing read them as they always
 *   have. While the module is active, a batch with job cards completes only once every card has;
 *   cancelling the batch cancels its open cards. Without job cards, nothing about a batch changes.
 */

type WorkCentreRow = typeof workCentres.$inferSelect;
type RoutingRow = typeof routings.$inferSelect;
type VersionRow = typeof routingVersions.$inferSelect;
type OperationRow = typeof routingOperations.$inferSelect;
type CardRow = typeof jobCards.$inferSelect;
type BatchRow = typeof productionBatches.$inferSelect;

const like = (q: string) => `%${q.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

// ─── Sync changes (metadata only: no cost rates) ─────────────────────────────

const workCentreChange = (row: WorkCentreRow): ChangeInput => ({
  entity: "work_centre",
  facilityId: row.facilityId,
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    facilityId: row.facilityId,
    code: row.code,
    name: row.name,
    stations: row.stations,
    hoursPerDay: row.hoursPerDay,
    status: row.status,
    updatedAt: row.updatedAt,
  },
});
const routingChange = (row: RoutingRow): ChangeInput => ({
  entity: "routing",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    code: row.code,
    name: row.name,
    recipeId: row.recipeId,
    status: row.status,
    updatedAt: row.updatedAt,
  },
});
const versionChange = (row: VersionRow): ChangeInput => ({
  entity: "routing_version",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    routingId: row.routingId,
    versionNumber: row.versionNumber,
    status: row.status,
    updatedAt: row.updatedAt,
  },
});
const operationChange = (row: OperationRow): ChangeInput => ({
  entity: "routing_operation",
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    versionId: row.versionId,
    position: row.position,
    name: row.name,
    workCentreId: row.workCentreId,
    updatedAt: row.updatedAt,
  },
});
const cardChange = (row: CardRow, facilityId: string): ChangeInput => ({
  entity: "job_card",
  facilityId,
  entityId: row.id,
  action: "upsert",
  data: {
    id: row.id,
    batchId: row.batchId,
    facilityId,
    position: row.position,
    name: row.name,
    workCentreId: row.workCentreId,
    scheduledOn: row.scheduledOn,
    status: row.status,
    updatedAt: row.updatedAt,
  },
});

// ─── Work centres ────────────────────────────────────────────────────────────

const serializeWorkCentre = (row: WorkCentreRow) => ({
  id: row.id,
  facilityId: row.facilityId,
  facilityDefaulted: row.facilityDefaulted,
  code: row.code,
  name: row.name,
  description: row.description,
  hoursPerDay: row.hoursPerDay,
  stations: row.stations,
  /** Hours a day across every station: what the centre can load. */
  capacityHoursPerDay: Math.round(row.hoursPerDay * row.stations * 100) / 100,
  costPerHour: row.costPerHour,
  notes: row.notes,
  status: row.status,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

async function findWorkCentre(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [row] = await db
    .select()
    .from(workCentres)
    .where(
      and(
        eq(workCentres.id, id),
        eq(workCentres.workspaceId, workspaceId),
        isNull(workCentres.deletedAt),
        facilityPredicate(access, workCentres.facilityId),
      ),
    );
  if (!row) throw notFound("Work centre");
  return row;
}

async function assertWorkCentreCodeFree(db: Executor, workspaceId: string, code: string, exceptId?: string) {
  const [taken] = await db
    .select({ id: workCentres.id })
    .from(workCentres)
    .where(
      and(
        eq(workCentres.workspaceId, workspaceId),
        isNull(workCentres.deletedAt),
        sql`lower(${workCentres.code}) = lower(${code})`,
        exceptId ? ne(workCentres.id, exceptId) : undefined,
      ),
    );
  if (taken) throw new ApiError(409, "code_taken", `A work centre with code ${code} already exists`);
}

export async function listWorkCentres(
  db: Executor,
  workspaceId: string,
  query: WorkCentreListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(workCentres.workspaceId, workspaceId),
    isNull(workCentres.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), workCentres.facilityId),
  ];
  if (query.status !== "all") where.push(eq(workCentres.status, query.status));
  if (query.q) {
    where.push(
      or(
        sql`${workCentres.code} ilike ${like(query.q)} escape '!'`,
        sql`${workCentres.name} ilike ${like(query.q)} escape '!'`,
      ),
    );
  }
  const rows = await db
    .select()
    .from(workCentres)
    .where(and(...where))
    .orderBy(asc(workCentres.code), asc(workCentres.id))
    .limit(500);
  return { workCentres: rows.map(serializeWorkCentre) };
}

export async function getWorkCentre(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return serializeWorkCentre(await findWorkCentre(db, workspaceId, id, access));
}

export async function createWorkCentre(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: WorkCentreCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const { id, facilityId: requested, ...fields } = input;
    const facilityId = await chooseNewFacility(tx, workspaceId, actorId, access, requested, "work centre");
    await assertWorkCentreCodeFree(tx, workspaceId, input.code);
    const [row] = await tx
      .insert(workCentres)
      .values({ ...fields, ...(id ? { id } : {}), workspaceId, facilityId })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [workCentreChange(row!)]);
    return serializeWorkCentre(row!);
  });
}

export async function updateWorkCentre(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: WorkCentreUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await findWorkCentre(tx, workspaceId, id, access);
    assertFacilityAccess(access, current.facilityId, "write", "Work centre");
    const { facilityId = current.facilityId } = patch;
    assertFacilityAccess(access, facilityId, "write", "Facility");
    const moving = current.facilityId !== facilityId;
    if (moving || patch.status === "active") await assertActiveFacility(tx, workspaceId, facilityId);
    if (moving) {
      const [openCard] = await tx
        .select({ id: jobCards.id })
        .from(jobCards)
        .where(
          and(
            eq(jobCards.workspaceId, workspaceId),
            eq(jobCards.workCentreId, id),
            isNull(jobCards.deletedAt),
            inArray(jobCards.status, [...openJobCardStatuses]),
          ),
        )
        .limit(1);
      if (openCard)
        throw new ApiError(
          409,
          "work_centre_in_use",
          "Close or reassign open job cards before moving this work centre",
        );
    }
    if (patch.code !== undefined) await assertWorkCentreCodeFree(tx, workspaceId, patch.code, id);
    const [row] = await tx
      .update(workCentres)
      .set({
        ...patch,
        ...(patch.facilityId ? { facilityDefaulted: false } : {}),
      })
      .where(eq(workCentres.id, id))
      .returning();
    const changes = [workCentreChange(row!)];
    if (moving) {
      for (const site of [current.facilityId, facilityId])
        changes.push({
          entity: "facility_scope",
          entityId: site,
          action: "upsert",
          facilityId: site,
          data: { reason: "reassigned" },
        });
    }
    await recordChanges(tx, workspaceId, actorId, changes);
    return serializeWorkCentre(row!);
  });
}

// ─── Routings ────────────────────────────────────────────────────────────────

async function findRouting(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(routings)
    .where(and(eq(routings.id, id), eq(routings.workspaceId, workspaceId), isNull(routings.deletedAt)));
  if (!row) throw notFound("Routing");
  return row;
}

async function findRecipe(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(recipes)
    .where(and(eq(recipes.id, id), eq(recipes.workspaceId, workspaceId), isNull(recipes.deletedAt)));
  if (!row) throw notFound("Bill of materials");
  return row;
}

async function workCentresById(
  db: Executor,
  workspaceId: string,
  ids: string[],
  access: FacilityAccess = ALL_FACILITIES,
) {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return new Map<string, WorkCentreRow>();
  const rows = await db
    .select()
    .from(workCentres)
    .where(
      and(
        eq(workCentres.workspaceId, workspaceId),
        inArray(workCentres.id, wanted),
        facilityPredicate(access, workCentres.facilityId),
      ),
    );
  return new Map(rows.map((r) => [r.id, r]));
}

/** Shared operations and historical cards may point to a work centre the viewer cannot see. */
export async function hideInvisibleWorkCentreRefs(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess,
  changes: SyncChange[],
) {
  if (access.all) return changes;
  const refOf = (change: SyncChange) =>
    change.entity === "routing_operation" || change.entity === "job_card" ? change.data?.workCentreId : null;
  const ids = changes.map(refOf).filter((id): id is string => typeof id === "string");
  const visible = await workCentresById(db, workspaceId, ids, access);
  return changes.map((change) => {
    const ref = refOf(change);
    return typeof ref === "string" && !visible.has(ref)
      ? { ...change, data: { ...change.data, workCentreId: null } }
      : change;
  });
}

const workCentreRef = (row: WorkCentreRow | undefined) =>
  row ? { id: row.id, code: row.code, name: row.name, status: row.status, facilityId: row.facilityId } : null;

async function operationsOf(db: Executor, versionIds: string[]) {
  if (!versionIds.length) return [];
  return db
    .select()
    .from(routingOperations)
    .where(inArray(routingOperations.versionId, versionIds))
    .orderBy(asc(routingOperations.position));
}

/** A version with its operations, their work centres and what one yield of the bill expects. */
async function fullVersion(db: Executor, version: VersionRow, access: FacilityAccess) {
  const ops = await operationsOf(db, [version.id]);
  const centres = await workCentresById(
    db,
    version.workspaceId,
    ops.map((o) => o.workCentreId),
    access,
  );
  const names = await userNames(db, [version.approvedBy, version.createdBy]);
  const operations = ops.map((op) => {
    const centre = centres.get(op.workCentreId);
    const expected = expectedOperationMinutes(op, 1);
    return {
      id: op.id,
      position: op.position,
      name: op.name,
      workCentreId: centre?.id ?? null,
      workCentre: workCentreRef(centre),
      setupMinutes: op.setupMinutes,
      runMinutes: op.runMinutes,
      instructions: op.instructions,
      /** At the work centre's current rate, for one yield of the bill. */
      expectedCost: centre ? workCentreCost(expected.total, centre.costPerHour) : null,
    };
  });
  return {
    id: version.id,
    routingId: version.routingId,
    versionNumber: version.versionNumber,
    status: version.status,
    changeNote: version.changeNote,
    approvedAt: version.approvedAt,
    approvedBy: version.approvedBy
      ? { id: version.approvedBy, name: names.get(version.approvedBy) ?? null }
      : null,
    createdAt: version.createdAt,
    updatedAt: version.updatedAt,
    operations,
    totals: {
      setupMinutes: Math.round(operations.reduce((s, o) => s + o.setupMinutes, 0) * 100) / 100,
      runMinutes: Math.round(operations.reduce((s, o) => s + o.runMinutes, 0) * 100) / 100,
      expectedCost: operations.some((o) => o.expectedCost === null)
        ? null
        : round2(operations.reduce((s, o) => s + (o.expectedCost ?? 0), 0)),
    },
  };
}

async function versionsOf(db: Executor, routingId: string) {
  return db
    .select()
    .from(routingVersions)
    .where(and(eq(routingVersions.routingId, routingId), isNull(routingVersions.deletedAt)))
    .orderBy(desc(routingVersions.versionNumber));
}

const recipeRef = (row: typeof recipes.$inferSelect | undefined) =>
  row
    ? { id: row.id, code: row.code, name: row.name, status: row.status, outputItemId: row.outputItemId }
    : null;

export async function listRoutings(db: Executor, workspaceId: string, query: RoutingListQuery) {
  const where: (SQL | undefined)[] = [eq(routings.workspaceId, workspaceId), isNull(routings.deletedAt)];
  if (query.status !== "all") where.push(eq(routings.status, query.status));
  if (query.recipeId) where.push(eq(routings.recipeId, query.recipeId));
  if (query.q) {
    where.push(
      or(
        sql`${routings.code} ilike ${like(query.q)} escape '!'`,
        sql`${routings.name} ilike ${like(query.q)} escape '!'`,
        sql`${recipes.code} ilike ${like(query.q)} escape '!'`,
        sql`${recipes.name} ilike ${like(query.q)} escape '!'`,
      ),
    );
  }
  const [rows, [total]] = await Promise.all([
    db
      .select({ routing: routings, recipe: recipes })
      .from(routings)
      .innerJoin(recipes, eq(recipes.id, routings.recipeId))
      .where(and(...where))
      .orderBy(asc(routings.code), asc(routings.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(routings)
      .innerJoin(recipes, eq(recipes.id, routings.recipeId))
      .where(and(...where)),
  ]);
  const ids = rows.map((r) => r.routing.id);
  const versions = ids.length
    ? await db
        .select()
        .from(routingVersions)
        .where(and(inArray(routingVersions.routingId, ids), isNull(routingVersions.deletedAt)))
    : [];
  const opCounts = versions.length
    ? await db
        .select({ versionId: routingOperations.versionId, n: count() })
        .from(routingOperations)
        .where(
          inArray(
            routingOperations.versionId,
            versions.map((v) => v.id),
          ),
        )
        .groupBy(routingOperations.versionId)
    : [];
  const opsOf = new Map(opCounts.map((c) => [c.versionId, c.n]));
  return {
    routings: rows.map(({ routing, recipe }) => {
      const mine = versions.filter((v) => v.routingId === routing.id);
      const approved = mine.find((v) => v.status === "approved");
      const draft = mine.find((v) => v.status === "draft");
      return {
        id: routing.id,
        code: routing.code,
        name: routing.name,
        status: routing.status,
        recipe: recipeRef(recipe),
        approvedVersion: approved
          ? {
              id: approved.id,
              versionNumber: approved.versionNumber,
              operations: opsOf.get(approved.id) ?? 0,
            }
          : null,
        draftVersion: draft ? { id: draft.id, versionNumber: draft.versionNumber } : null,
        updatedAt: routing.updatedAt,
      };
    }),
    total: total?.n ?? 0,
    limit: query.limit,
    offset: query.offset,
  };
}

export async function getRouting(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const routing = await findRouting(db, workspaceId, id);
  const [recipe] = await db.select().from(recipes).where(eq(recipes.id, routing.recipeId));
  const versions = await versionsOf(db, id);
  return {
    id: routing.id,
    code: routing.code,
    name: routing.name,
    description: routing.description,
    status: routing.status,
    recipe: recipeRef(recipe),
    createdAt: routing.createdAt,
    updatedAt: routing.updatedAt,
    versions: await Promise.all(versions.map((v) => fullVersion(db, v, access))),
  };
}

async function assertRoutingCodeFree(db: Executor, workspaceId: string, code: string, exceptId?: string) {
  const [taken] = await db
    .select({ id: routings.id })
    .from(routings)
    .where(
      and(
        eq(routings.workspaceId, workspaceId),
        isNull(routings.deletedAt),
        sql`lower(${routings.code}) = lower(${code})`,
        exceptId ? ne(routings.id, exceptId) : undefined,
      ),
    );
  if (taken) throw new ApiError(409, "code_taken", `A routing with code ${code} already exists`);
}

/** Every operation's work centre must be a live, active centre of this workspace. */
async function assertWorkCentresUsable(db: Executor, workspaceId: string, ids: string[]) {
  const centres = await workCentresById(db, workspaceId, ids);
  for (const id of new Set(ids)) {
    const centre = centres.get(id);
    if (!centre || centre.workspaceId !== workspaceId || centre.deletedAt) throw notFound("Work centre");
    if (centre.status !== "active") {
      throw new ApiError(409, "work_centre_archived", `Work centre ${centre.code} is archived`);
    }
  }
}

async function draftOf(db: Executor, routingId: string) {
  const [draft] = await db
    .select()
    .from(routingVersions)
    .where(
      and(
        eq(routingVersions.routingId, routingId),
        eq(routingVersions.status, "draft"),
        isNull(routingVersions.deletedAt),
      ),
    );
  return draft ?? null;
}

async function saveDraftIn(
  tx: Transaction,
  workspaceId: string,
  actorId: string,
  routing: RoutingRow,
  input: RoutingDraftInput,
): Promise<{ version: VersionRow; changes: ChangeInput[] }> {
  if (routing.status === "archived") {
    throw new ApiError(409, "routing_archived", "This routing is archived; make it active before editing it");
  }
  await assertWorkCentresUsable(
    tx,
    workspaceId,
    input.operations.map((o) => o.workCentreId),
  );
  const changes: ChangeInput[] = [];
  let version = await draftOf(tx, routing.id);
  if (version) {
    const [updated] = await tx
      .update(routingVersions)
      .set({ changeNote: input.changeNote ?? null })
      .where(eq(routingVersions.id, version.id))
      .returning();
    version = updated!;
    const removed = await tx
      .delete(routingOperations)
      .where(eq(routingOperations.versionId, version.id))
      .returning({ id: routingOperations.id });
    changes.push(
      ...removed.map((r): ChangeInput => ({ entity: "routing_operation", entityId: r.id, action: "delete" })),
    );
  } else {
    const [latest] = await tx
      .select({ n: sql<number>`coalesce(max(${routingVersions.versionNumber}), 0)::int` })
      .from(routingVersions)
      .where(eq(routingVersions.routingId, routing.id));
    const [inserted] = await tx
      .insert(routingVersions)
      .values({
        workspaceId,
        routingId: routing.id,
        versionNumber: (latest?.n ?? 0) + 1,
        status: "draft",
        changeNote: input.changeNote ?? null,
        createdBy: actorId,
      })
      .returning();
    version = inserted!;
  }
  changes.push(versionChange(version));
  if (input.operations.length) {
    const inserted = await tx
      .insert(routingOperations)
      .values(
        input.operations.map((op, index) => ({
          workspaceId,
          versionId: version.id,
          position: index + 1,
          name: op.name,
          workCentreId: op.workCentreId,
          setupMinutes: op.setupMinutes,
          runMinutes: op.runMinutes,
          instructions: op.instructions ?? null,
        })),
      )
      .returning();
    changes.push(...inserted.map(operationChange));
  }
  return { version, changes };
}

export async function createRouting(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: RoutingCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const { draft, id, ...fields } = input;
  const routingId = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    await assertRoutingCodeFree(tx, workspaceId, fields.code);
    const recipe = await findRecipe(tx, workspaceId, fields.recipeId);
    if (recipe.status === "archived") throw badRequest(`${recipe.code} is archived`);
    const [existing] = await tx
      .select({ code: routings.code })
      .from(routings)
      .where(and(eq(routings.recipeId, recipe.id), isNull(routings.deletedAt)));
    if (existing) {
      throw new ApiError(409, "routing_exists", `${recipe.code} already has routing ${existing.code}`);
    }
    const [row] = await tx
      .insert(routings)
      .values({ ...fields, description: fields.description ?? null, ...(id ? { id } : {}), workspaceId })
      .returning();
    const changes: ChangeInput[] = [routingChange(row!)];
    if (draft) changes.push(...(await saveDraftIn(tx, workspaceId, actorId, row!, draft)).changes);
    await recordChanges(tx, workspaceId, actorId, changes);
    return row!.id;
  });
  return getRouting(db, workspaceId, routingId);
}

export async function updateRouting(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: RoutingUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    await findRouting(tx, workspaceId, id);
    if (patch.code !== undefined) await assertRoutingCodeFree(tx, workspaceId, patch.code, id);
    const [row] = await tx.update(routings).set(patch).where(eq(routings.id, id)).returning();
    await recordChanges(tx, workspaceId, actorId, [routingChange(row!)]);
  });
  return getRouting(db, workspaceId, id);
}

export async function saveRoutingDraft(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: RoutingDraftInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    const routing = await findRouting(tx, workspaceId, id);
    const { changes } = await saveDraftIn(tx, workspaceId, actorId, routing, input);
    await recordChanges(tx, workspaceId, actorId, changes);
  });
  return getRouting(db, workspaceId, id);
}

async function removeDraft(tx: Transaction, routingId: string): Promise<ChangeInput[]> {
  const draft = await draftOf(tx, routingId);
  if (!draft) return [];
  const ops = await tx
    .delete(routingOperations)
    .where(eq(routingOperations.versionId, draft.id))
    .returning({ id: routingOperations.id });
  await tx.delete(routingVersions).where(eq(routingVersions.id, draft.id));
  return [
    ...ops.map((o): ChangeInput => ({ entity: "routing_operation", entityId: o.id, action: "delete" })),
    { entity: "routing_version", entityId: draft.id, action: "delete" },
  ];
}

export async function discardRoutingDraft(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    await findRouting(tx, workspaceId, id);
    const changes = await removeDraft(tx, id);
    if (!changes.length) throw new ApiError(409, "no_draft", "This routing has no draft to discard");
    await recordChanges(tx, workspaceId, actorId, changes);
  });
}

/**
 * Approves the draft: it becomes the version job cards are made from, the previous approved one is
 * superseded, and who and when are kept. Job cards already made keep the version they came from.
 */
export async function approveRoutingDraft(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    const routing = await findRouting(tx, workspaceId, id);
    if (routing.status === "archived") {
      throw new ApiError(
        409,
        "routing_archived",
        "This routing is archived; make it active before approving",
      );
    }
    const draft = await draftOf(tx, id);
    if (!draft) throw new ApiError(409, "no_draft", "This routing has no draft to approve");
    const ops = await operationsOf(tx, [draft.id]);
    if (!ops.length) throw badRequest("A routing with no operations can't be approved");
    await assertWorkCentresUsable(
      tx,
      workspaceId,
      ops.map((o) => o.workCentreId),
    );
    const changes: ChangeInput[] = [];
    const [previous] = await tx
      .update(routingVersions)
      .set({ status: "superseded" })
      .where(
        and(
          eq(routingVersions.routingId, id),
          eq(routingVersions.status, "approved"),
          isNull(routingVersions.deletedAt),
        ),
      )
      .returning();
    if (previous) changes.push(versionChange(previous));
    const [approved] = await tx
      .update(routingVersions)
      .set({ status: "approved", approvedAt: new Date(), approvedBy: actorId })
      .where(eq(routingVersions.id, draft.id))
      .returning();
    changes.push(versionChange(approved!));
    await recordChanges(tx, workspaceId, actorId, changes);
  });
  return getRouting(db, workspaceId, id);
}

/** Soft delete; a routing that has ever been approved can only be archived. */
export async function deleteRouting(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertGroupWrite(access);
    await findRouting(tx, workspaceId, id);
    const [released] = await tx
      .select({ id: routingVersions.id })
      .from(routingVersions)
      .where(
        and(
          eq(routingVersions.routingId, id),
          inArray(routingVersions.status, ["approved", "superseded"]),
          isNull(routingVersions.deletedAt),
        ),
      );
    if (released) {
      throw new ApiError(
        409,
        "routing_approved",
        "This routing has an approved version and can't be deleted; archive it instead",
      );
    }
    const changes = await removeDraft(tx, id);
    await tx.update(routings).set({ deletedAt: new Date() }).where(eq(routings.id, id));
    await recordChanges(tx, workspaceId, actorId, [
      ...changes,
      { entity: "routing", entityId: id, action: "delete" },
    ]);
  });
}

// ─── Job cards: progress ─────────────────────────────────────────────────────

interface CardProgress extends JobCardProgress {
  minutes: number;
  runningTimers: number;
  openExceptions: number;
}

/** Finished, non-voided time is the source of recorded operation cost. */
const recordedCardTime = (db: Executor, cards: SQL | undefined) =>
  db
    .select({
      id: jobCardTimeLogs.jobCardId,
      minutes:
        sql<string>`coalesce(sum(${jobCardTimeLogs.minutes}) filter (where ${jobCardTimeLogs.endedAt} is not null), 0)`.as(
          "minutes",
        ),
      running: sql<number>`(count(*) filter (where ${jobCardTimeLogs.endedAt} is null))::int`.as("running"),
    })
    .from(jobCardTimeLogs)
    .where(and(cards, isNull(jobCardTimeLogs.voidedAt)))
    .groupBy(jobCardTimeLogs.jobCardId);

export async function recordedOperationsByBatch(
  db: Executor,
  workspaceId: string,
  batchIds: string[],
  access: FacilityAccess = ALL_FACILITIES,
) {
  const costs = new Map<string, { cost: number; running: boolean }>();
  if (!batchIds.length) return costs;
  const cards = db
    .select({ id: jobCards.id, batchId: jobCards.batchId, rate: jobCards.costPerHour })
    .from(jobCards)
    .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
    .where(
      and(
        eq(jobCards.workspaceId, workspaceId),
        inArray(jobCards.batchId, batchIds),
        eq(productionBatches.workspaceId, workspaceId),
        isNull(productionBatches.deletedAt),
        facilityPredicate(access, productionBatches.facilityId),
        isNull(jobCards.deletedAt),
      ),
    )
    .as("cost_cards");
  const time = recordedCardTime(
    db,
    and(
      eq(jobCardTimeLogs.workspaceId, workspaceId),
      inArray(jobCardTimeLogs.jobCardId, db.select({ id: cards.id }).from(cards)),
    ),
  ).as("cost_time");
  const rows = await db
    .select({ batchId: cards.batchId, rate: cards.rate, minutes: time.minutes, running: time.running })
    .from(cards)
    .innerJoin(time, eq(time.id, cards.id));
  for (const row of rows) {
    const previous = costs.get(row.batchId);
    costs.set(row.batchId, {
      cost: round2((previous?.cost ?? 0) + workCentreCost(num(row.minutes), row.rate)),
      running: Boolean(previous?.running || row.running),
    });
  }
  return costs;
}

/** Good, scrap, minutes, running timers and open exceptions of each card (voided rows left out). */
async function progressOf(db: Executor, cards: readonly CardRow[]): Promise<Map<string, CardProgress>> {
  const ids = cards.map((c) => c.id);
  const out = new Map<string, CardProgress>(
    cards.map((c) => [
      c.id,
      {
        position: c.position,
        status: c.status,
        good: 0,
        scrap: 0,
        minutes: 0,
        runningTimers: 0,
        openExceptions: 0,
      },
    ]),
  );
  if (!ids.length) return out;
  const [quantities, time, exceptions] = await Promise.all([
    db
      .select({
        id: jobCardQuantities.jobCardId,
        good: sql<string>`coalesce(sum(${jobCardQuantities.good}), 0)`,
        scrap: sql<string>`coalesce(sum(${jobCardQuantities.scrap}), 0)`,
      })
      .from(jobCardQuantities)
      .where(and(inArray(jobCardQuantities.jobCardId, ids), isNull(jobCardQuantities.voidedAt)))
      .groupBy(jobCardQuantities.jobCardId),
    recordedCardTime(db, inArray(jobCardTimeLogs.jobCardId, ids)),
    db
      .select({ id: jobCardExceptions.jobCardId, n: count() })
      .from(jobCardExceptions)
      .where(and(inArray(jobCardExceptions.jobCardId, ids), eq(jobCardExceptions.status, "open")))
      .groupBy(jobCardExceptions.jobCardId),
  ]);
  for (const q of quantities) {
    const p = out.get(q.id)!;
    p.good = roundQuantity(num(q.good));
    p.scrap = roundQuantity(num(q.scrap));
  }
  for (const t of time) {
    const p = out.get(t.id)!;
    p.minutes = num(t.minutes);
    p.runningTimers = t.running;
  }
  for (const e of exceptions) out.get(e.id)!.openExceptions = e.n;
  return out;
}

async function liveCardsOfBatch(db: Executor, batchId: string) {
  return db
    .select()
    .from(jobCards)
    .where(and(eq(jobCards.batchId, batchId), isNull(jobCards.deletedAt), ne(jobCards.status, "cancelled")))
    .orderBy(asc(jobCards.position));
}

async function outputItemsOf(db: Executor, itemIds: string[]) {
  const wanted = [...new Set(itemIds)];
  if (!wanted.length) return new Map<string, typeof items.$inferSelect>();
  const rows = await db.select().from(items).where(inArray(items.id, wanted));
  return new Map(rows.map((r) => [r.id, r]));
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

function serializeCard(
  card: CardRow,
  progress: CardProgress,
  output: typeof items.$inferSelect,
  centre: WorkCentreRow | undefined,
  batch: Pick<BatchRow, "id" | "batchCode" | "status" | "facilityId">,
) {
  const expectedMinutes = round2(card.expectedSetupMinutes + card.expectedRunMinutes);
  return {
    id: card.id,
    batchId: card.batchId,
    facilityId: batch.facilityId,
    batch: { id: batch.id, batchCode: batch.batchCode, status: batch.status },
    routingVersionId: card.routingVersionId,
    operationId: card.operationId,
    position: card.position,
    name: card.name,
    scheduledOn: card.scheduledOn,
    status: card.status,
    statusLabel: jobCardStatusLabels[card.status],
    workCentre: workCentreRef(centre),
    plannedQuantity: stockAmount(card.plannedQuantity, output),
    good: stockAmount(progress.good, output),
    scrap: stockAmount(progress.scrap, output),
    expected: {
      setupMinutes: card.expectedSetupMinutes,
      runMinutes: card.expectedRunMinutes,
      totalMinutes: expectedMinutes,
    },
    actualMinutes: progress.minutes,
    runningTimers: progress.runningTimers,
    openExceptions: progress.openExceptions,
    costPerHour: centre ? card.costPerHour : null,
    expectedCost: workCentreCost(expectedMinutes, card.costPerHour),
    actualCost: workCentreCost(progress.minutes, card.costPerHour),
    startedAt: card.startedAt,
    completedAt: card.completedAt,
    completionNote: card.completionNote,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  };
}

type CardView = ReturnType<typeof serializeCard>;

/**
 * A batch's operations cost and progress: the work-centre time costed at each card's rate. Actual
 * minutes and cost include `cancelled` cards that have time on them (the batch was cancelled, or
 * closed with them open): that time was worked, so it stays in the cost.
 */
function summarize(cards: readonly CardView[], cancelled: readonly CardView[] = []) {
  const last = cards.at(-1);
  const minutes = (list: readonly CardView[]) => round2(list.reduce((s, c) => s + c.actualMinutes, 0));
  const cost = (list: readonly CardView[]) => round2(list.reduce((s, c) => s + c.actualCost, 0));
  return {
    cards: cards.length,
    completed: cards.filter((c) => c.status === "completed").length,
    expectedMinutes: round2(cards.reduce((s, c) => s + c.expected.totalMinutes, 0)),
    actualMinutes: round2(minutes(cards) + minutes(cancelled)),
    expectedCost: round2(cards.reduce((s, c) => s + c.expectedCost, 0)),
    actualCost: round2(cost(cards) + cost(cancelled)),
    /** Of the actual figures, what cancelled cards carry. */
    cancelled: { cards: cancelled.length, actualMinutes: minutes(cancelled), actualCost: cost(cancelled) },
    /** What the last operation passed as good: the batch's finished quantity so far. */
    finishedGood: last ? last.good : null,
    scrap: cards.length ? round2(cards.reduce((s, c) => s + c.scrap.base, 0)) : 0,
  };
}

/** A batch's cancelled cards that still carry time (time logs not voided). */
async function cancelledCardsWithTime(db: Executor, batchId: string) {
  return db
    .select()
    .from(jobCards)
    .where(
      and(
        eq(jobCards.batchId, batchId),
        isNull(jobCards.deletedAt),
        eq(jobCards.status, "cancelled"),
        sql`exists (select 1 from ${jobCardTimeLogs} where ${jobCardTimeLogs.jobCardId} = ${jobCards.id} and ${jobCardTimeLogs.voidedAt} is null and ${jobCardTimeLogs.minutes} > 0)`,
      ),
    )
    .orderBy(asc(jobCards.position), asc(jobCards.createdAt));
}

/** A batch's live cards in operation order, and its cancelled cards that carry time (for cost). */
async function batchCards(db: Executor, batch: BatchRow, access: FacilityAccess) {
  const [live, cancelled] = await Promise.all([
    liveCardsOfBatch(db, batch.id),
    cancelledCardsWithTime(db, batch.id),
  ]);
  const all = [...live, ...cancelled];
  const [progress, centres, outputs] = await Promise.all([
    progressOf(db, all),
    workCentresById(
      db,
      batch.workspaceId,
      all.map((c) => c.workCentreId),
      access,
    ),
    outputItemsOf(db, [batch.outputItemId]),
  ]);
  const output = outputs.get(batch.outputItemId)!;
  const view = (c: CardRow) =>
    serializeCard(c, progress.get(c.id)!, output, centres.get(c.workCentreId), batch);
  return { cards: live.map(view), cancelled: cancelled.map(view) };
}

async function approvedVersionOf(db: Executor, routingId: string) {
  const [version] = await db
    .select()
    .from(routingVersions)
    .where(
      and(
        eq(routingVersions.routingId, routingId),
        eq(routingVersions.status, "approved"),
        isNull(routingVersions.deletedAt),
      ),
    );
  return version;
}

/** A batch's job cards in operation order, with the operations cost so far. */
export async function listBatchJobCards(
  db: Executor,
  workspaceId: string,
  batchId: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const batch = await findBatch(db, workspaceId, batchId);
  assertFacilityAccess(access, batch.facilityId, "read", "Batch");
  const { cards, cancelled } = await batchCards(db, batch, access);
  const [routing] = await db
    .select({ id: routings.id, code: routings.code, name: routings.name, status: routings.status })
    .from(routings)
    .where(and(eq(routings.recipeId, batch.recipeId), isNull(routings.deletedAt)));
  const version =
    !cards.length && routing?.status === "active" ? await approvedVersionOf(db, routing.id) : null;
  const operations = version ? await operationsOf(db, [version.id]) : [];
  const centres = await workCentresById(
    db,
    workspaceId,
    operations.map((op) => op.workCentreId),
    access,
  );
  return {
    batch: { id: batch.id, batchCode: batch.batchCode, status: batch.status, facilityId: batch.facilityId },
    routing: routing ?? null,
    approvedOperations: operations.map((op) => {
      const centre = centres.get(op.workCentreId);
      return {
        id: op.id,
        position: op.position,
        name: op.name,
        workCentreId:
          centre?.facilityId === batch.facilityId && centre.status === "active" && !centre.deletedAt
            ? centre.id
            : null,
      };
    }),
    jobCards: cards,
    summary: summarize(cards, cancelled),
  };
}

/**
 * The work-centre cost a batch carries from its job cards, for Costing: `null` when it has none.
 * Actual minutes are finished time logs; running timers count once stopped. Cancelled cards with
 * time on them are costed too (listed after the live ones, `status: "cancelled"`).
 */
export async function batchOperationsCost(
  db: Executor,
  workspaceId: string,
  batchId: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const batch = await findBatch(db, workspaceId, batchId);
  assertFacilityAccess(access, batch.facilityId, "read", "Batch");
  const { cards, cancelled } = await batchCards(db, batch, access);
  if (!cards.length && !cancelled.length) return null;
  return {
    ...summarize(cards, cancelled),
    operations: [...cards, ...cancelled].map((c) => ({
      jobCardId: c.id,
      position: c.position,
      name: c.name,
      status: c.status,
      workCentre: c.workCentre,
      costPerHour: c.costPerHour,
      expectedMinutes: c.expected.totalMinutes,
      actualMinutes: c.actualMinutes,
      expectedCost: c.expectedCost,
      actualCost: c.actualCost,
    })),
  };
}

const scheduleBatchFilter = (workspaceId: string, access: FacilityAccess) =>
  and(
    eq(productionBatches.workspaceId, workspaceId),
    isNull(productionBatches.deletedAt),
    ne(productionBatches.status, "cancelled"),
    facilityPredicate(access, productionBatches.facilityId),
  );

const unscheduledFilter = and(
  isNull(jobCards.scheduledOn),
  inArray(jobCards.status, [...openJobCardStatuses]),
  inArray(productionBatches.status, [...openBatchStatuses]),
);

export async function getWorkCentreSchedule(
  db: Executor,
  workspaceId: string,
  { day, facilityIds }: { day: string; facilityIds?: string[] },
  access: FacilityAccess = ALL_FACILITIES,
) {
  const effective = narrowFacilityAccess(access, facilityIds);
  const duration = sql`${jobCards.expectedSetupMinutes} + ${jobCards.expectedRunMinutes}`;
  const [centres, loads, calendar] = await Promise.all([
    db
      .select({ centre: workCentres, facilityStatus: facilities.status })
      .from(workCentres)
      .innerJoin(
        facilities,
        and(eq(facilities.id, workCentres.facilityId), eq(facilities.workspaceId, workspaceId)),
      )
      .where(
        and(
          eq(workCentres.workspaceId, workspaceId),
          isNull(workCentres.deletedAt),
          facilityPredicate(effective, workCentres.facilityId),
        ),
      )
      .orderBy(asc(workCentres.code)),
    db
      .select({
        centreId: jobCards.workCentreId,
        day: jobCards.scheduledOn,
        cards: count(),
        plannedMinutes: sql<string>`sum(${duration})`,
        withoutDuration: sql<number>`(count(*) filter (where (${duration}) = 0))::int`,
        withoutRate: sql<number>`(count(*) filter (where ${jobCards.costPerHour} = 0))::int`,
      })
      .from(jobCards)
      .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
      .innerJoin(
        workCentres,
        and(
          eq(workCentres.id, jobCards.workCentreId),
          eq(workCentres.workspaceId, workspaceId),
          eq(workCentres.facilityId, productionBatches.facilityId),
        ),
      )
      .where(
        and(
          eq(jobCards.workspaceId, workspaceId),
          isNull(jobCards.deletedAt),
          ne(jobCards.status, "cancelled"),
          scheduleBatchFilter(workspaceId, effective),
          or(eq(jobCards.scheduledOn, day), unscheduledFilter),
        ),
      )
      .groupBy(jobCards.workCentreId, jobCards.scheduledOn),
    loadCalendar(db, workspaceId, day, day),
  ]);
  const scheduled = new Map(loads.filter((r) => r.day !== null).map((r) => [r.centreId, r]));
  const backlog = new Map(loads.filter((r) => r.day === null).map((r) => [r.centreId, r]));
  return {
    day,
    dayOff: calendar.dayOff(day),
    centres: centres.flatMap(({ centre, facilityStatus }) => {
      const load = scheduled.get(centre.id);
      const unscheduled = backlog.get(centre.id);
      if (centre.status === "archived" && !load && !unscheduled) return [];
      const capacityMinutes = calendar.dayOff(day)
        ? 0
        : round2(
            workCentreStationMinutes({
              ...centre,
              active: centre.status === "active" && facilityStatus === "active",
            }) * centre.stations,
          );
      const plannedMinutes = num(load?.plannedMinutes);
      return [
        {
          id: centre.id,
          facilityId: centre.facilityId,
          code: centre.code,
          name: centre.name,
          status: centre.status,
          stations: centre.stations,
          capacityMinutes,
          plannedMinutes,
          overloadMinutes: round2(Math.max(0, plannedMinutes - capacityMinutes)),
          scheduled: load?.cards ?? 0,
          withoutDuration: load?.withoutDuration ?? 0,
          withoutRate: load?.withoutRate ?? 0,
          unscheduled: unscheduled?.cards ?? 0,
          unscheduledWithoutDuration: unscheduled?.withoutDuration ?? 0,
          unscheduledWithoutRate: unscheduled?.withoutRate ?? 0,
        },
      ];
    }),
  };
}

const MAX_PLANNING_CARDS = 5000;

async function buildJobSchedule(
  tx: Transaction,
  workspaceId: string,
  range: JobScheduleRange,
  access: FacilityAccess,
) {
  const effective = narrowFacilityAccess(access, range.facilityIds);
  const previousDay = addDays(range.from, -1);
  const nextDay = addDays(range.to, 1);
  const rows = await tx
    .select({
      id: jobCards.id,
      name: jobCards.name,
      batchId: jobCards.batchId,
      batchCode: productionBatches.batchCode,
      batchStatus: productionBatches.status,
      position: jobCards.position,
      plannedOn: productionBatches.plannedOn,
      centreId: workCentres.id,
      facilityId: productionBatches.facilityId,
      lineId: productionLines.id,
      status: jobCards.status,
      scheduledOn: jobCards.scheduledOn,
      setup: jobCards.expectedSetupMinutes,
      run: jobCards.expectedRunMinutes,
    })
    .from(jobCards)
    .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
    .leftJoin(
      workCentres,
      and(
        eq(workCentres.id, jobCards.workCentreId),
        eq(workCentres.workspaceId, workspaceId),
        eq(workCentres.facilityId, productionBatches.facilityId),
        isNull(workCentres.deletedAt),
      ),
    )
    .leftJoin(
      productionLines,
      and(
        eq(productionLines.id, productionBatches.lineId),
        eq(productionLines.workspaceId, workspaceId),
        eq(productionLines.facilityId, productionBatches.facilityId),
      ),
    )
    .where(
      and(
        eq(jobCards.workspaceId, workspaceId),
        isNull(jobCards.deletedAt),
        ne(jobCards.status, "cancelled"),
        scheduleBatchFilter(workspaceId, effective),
        or(
          and(gte(jobCards.scheduledOn, previousDay), lte(jobCards.scheduledOn, nextDay)),
          and(
            inArray(productionBatches.status, [...openBatchStatuses]),
            or(lte(productionBatches.plannedOn, range.to), eq(jobCards.status, "in_progress")),
          ),
        ),
      ),
    )
    .orderBy(
      asc(productionBatches.plannedOn),
      asc(productionBatches.batchCode),
      asc(jobCards.position),
      asc(jobCards.id),
    )
    .limit(MAX_PLANNING_CARDS + 1);
  if (rows.length > MAX_PLANNING_CARDS) {
    throw new ApiError(
      409,
      "schedule_too_large",
      "This plan exceeds 5,000 job cards. Close finished batches or shorten the date range.",
    );
  }
  const cards = rows.map(({ setup, run, batchStatus, ...card }) => ({
    ...card,
    centreId: card.centreId ?? card.id,
    batchOpen: openBatchStatuses.some((status) => status === batchStatus),
    minutes: round2(setup + run),
  }));
  const centreIds = [...new Set(cards.map((c) => c.centreId))];
  const lineIds = [...new Set(cards.flatMap((c) => (c.lineId ? [c.lineId] : [])))];
  const [centres, lineRows, days] = await Promise.all([
    tx
      .select({
        id: workCentres.id,
        code: workCentres.code,
        hoursPerDay: workCentres.hoursPerDay,
        stations: workCentres.stations,
        active: sql<boolean>`${workCentres.status} = 'active' and ${facilities.status} = 'active'`,
      })
      .from(workCentres)
      .innerJoin(
        facilities,
        and(eq(facilities.id, workCentres.facilityId), eq(facilities.workspaceId, workspaceId)),
      )
      .where(
        and(
          eq(workCentres.workspaceId, workspaceId),
          isNull(workCentres.deletedAt),
          inArray(workCentres.id, centreIds),
        ),
      )
      .orderBy(asc(workCentres.id)),
    tx
      .select({
        id: productionLines.id,
        active: productionLines.active,
        hoursPerDay: productionLines.hoursPerDay,
      })
      .from(productionLines)
      .where(
        and(
          eq(productionLines.workspaceId, workspaceId),
          isNull(productionLines.deletedAt),
          inArray(productionLines.id, lineIds),
        ),
      )
      .orderBy(asc(productionLines.id)),
    listNonWorkingDays(tx, workspaceId, { from: previousDay, to: nextDay }, effective),
  ]);
  const shifts = await shiftsOf(
    tx,
    lineRows.map((line) => line.id),
  );
  const lines = lineRows.map((line) => ({ ...line, shifts: shifts.get(line.id) ?? [] }));
  const relevantDays = days.days.filter((d) => !d.lineId || lineIds.includes(d.lineId));
  const plan = planJobSchedule(range, cards, centres, lines, workingCalendar(relevantDays));
  const revision = createHash("sha256")
    .update(JSON.stringify([workspaceId, range.from, range.to, rows, centres, lines, relevantDays, plan]))
    .digest("hex");
  const facilityByCard = new Map(rows.map((r) => [r.id, r.facilityId]));
  const withFacility = <T extends { id: string }>(entry: T) => ({
    ...entry,
    facilityId: facilityByCard.get(entry.id)!,
  });
  return {
    ...plan,
    proposals: plan.proposals.map(withFacility),
    issues: plan.issues.map(withFacility),
    revision,
  };
}

export async function previewJobSchedule(
  db: Database,
  workspaceId: string,
  range: JobScheduleRange,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    return buildJobSchedule(tx, workspaceId, range, access);
  });
}

export async function applyJobSchedule(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: JobScheduleRange & { revision: string },
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const plan = await buildJobSchedule(tx, workspaceId, input, access);
    if (input.revision !== plan.revision) {
      throw new ApiError(
        409,
        "job_schedule_stale",
        "The schedule changed. Preview it again before applying.",
      );
    }
    const changes: ChangeInput[] = [];
    const byDate = new Map<string, string[]>();
    const facilityByCard = new Map(plan.proposals.map((proposal) => [proposal.id, proposal.facilityId]));
    for (const { id, day, facilityId } of plan.proposals) {
      assertFacilityAccess(access, facilityId, "write", "Job card");
      const ids = byDate.get(day) ?? [];
      ids.push(id);
      byDate.set(day, ids);
    }
    for (const facilityId of new Set(facilityByCard.values())) {
      await assertActiveFacility(tx, workspaceId, facilityId);
    }
    const now = new Date();
    for (const [day, ids] of byDate) {
      const updated = await tx
        .update(jobCards)
        .set({ scheduledOn: day, updatedAt: now })
        .where(
          and(
            eq(jobCards.workspaceId, workspaceId),
            inArray(jobCards.id, ids),
            isNull(jobCards.deletedAt),
            eq(jobCards.status, "pending"),
            isNull(jobCards.scheduledOn),
          ),
        )
        .returning();
      if (updated.length !== ids.length) {
        throw new ApiError(
          409,
          "job_schedule_stale",
          "The schedule changed. Preview it again before applying.",
        );
      }
      changes.push(...updated.map((row) => cardChange(row, facilityByCard.get(row.id)!)));
    }
    await recordChanges(tx, workspaceId, actorId, changes);
    return { applied: changes.length };
  });
}

/** A job card's actual work centre must be active and at the batch's facility. */
function requireLocalWorkCentre(batch: BatchRow, centre: WorkCentreRow | undefined, access: FacilityAccess) {
  if (!centre || centre.deletedAt) throw notFound("Work centre");
  assertFacilityAccess(access, centre.facilityId, "write", "Work centre");
  if (centre.facilityId !== batch.facilityId) {
    throw new ApiError(409, "work_centre_facility_mismatch", "Choose a work centre at the batch's facility");
  }
  if (centre.status === "archived") {
    throw new ApiError(409, "work_centre_archived", "Restore this work centre before assigning work to it");
  }
}

export async function setJobCardSchedule(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  { scheduledOn, workCentreId }: { scheduledOn: string | null; workCentreId?: string },
  access: FacilityAccess = ALL_FACILITIES,
) {
  return db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access, { batchRunning: false });
    const reassigning = workCentreId !== undefined && workCentreId !== card.workCentreId;
    if (!reassigning && card.scheduledOn === scheduledOn) return { scheduledOn };
    const centre =
      scheduledOn || reassigning
        ? await findWorkCentre(tx, workspaceId, workCentreId ?? card.workCentreId, access)
        : null;
    if (centre) {
      requireLocalWorkCentre(batch, centre, access);
      await assertActiveFacility(tx, workspaceId, batch.facilityId);
    }
    if (reassigning && card.status !== "pending") {
      throw new ApiError(409, "job_card_started", "Only a pending job card can change work centre");
    }
    const [updated] = await tx
      .update(jobCards)
      .set({
        scheduledOn,
        ...(reassigning && centre ? { workCentreId: centre.id, costPerHour: centre.costPerHour } : {}),
        updatedAt: new Date(),
      })
      .where(eq(jobCards.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [cardChange(updated!, batch.facilityId)]);
    return { scheduledOn };
  });
}

export async function listJobCards(
  db: Executor,
  workspaceId: string,
  query: JobCardListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const effective = narrowFacilityAccess(access, query.facilityIds);
  const where: (SQL | undefined)[] = [
    eq(jobCards.workspaceId, workspaceId),
    isNull(jobCards.deletedAt),
    eq(productionBatches.workspaceId, workspaceId),
    isNull(productionBatches.deletedAt),
    facilityPredicate(effective, productionBatches.facilityId),
  ];
  if (query.status === "open") where.push(inArray(jobCards.status, [...openJobCardStatuses]));
  else if (query.status !== "all") where.push(eq(jobCards.status, query.status));
  if (query.batchId) where.push(eq(jobCards.batchId, query.batchId));
  if (query.workCentreId)
    where.push(
      inArray(
        jobCards.workCentreId,
        db
          .select({ id: workCentres.id })
          .from(workCentres)
          .where(
            and(
              eq(workCentres.id, query.workCentreId),
              eq(workCentres.workspaceId, workspaceId),
              isNull(workCentres.deletedAt),
              facilityPredicate(access, workCentres.facilityId),
              query.scheduledOn ? eq(workCentres.facilityId, productionBatches.facilityId) : undefined,
            ),
          ),
      ),
    );
  if (query.scheduledOn) {
    where.push(
      scheduleBatchFilter(workspaceId, effective),
      ne(jobCards.status, "cancelled"),
      query.scheduledOn === "unscheduled" ? unscheduledFilter : eq(jobCards.scheduledOn, query.scheduledOn),
    );
  }
  const [rows, [total]] = await Promise.all([
    db
      .select({ card: jobCards, batch: productionBatches })
      .from(jobCards)
      .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
      .where(and(...where))
      .orderBy(desc(productionBatches.plannedOn), asc(productionBatches.batchCode), asc(jobCards.position))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(jobCards)
      .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
      .where(and(...where)),
  ]);
  const cards = rows.map((r) => r.card);
  const [progress, centres, outputs] = await Promise.all([
    progressOf(db, cards),
    workCentresById(
      db,
      workspaceId,
      cards.map((c) => c.workCentreId),
      access,
    ),
    outputItemsOf(
      db,
      rows.map((r) => r.batch.outputItemId),
    ),
  ]);
  return {
    jobCards: rows.map(({ card, batch }) => ({
      ...serializeCard(
        card,
        progress.get(card.id)!,
        outputs.get(batch.outputItemId)!,
        centres.get(card.workCentreId),
        batch,
      ),
      plannedOn: batch.plannedOn,
    })),
    total: total?.n ?? 0,
    limit: query.limit,
    offset: query.offset,
  };
}

async function findCard(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(jobCards)
    .where(and(eq(jobCards.id, id), eq(jobCards.workspaceId, workspaceId), isNull(jobCards.deletedAt)));
  if (!row) throw notFound("Job card");
  return row;
}

async function cardAtFacility(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess,
  needed: "read" | "write",
) {
  const card = await findCard(db, workspaceId, id);
  const batch = await findBatch(db, workspaceId, card.batchId);
  assertFacilityAccess(access, batch.facilityId, needed, "Job card");
  return { card, batch };
}

/** Net output (reversals netted off) posted from a card's linked output records. */
async function linkedOutput(db: Executor, cardId: string) {
  const linked = db
    .select({ id: jobCardRecords.productionRecordId })
    .from(jobCardRecords)
    .where(eq(jobCardRecords.jobCardId, cardId));
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${productionRecords.quantity}), 0)` })
    .from(productionRecords)
    .where(
      and(
        eq(productionRecords.kind, "output"),
        or(inArray(productionRecords.id, linked), inArray(productionRecords.reversesRecordId, linked)),
      ),
    );
  return roundQuantity(num(row?.total));
}

/** A job card in full: its sequence, time, quantities, exceptions and the batch records it posted. */
export async function getJobCard(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const { card, batch } = await cardAtFacility(db, workspaceId, id, access, "read");
  const siblings = await liveCardsOfBatch(db, batch.id);
  const all = card.status === "cancelled" ? [...siblings, card] : siblings;
  const [progress, centres, outputs] = await Promise.all([
    progressOf(db, all),
    workCentresById(
      db,
      batch.workspaceId,
      all.map((c) => c.workCentreId),
      access,
    ),
    outputItemsOf(db, [batch.outputItemId]),
  ]);
  const output = outputs.get(batch.outputItemId)!;
  const [operation] = await db
    .select({ instructions: routingOperations.instructions })
    .from(routingOperations)
    .where(eq(routingOperations.id, card.operationId));
  const [logs, quantities, exceptions, records] = await Promise.all([
    db
      .select()
      .from(jobCardTimeLogs)
      .where(eq(jobCardTimeLogs.jobCardId, id))
      .orderBy(asc(jobCardTimeLogs.startedAt), asc(jobCardTimeLogs.id)),
    db
      .select()
      .from(jobCardQuantities)
      .where(eq(jobCardQuantities.jobCardId, id))
      .orderBy(asc(jobCardQuantities.createdAt), asc(jobCardQuantities.id)),
    db
      .select()
      .from(jobCardExceptions)
      .where(eq(jobCardExceptions.jobCardId, id))
      .orderBy(asc(jobCardExceptions.createdAt), asc(jobCardExceptions.id)),
    db
      .select({ record: productionRecords, lotCode: stockLots.lotCode })
      .from(jobCardRecords)
      .innerJoin(productionRecords, eq(productionRecords.id, jobCardRecords.productionRecordId))
      .innerJoin(stockLots, eq(stockLots.id, productionRecords.lotId))
      .innerJoin(stockLocations, eq(stockLocations.id, productionRecords.locationId))
      .where(and(eq(jobCardRecords.jobCardId, id), facilityPredicate(access, stockLocations.facilityId)))
      .orderBy(asc(productionRecords.occurredAt), asc(productionRecords.id)),
  ]);
  const recordItems = await outputItemsOf(
    db,
    records.map((r) => r.record.itemId),
  );
  const reversed = records.length
    ? new Set(
        (
          await db
            .select({ id: productionRecords.reversesRecordId })
            .from(productionRecords)
            .where(
              inArray(
                productionRecords.reversesRecordId,
                records.map((r) => r.record.id),
              ),
            )
        ).map((r) => r.id),
      )
    : new Set<string | null>();
  const names = await userNames(db, [
    card.completedBy,
    ...logs.flatMap((l) => [l.userId, l.voidedBy]),
    ...quantities.flatMap((q) => [q.recordedBy, q.voidedBy]),
    ...exceptions.flatMap((e) => [e.raisedBy, e.resolvedBy]),
  ]);
  const person = (userId: string | null) => (userId ? { id: userId, name: names.get(userId) ?? null } : null);
  const progressList = all.filter((c) => c.status !== "cancelled").map((c) => progress.get(c.id)!);
  const remaining = card.status === "cancelled" ? null : remainingFromPrevious(progressList, card.position);
  const blocking = card.status === "cancelled" ? undefined : blockingPrevious(progressList, card.position);
  const index = siblings.findIndex((c) => c.id === card.id);
  const isLast = index >= 0 && index === siblings.length - 1;
  const neighbour = (c: CardRow | undefined) =>
    c
      ? {
          id: c.id,
          position: c.position,
          name: c.name,
          status: c.status,
          good: stockAmount(progress.get(c.id)!.good, output),
        }
      : null;
  return {
    ...serializeCard(card, progress.get(card.id)!, output, centres.get(card.workCentreId), batch),
    instructions: operation?.instructions ?? null,
    outputItem: { id: output.id, code: output.code, name: output.name, unit: output.unit },
    completedBy: person(card.completedBy),
    sequence: {
      previous: neighbour(index > 0 ? siblings[index - 1] : undefined),
      next: neighbour(index >= 0 ? siblings[index + 1] : undefined),
      isLast,
      /** Most this card may still report (good plus scrap); `null`: no limit (the first operation). */
      remaining: remaining === null ? null : stockAmount(remaining, output),
      /** The previous operation is not complete, so this one can't be completed yet. */
      blockedBy: blocking ? { position: blocking.position } : null,
    },
    output: isLast ? stockAmount(await linkedOutput(db, card.id), output) : null,
    timeLogs: logs.map((l) => ({
      id: l.id,
      user: person(l.userId),
      startedAt: l.startedAt,
      endedAt: l.endedAt,
      minutes: l.minutes,
      running: l.endedAt === null && l.voidedAt === null,
      note: l.note,
      voidedAt: l.voidedAt,
      voidedBy: person(l.voidedBy),
      voidReason: l.voidReason,
    })),
    quantities: quantities.map((q) => ({
      id: q.id,
      good: stockAmount(q.good, output),
      scrap: stockAmount(q.scrap, output),
      scrapReason: q.scrapReason,
      note: q.note,
      recordedBy: person(q.recordedBy),
      createdAt: q.createdAt,
      voidedAt: q.voidedAt,
      voidedBy: person(q.voidedBy),
      voidReason: q.voidReason,
    })),
    exceptions: exceptions.map((e) => ({
      id: e.id,
      kind: e.kind,
      description: e.description,
      status: e.status,
      raisedBy: person(e.raisedBy),
      createdAt: e.createdAt,
      resolvedAt: e.resolvedAt,
      resolvedBy: person(e.resolvedBy),
      resolution: e.resolution,
    })),
    records: records.map(({ record, lotCode }) => {
      const item = recordItems.get(record.itemId)!;
      return {
        id: record.id,
        kind: record.kind,
        item: { id: item.id, code: item.code, name: item.name },
        lotId: record.lotId,
        lotCode,
        locationId: record.locationId,
        quantity: stockAmount(record.quantity, item),
        occurredAt: record.occurredAt,
        reversed: reversed.has(record.id),
      };
    }),
  };
}

// ─── Job cards: making and closing ───────────────────────────────────────────

/**
 * Makes a batch's job cards from its bill's routing: one per operation of the approved version,
 * with expected minutes scaled to the batch (setup once, run per yield) and the work centre's
 * current rate. A planned or in-progress batch only, and only once (cancel the cards to remake them).
 * Every operation's work centre must still be active.
 */
export async function createJobCards(
  db: Database,
  workspaceId: string,
  actorId: string,
  batchId: string,
  access: FacilityAccess = ALL_FACILITIES,
  { workCentres: overrides = {} }: JobCardsCreateInput = {},
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const batch = await findBatch(tx, workspaceId, batchId);
    assertFacilityAccess(access, batch.facilityId, "write", "Job card");
    if (batch.status !== "planned" && batch.status !== "in_progress") {
      throw new ApiError(
        409,
        "invalid_batch_status",
        `Batch ${batch.batchCode} is ${batch.status}; it takes no new job cards`,
      );
    }
    if ((await liveCardsOfBatch(tx, batch.id)).length) {
      throw new ApiError(409, "job_cards_exist", `Batch ${batch.batchCode} already has job cards`);
    }
    const [routing] = await tx
      .select()
      .from(routings)
      .where(and(eq(routings.recipeId, batch.recipeId), isNull(routings.deletedAt)));
    if (!routing) throw new ApiError(409, "no_routing", "This batch's bill of materials has no routing");
    if (routing.status === "archived") {
      throw new ApiError(409, "routing_archived", `Routing ${routing.code} is archived`);
    }
    const version = await approvedVersionOf(tx, routing.id);
    if (!version) {
      throw new ApiError(409, "routing_not_approved", `Routing ${routing.code} has no approved version`);
    }
    const ops = await operationsOf(tx, [version.id]);
    const operationIds = new Set(ops.map((op) => op.id));
    if (Object.keys(overrides).some((id) => !operationIds.has(id))) {
      throw badRequest("Choose work centres for operations in the currently approved routing");
    }
    const centreOf = (op: OperationRow) => overrides[op.id] ?? op.workCentreId;
    const centres = await workCentresById(tx, workspaceId, ops.map(centreOf), access);
    for (const op of ops) {
      const centre = centres.get(centreOf(op));
      // A shared routing can supply an out-of-site preference. Require a local replacement
      // without revealing the preferred centre or its facility to a restricted caller.
      if (!overrides[op.id] && centre?.facilityId !== batch.facilityId) {
        throw new ApiError(
          409,
          "work_centre_required",
          `Choose a local work centre for operation ${op.position} (${op.name})`,
        );
      }
      requireLocalWorkCentre(batch, centre, access);
    }
    await assertActiveFacility(tx, workspaceId, batch.facilityId);
    const [recipeVersion] = await tx
      .select()
      .from(recipeVersions)
      .where(eq(recipeVersions.id, batch.recipeVersionId));
    const output = await findItem(tx, workspaceId, batch.outputItemId);
    const factor = (recipeVersion && batchFactor(recipeVersion, output, batch.plannedQuantity)) ?? 1;
    const inserted = await tx
      .insert(jobCards)
      .values(
        ops.map((op) => {
          const expected = expectedOperationMinutes(op, factor);
          return {
            id: newId(),
            workspaceId,
            batchId: batch.id,
            routingVersionId: version.id,
            operationId: op.id,
            position: op.position,
            name: op.name,
            workCentreId: centreOf(op),
            plannedQuantity: batch.plannedQuantity,
            expectedSetupMinutes: expected.setup,
            expectedRunMinutes: expected.run,
            costPerHour: centres.get(centreOf(op))!.costPerHour,
            createdBy: actorId,
          };
        }),
      )
      .returning();
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      inserted.map((row) => cardChange(row, batch.facilityId)),
    );
  });
  return listBatchJobCards(db, workspaceId, batchId, access);
}

/**
 * Cancels a batch's job cards before any work is recorded on them, so they can be made again. On a
 * closed batch (completed or cancelled while Routings was off, so its cards were left open) it
 * closes the cards still open instead, whatever was recorded on them: their running timers stop
 * at the batch's close, and their time stays costed.
 */
export async function cancelJobCards(
  db: Database,
  workspaceId: string,
  actorId: string,
  batchId: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const batch = await findBatch(tx, workspaceId, batchId);
    assertFacilityAccess(access, batch.facilityId, "write", "Job card");
    const cards = await liveCardsOfBatch(tx, batchId);
    if (!cards.length) throw new ApiError(409, "no_job_cards", "This batch has no job cards");
    if (batch.status === "completed" || batch.status === "cancelled") {
      const changes = await cancelOpenJobCards(
        tx,
        batch,
        batch.completedAt ?? batch.cancelledAt ?? new Date(),
      );
      if (!changes.length) throw new ApiError(409, "no_open_job_cards", "This batch has no open job cards");
      await recordChanges(tx, workspaceId, actorId, changes);
      return;
    }
    const progress = await progressOf(tx, cards);
    const ids = cards.map((c) => c.id);
    const [records] = await tx
      .select({ n: count() })
      .from(jobCardRecords)
      .where(inArray(jobCardRecords.jobCardId, ids));
    const used = cards.some((c) => {
      const p = progress.get(c.id)!;
      return c.status === "completed" || p.good > 0 || p.scrap > 0 || p.minutes > 0 || p.runningTimers > 0;
    });
    if (used || (records?.n ?? 0) > 0) {
      throw new ApiError(
        409,
        "job_cards_in_use",
        "Work is recorded on these job cards; void it first, or complete the operations",
      );
    }
    const rows = await tx
      .update(jobCards)
      .set({ status: "cancelled", cancelledAt: new Date() })
      .where(inArray(jobCards.id, ids))
      .returning();
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      rows.map((row) => cardChange(row, batch.facilityId)),
    );
  });
  return listBatchJobCards(db, workspaceId, batchId, access);
}

/** Stops every running timer on the cards at `now`, each capped at a day (`stoppedTimer`). */
async function stopTimers(tx: Transaction, cardIds: string[], now: Date) {
  if (!cardIds.length) return;
  const at = sql`least(greatest(${now.toISOString()}::timestamptz, ${jobCardTimeLogs.startedAt}), ${jobCardTimeLogs.startedAt} + ${sql.raw(`interval '${JOB_CARD_MAX_LOG_MINUTES} minutes'`)})`;
  await tx
    .update(jobCardTimeLogs)
    .set({
      endedAt: at,
      minutes: sql`greatest(1, round(extract(epoch from (${at} - ${jobCardTimeLogs.startedAt})) / 60))::int`,
    })
    .where(
      and(
        inArray(jobCardTimeLogs.jobCardId, cardIds),
        isNull(jobCardTimeLogs.endedAt),
        isNull(jobCardTimeLogs.voidedAt),
      ),
    );
}

/**
 * Production's completion check while Routings is active: a batch with job cards completes only
 * once every operation has.
 */
export async function assertJobCardsComplete(tx: Executor, batch: BatchRow) {
  const cards = await liveCardsOfBatch(tx, batch.id);
  if (!cards.length) return;
  const open = cards.filter((c) => c.status !== "completed");
  if (open.length) {
    throw new ApiError(
      409,
      "job_cards_open",
      `Complete every operation before completing the batch: ${open.map((c) => `${c.position}. ${c.name}`).join(", ")} still open`,
    );
  }
  const last = cards.at(-1)!;
  await assertOutputWithinGood(tx, batch, last, (await progressOf(tx, [last])).get(last.id)!.good);
}

/** The batch's output on record, net of reversals, in the output item's stock unit. */
async function netOutput(tx: Executor, batch: BatchRow) {
  const [produced] = await tx
    .select({ total: sql<string>`coalesce(sum(${productionRecords.quantity}), 0)` })
    .from(productionRecords)
    .where(and(eq(productionRecords.batchId, batch.id), eq(productionRecords.kind, "output")));
  return roundQuantity(num(produced?.total));
}

/**
 * The batch's finished stock can't be more than its last operation passed as good, however it was
 * posted (output posted before the cards were made, or while Routings was off, counts too).
 */
async function assertOutputWithinGood(tx: Executor, batch: BatchRow, last: CardRow, good: number) {
  const net = await netOutput(tx, batch);
  if (net <= good) return;
  const output = await findItem(tx, batch.workspaceId, batch.outputItemId);
  const made = stockAmount(net, output);
  const passed = stockAmount(good, output);
  throw new ApiError(
    409,
    "output_exceeds_good",
    `Batch ${batch.batchCode} has ${made.display} ${made.displayUnit} of output on record but operation ${last.position} (${last.name}) passed ${passed.display} ${passed.displayUnit} as good; reverse the difference first`,
  );
}

/**
 * Production's resize check, whether or not Routings is active (data integrity, not a feature): a
 * planned batch's job cards froze its size and recipe version (expected minutes and cost), so it
 * keeps them until its cards are cancelled. Switching Routings off doesn't free it, or its cards
 * would come back with the old size when it is switched on again.
 */
export async function refuseReplanWithCards(
  tx: Executor,
  batch: BatchRow,
  { routingsActive = true }: { routingsActive?: boolean } = {},
) {
  if ((await liveCardsOfBatch(tx, batch.id)).length) {
    throw new ApiError(
      409,
      "job_cards_exist",
      `Batch ${batch.batchCode} has job cards made for its current size and version; ${
        routingsActive
          ? "cancel the job cards first"
          : "switch Routings on to cancel the job cards first, or cancel the batch and plan another"
      }`,
    );
  }
}

/** Moving a production line also moves its batches. Open cards still require local centres. */
export async function refuseLineMoveWithCards(tx: Executor, workspaceId: string, lineId: string) {
  const [open] = await tx
    .select({ id: jobCards.id })
    .from(jobCards)
    .innerJoin(productionBatches, eq(productionBatches.id, jobCards.batchId))
    .where(
      and(
        eq(jobCards.workspaceId, workspaceId),
        eq(productionBatches.workspaceId, workspaceId),
        eq(productionBatches.lineId, lineId),
        isNull(productionBatches.deletedAt),
        isNull(jobCards.deletedAt),
        inArray(jobCards.status, [...openJobCardStatuses]),
      ),
    )
    .limit(1);
  if (open)
    throw new ApiError(409, "line_has_open_job_cards", "Close the line's open job cards before moving it");
}

/** Batch reversals refresh the linked card in the same transaction. */
export async function jobCardRecordReversed(tx: Transaction, batch: BatchRow, record: { id: string }) {
  const [card] = await tx
    .select({ card: jobCards })
    .from(jobCardRecords)
    .innerJoin(jobCards, eq(jobCards.id, jobCardRecords.jobCardId))
    .where(
      and(
        eq(jobCardRecords.productionRecordId, record.id),
        eq(jobCards.workspaceId, batch.workspaceId),
        eq(jobCards.batchId, batch.id),
        isNull(jobCards.deletedAt),
      ),
    );
  return card ? touchCard(tx, card.card, batch.facilityId) : [];
}

/**
 * Production's direct-output check while Routings is active: a batch with job cards takes its
 * output from the last operation's card (`POST /routings/job-cards/:id/output`), which keeps it
 * within what that operation passed as good.
 */
export async function refuseDirectOutput(tx: Executor, batch: BatchRow) {
  if ((await liveCardsOfBatch(tx, batch.id)).length) {
    throw new ApiError(
      409,
      "use_job_card",
      `Batch ${batch.batchCode} has job cards: post its output from the last operation's job card`,
    );
  }
}

/**
 * Production's cancellation step, whether or not Routings is active (data cleanup, not a rule):
 * the batch's open cards are cancelled and their running timers stopped.
 */
export async function cancelOpenJobCards(
  tx: Transaction,
  batch: BatchRow,
  stopAt = new Date(),
): Promise<ChangeInput[]> {
  const open = (await liveCardsOfBatch(tx, batch.id)).filter((c) => openJobCardStatuses.includes(c.status));
  if (!open.length) return [];
  const now = new Date();
  await stopTimers(
    tx,
    open.map((c) => c.id),
    stopAt,
  );
  const rows = await tx
    .update(jobCards)
    .set({ status: "cancelled", cancelledAt: now })
    .where(
      inArray(
        jobCards.id,
        open.map((c) => c.id),
      ),
    )
    .returning();
  return rows.map((row) => cardChange(row, batch.facilityId));
}

// ─── Job cards: recording ────────────────────────────────────────────────────

/** The card and its batch, under the workspace lock; the card must still be open. */
async function openCard(
  tx: Transaction,
  workspaceId: string,
  id: string,
  access: FacilityAccess,
  { batchRunning = true }: { batchRunning?: boolean } = {},
) {
  await lockWorkspaceLog(tx, workspaceId);
  const { card, batch } = await cardAtFacility(tx, workspaceId, id, access, "write");
  if (!openJobCardStatuses.includes(card.status)) {
    throw new ApiError(
      409,
      "job_card_closed",
      `This job card is ${jobCardStatusLabels[card.status].toLowerCase()}`,
    );
  }
  const allowed: BatchRow["status"][] = batchRunning ? ["in_progress"] : ["planned", "in_progress"];
  if (!allowed.includes(batch.status)) {
    throw new ApiError(
      409,
      "invalid_batch_status",
      batch.status === "planned"
        ? `Start batch ${batch.batchCode} before recording work on its operations`
        : `Batch ${batch.batchCode} is ${batch.status}`,
    );
  }
  return { card, batch };
}

/**
 * Every change to a card's work (time, quantities, exceptions, records, voids) touches the card:
 * its `updatedAt` moves and a sync change goes out, so open views refresh. A pending card becomes
 * in progress with its first work (`started`).
 */
async function touchCard(
  tx: Transaction,
  card: CardRow,
  facilityId: string,
  { started = false, now = new Date() }: { started?: boolean; now?: Date } = {},
): Promise<ChangeInput[]> {
  const [row] = await tx
    .update(jobCards)
    .set(
      started && card.status === "pending"
        ? { status: "in_progress", startedAt: now, updatedAt: now }
        : { updatedAt: now },
    )
    .where(eq(jobCards.id, card.id))
    .returning();
  return [cardChange(row!, facilityId)];
}

export async function startJobCardTimer(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: JobCardTimerStartInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access);
    const [running] = await tx
      .select({ id: jobCardTimeLogs.id })
      .from(jobCardTimeLogs)
      .where(
        and(
          eq(jobCardTimeLogs.jobCardId, id),
          eq(jobCardTimeLogs.userId, actorId),
          isNull(jobCardTimeLogs.endedAt),
          isNull(jobCardTimeLogs.voidedAt),
        ),
      );
    if (running) throw new ApiError(409, "timer_running", "Your timer is already running on this job card");
    const now = new Date();
    await tx.insert(jobCardTimeLogs).values({
      workspaceId,
      jobCardId: id,
      userId: actorId,
      startedAt: now,
      note: input.note ?? null,
    });
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      await touchCard(tx, card, batch.facilityId, { started: true, now }),
    );
  });
  return getJobCard(db, workspaceId, id, access);
}

/**
 * Stops the caller's running timer on the card, capped at a day. Not once the batch is closed:
 * cancelling its open cards stops their timers at the batch's close.
 */
export async function stopJobCardTimer(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const { card, batch } = await cardAtFacility(tx, workspaceId, id, access, "write");
    if (batch.status === "completed" || batch.status === "cancelled") {
      throw new ApiError(
        409,
        "invalid_batch_status",
        `Batch ${batch.batchCode} is ${batch.status}; cancel its open job cards to close them`,
      );
    }
    const [running] = await tx
      .select()
      .from(jobCardTimeLogs)
      .where(
        and(
          eq(jobCardTimeLogs.jobCardId, id),
          eq(jobCardTimeLogs.userId, actorId),
          isNull(jobCardTimeLogs.endedAt),
          isNull(jobCardTimeLogs.voidedAt),
        ),
      );
    if (!running) throw new ApiError(409, "no_timer", "You have no timer running on this job card");
    await tx
      .update(jobCardTimeLogs)
      .set(stoppedTimer(running.startedAt, new Date()))
      .where(eq(jobCardTimeLogs.id, running.id));
    await recordChanges(tx, workspaceId, actorId, await touchCard(tx, card, batch.facilityId));
  });
  return getJobCard(db, workspaceId, id, access);
}

/** Time entered after the fact by the caller. */
export async function addJobCardTime(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: JobCardTimeEntryInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access);
    const endedAt = input.startedAt
      ? new Date(new Date(input.startedAt).getTime() + input.minutes * 60_000)
      : new Date();
    const startedAt = input.startedAt
      ? new Date(input.startedAt)
      : new Date(endedAt.getTime() - input.minutes * 60_000);
    if (endedAt.getTime() > Date.now() + 60_000) throw badRequest("Time can't end in the future");
    await tx.insert(jobCardTimeLogs).values({
      workspaceId,
      jobCardId: id,
      userId: actorId,
      startedAt,
      endedAt,
      minutes: input.minutes,
      note: input.note ?? null,
    });
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      await touchCard(tx, card, batch.facilityId, { started: true }),
    );
  });
  return getJobCard(db, workspaceId, id, access);
}

export async function voidJobCardTime(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  logId: string,
  reason: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access, { batchRunning: false });
    const [log] = await tx
      .select()
      .from(jobCardTimeLogs)
      .where(and(eq(jobCardTimeLogs.id, logId), eq(jobCardTimeLogs.jobCardId, id)));
    if (!log) throw notFound("Time log");
    if (log.voidedAt) throw new ApiError(409, "already_voided", "This time log is already voided");
    const now = new Date();
    await tx
      .update(jobCardTimeLogs)
      .set({ voidedAt: now, voidedBy: actorId, voidReason: reason, endedAt: log.endedAt ?? now })
      .where(eq(jobCardTimeLogs.id, logId));
    await recordChanges(tx, workspaceId, actorId, await touchCard(tx, card, batch.facilityId, { now }));
  });
  return getJobCard(db, workspaceId, id, access);
}

/**
 * Good and scrap reported at an operation. Operation N+1 can never report (good plus scrap) more
 * than operation N passed as good: what isn't there can't be worked on.
 */
export async function recordJobCardQuantity(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: JobCardQuantityInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "recordJobCardQuantity",
    input,
    { id, input },
    async (tx) => {
      const { card, batch } = await openCard(tx, workspaceId, id, access);
      const output = await findItem(tx, workspaceId, batch.outputItemId);
      const good = toBase(input.good, input.unit, output, { allowZero: true });
      const scrap = toBase(input.scrap, input.unit, output, { allowZero: true });
      if (!(good > 0 || scrap > 0)) throw badRequest("Enter a good or scrap quantity");
      const cards = await liveCardsOfBatch(tx, batch.id);
      const progress = await progressOf(tx, cards);
      const remaining = remainingFromPrevious([...progress.values()], card.position);
      if (remaining === null && !input.overPlanned) {
        // The first operation: no more than the batch was planned to make, unless said so.
        const mine = progress.get(card.id)!;
        if (roundQuantity(mine.good + mine.scrap + good + scrap) > card.plannedQuantity) {
          const planned = stockAmount(card.plannedQuantity, output);
          throw new ApiError(
            409,
            "exceeds_planned",
            `The batch was planned for ${planned.display} ${planned.displayUnit}; to report more at the first operation, confirm it was over-produced`,
          );
        }
      }
      if (remaining !== null && roundQuantity(good + scrap) > remaining) {
        const previous = cards[cards.findIndex((c) => c.id === card.id) - 1]!;
        const passed = stockAmount(progress.get(previous.id)!.good, output);
        const left = stockAmount(remaining, output);
        throw new ApiError(
          409,
          "exceeds_previous_good",
          `Operation ${previous.position} (${previous.name}) passed ${passed.display} ${passed.displayUnit} as good; at most ${left.display} ${left.displayUnit} more can be reported here`,
        );
      }
      await tx.insert(jobCardQuantities).values({
        workspaceId,
        jobCardId: id,
        good,
        scrap,
        scrapReason: input.scrapReason ?? null,
        note: input.note ?? null,
        recordedBy: actorId,
      });
      await recordChanges(
        tx,
        workspaceId,
        actorId,
        await touchCard(tx, card, batch.facilityId, { started: true }),
      );
      return { id };
    },
    async (tx) => {
      await cardAtFacility(tx, workspaceId, id, access, "write");
    },
  );
  return getJobCard(db, workspaceId, id, access);
}

/**
 * Voids a quantity entry. The card must still be open, and what it then passed as good must still
 * cover what the next operation (or, at the last one, the output posted from it) has already used.
 */
export async function voidJobCardQuantity(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  entryId: string,
  reason: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access, { batchRunning: false });
    const [entry] = await tx
      .select()
      .from(jobCardQuantities)
      .where(and(eq(jobCardQuantities.id, entryId), eq(jobCardQuantities.jobCardId, id)));
    if (!entry) throw notFound("Quantity entry");
    if (entry.voidedAt) throw new ApiError(409, "already_voided", "This entry is already voided");
    const cards = await liveCardsOfBatch(tx, batch.id);
    const progress = await progressOf(tx, cards);
    const goodAfter = roundQuantity(progress.get(card.id)!.good - entry.good);
    const index = cards.findIndex((c) => c.id === card.id);
    const next = cards[index + 1];
    if (next) {
      const p = progress.get(next.id)!;
      if (roundQuantity(p.good + p.scrap) > goodAfter) {
        throw new ApiError(
          409,
          "used_by_next_operation",
          `Operation ${next.position} (${next.name}) has already reported more than would be left; void it there first`,
        );
      }
    } else if ((await linkedOutput(tx, card.id)) > goodAfter) {
      throw new ApiError(
        409,
        "used_by_output",
        "Output posted from this job card needs it; reverse that output first",
      );
    }
    await tx
      .update(jobCardQuantities)
      .set({ voidedAt: new Date(), voidedBy: actorId, voidReason: reason })
      .where(eq(jobCardQuantities.id, entryId));
    await recordChanges(tx, workspaceId, actorId, await touchCard(tx, card, batch.facilityId));
  });
  return getJobCard(db, workspaceId, id, access);
}

export async function raiseJobCardException(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: JobCardExceptionInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access, { batchRunning: false });
    await tx.insert(jobCardExceptions).values({
      workspaceId,
      jobCardId: id,
      kind: input.kind,
      description: input.description,
      raisedBy: actorId,
    });
    await recordChanges(tx, workspaceId, actorId, await touchCard(tx, card, batch.facilityId));
  });
  return getJobCard(db, workspaceId, id, access);
}

export async function resolveJobCardException(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  exceptionId: string,
  input: JobCardExceptionResolveInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const { card, batch } = await cardAtFacility(tx, workspaceId, id, access, "write");
    const [row] = await tx
      .select()
      .from(jobCardExceptions)
      .where(and(eq(jobCardExceptions.id, exceptionId), eq(jobCardExceptions.jobCardId, id)));
    if (!row) throw notFound("Exception");
    if (row.status !== "open")
      throw new ApiError(409, "already_resolved", "This exception is already resolved");
    await tx
      .update(jobCardExceptions)
      .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: actorId, resolution: input.resolution })
      .where(eq(jobCardExceptions.id, exceptionId));
    await recordChanges(tx, workspaceId, actorId, await touchCard(tx, card, batch.facilityId));
  });
  return getJobCard(db, workspaceId, id, access);
}

/**
 * Completes an operation: the one before it must be complete, no exception may be open, and it
 * must have reported something. The last operation, once it passed anything as good, needs the
 * batch's output posted first. Running timers on it stop now.
 */
export async function completeJobCard(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: JobCardCompleteInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    const { card, batch } = await openCard(tx, workspaceId, id, access);
    const cards = await liveCardsOfBatch(tx, batch.id);
    const progress = await progressOf(tx, cards);
    const blocking = blockingPrevious([...progress.values()], card.position);
    if (blocking) {
      throw new ApiError(
        409,
        "previous_operation_open",
        `Complete operation ${blocking.position} before this one`,
      );
    }
    const mine = progress.get(card.id)!;
    if (mine.openExceptions > 0) {
      throw new ApiError(
        409,
        "open_exceptions",
        "Resolve this operation's open exceptions before completing it",
      );
    }
    if (!(mine.good > 0 || mine.scrap > 0)) {
      throw new ApiError(409, "nothing_reported", "Report the good and scrap quantities before completing");
    }
    if (cards.at(-1)?.id === card.id) {
      // A completed card takes no more records and the batch takes its output only from this card,
      // so completing it with good units but no output would leave the batch unable to post any.
      if (mine.good > 0 && (await netOutput(tx, batch)) <= 0) {
        throw new ApiError(
          409,
          "output_not_posted",
          `Post the output first: batch ${batch.batchCode} has no output on record, and this last operation posts it`,
        );
      }
      await assertOutputWithinGood(tx, batch, card, mine.good);
    }
    const now = new Date();
    await stopTimers(tx, [card.id], now);
    const [row] = await tx
      .update(jobCards)
      .set({
        status: "completed",
        startedAt: card.startedAt ?? now,
        completedAt: now,
        completedBy: actorId,
        completionNote: input.note ?? null,
      })
      .where(eq(jobCards.id, card.id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [cardChange(row!, batch.facilityId)]);
  });
  return getJobCard(db, workspaceId, id, access);
}

/** The record hooks that tie a batch record to an open job card of that batch. */
function cardHooks(
  workspaceId: string,
  cardId: string,
  operation: string,
  access: FacilityAccess,
  check?: (tx: Transaction, card: CardRow, batch: BatchRow) => Promise<void>,
  afterPost?: (tx: Transaction, card: CardRow) => Promise<void>,
) {
  let current: CardRow | undefined;
  return {
    operation,
    scope: `job_card:${cardId}`,
    authorize: async (tx: Transaction, batch: BatchRow) => {
      const current = await cardAtFacility(tx, workspaceId, cardId, access, "write");
      if (current.batch.id !== batch.id) throw notFound("Job card");
    },
    beforePost: async (tx: Transaction, batch: BatchRow) => {
      const { card } = await openCard(tx, workspaceId, cardId, access);
      if (card.batchId !== batch.id) throw notFound("Job card");
      await check?.(tx, card, batch);
      current = card;
    },
    onPosted: async (tx: Transaction, batch: BatchRow, rows: { id: string }[]) => {
      await tx
        .insert(jobCardRecords)
        .values(rows.map((r) => ({ workspaceId, jobCardId: cardId, productionRecordId: r.id })));
      await afterPost?.(tx, current!);
      return touchCard(tx, current!, batch.facilityId, { started: true });
    },
  };
}

/** Materials used at an operation: the batch's consumption, linked to the card. */
export async function consumeOnJobCard(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: ProductionConsumptionInput,
  /** The caller's facilities: the batch's and each location's need write access, as on the batch. */
  access: FacilityAccess = ALL_FACILITIES,
) {
  const card = await findCard(db, workspaceId, id);
  await recordConsumption(
    db,
    workspaceId,
    actorId,
    card.batchId,
    input,
    cardHooks(workspaceId, id, "recordJobCardConsumption", access),
    access,
  );
  return getJobCard(db, workspaceId, id, access);
}

/**
 * Output of the last operation: the batch's output, linked to the card. Never more, net, than the
 * card has passed as good.
 */
export async function outputFromJobCard(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: ProductionOutputInput,
  foodItems: boolean,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const card = await findCard(db, workspaceId, id);
  await recordOutput(
    db,
    workspaceId,
    actorId,
    card.batchId,
    input,
    foodItems,
    cardHooks(
      workspaceId,
      id,
      "recordJobCardOutput",
      access,
      async (tx, current, batch) => {
        const cards = await liveCardsOfBatch(tx, batch.id);
        if (cards.at(-1)?.id !== current.id) {
          throw new ApiError(
            409,
            "not_last_operation",
            "Only the last operation's job card posts the batch's output",
          );
        }
      },
      async (tx, current) => {
        const good = (await progressOf(tx, [current])).get(current.id)!.good;
        if ((await linkedOutput(tx, current.id)) > good) {
          throw new ApiError(
            409,
            "output_exceeds_good",
            "That is more output than this operation has passed as good; report the good quantity first",
          );
        }
      },
    ),
    access,
  );
  return getJobCard(db, workspaceId, id, access);
}
