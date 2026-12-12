import {
  ALL_FACILITIES,
  activityNeedsAction,
  actionableDueStates,
  pestTrendSeries,
  compareDueStates,
  ccpLogReviewStatusLabels,
  describeFrequency,
  describeStorageLimits,
  describeStorageReading,
  evaluateStorageReading,
  glassConditionNeedsAction,
  highestActivity,
  initialReviewStatus,
  endOfDayInZone,
  startOfDayInZone,
  todayInZone,
  nextVisitState,
  reviewStatusFor,
  siteCheckDueState,
  siteDueReasonLabels,
  sortSiteDueItems,
  storageMeasureDefaultUnits,
  storageUnitOf,
  type DueState,
  type FacilityAccess,
  type ModuleId,
  type PestTrendFinding,
  type PestTrendQuery,
  type GlassBreakageCreateInput,
  type GlassBreakageListQuery,
  type GlassBreakageReleaseInput,
  type GlassBreakageUpdateInput,
  type GlassCheckCorrectInput,
  type GlassCheckListQuery,
  type GlassChecksCreateInput,
  type GlassItemCreateInput,
  type GlassItemListQuery,
  type GlassItemUpdateInput,
  type PestDeviceCreateInput,
  type PestDeviceListQuery,
  type PestDeviceUpdateInput,
  type PestFindingInput,
  type PestVisitCorrectInput,
  type PestVisitCreateInput,
  type PestVisitListQuery,
  type SiteActionCloseInput,
  type SiteActionCreateInput,
  type SiteActionListQuery,
  type SiteActionUpdateInput,
  type SiteDueItem,
  type SiteDueQuery,
  type SiteFrequency,
  type SiteSource,
  type StorageReadingBulkReviewInput,
  type StorageReadingCorrectInput,
  type StorageReadingCreateInput,
  type StorageReadingListQuery,
  type StorageReadingReviewInput,
  type StorageUnitCreateInput,
  type StorageUnitListQuery,
  type StorageUnitUpdateInput,
} from "@knotworking/core";
import {
  lockWorkspaceLog,
  recordChanges,
  siteCorrectiveActions,
  siteGlassBreakages,
  siteGlassChecks,
  siteGlassItems,
  sitePestDevices,
  sitePestFindings,
  sitePestVisits,
  siteStorageReadings,
  siteStorageUnits,
  type ChangeInput,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { assertArea, listAreas as listRegisterAreas } from "./ports/assets";
import { ApiError, badRequest, notFound } from "../errors";
import { assertFacilityAccess, facilityPredicate, narrowFacilityAccess } from "../middleware/facilities";
import { facilityZone, facilityZoneMap, visibleActiveFacilities } from "./facility-time";
import { assetFacilityId, newRecordFacility } from "./food-safety-facilities";
import { workspaceTimeZone } from "./time-zone";
import { deliverNotifications, notifyReadingOutOfLimit, type NotificationRow } from "./notifications";
import { userNames } from "./ports/production";

import {
  FUTURE_SKEW_MS,
  strip,
  stripSoft,
  change,
  nameOf,
  momentOf,
  page,
  areasById,
  areaOf,
  assertFourEyes,
} from "./operation-records";
import { maintenanceCounts, maintenanceDueItems } from "./maintenance";

import { checklistDueItems, pendingSiteChecks } from "./checklists";

/**
 * Site programmes module (`site`): pest control, the glass and brittle plastics register,
 * storage temperature logging, and pre-start and allergen changeover checks.
 *
 * - Records are **append-only**: visits, glass checks, storage readings and
 *   checks are never updated or deleted, except one-time stamps (a reading's review or a check's sign-off). A correction is a new row that
 *   points at the one it corrects; the corrected one no longer counts.
 * - **Sign-offs** (reviewing readings, signing off a check, releasing an area after a breakage,
 *   closing a corrective action) are a person with `manage`; the routes
 *   enforce that and refuse API tokens. The service only stamps.
 * - **API tokens** may enter data: pest visits, storage readings (held pending review), raising a
 *   breakage, corrective actions, and the registers. A storage reading outside its unit's limits
 *   opens a corrective action in the same transaction, whoever recorded it.
 * - Areas are rows of the Assets register. Maintenance contributes to the due overview when readable.
 * - **What's due** is computed on read from the frequencies and the last records.
 *
 * Nothing is in the bootstrap; every write goes to the sync log, filtered by module access.
 *
 * Facility scope (docs/plans/multi-site.md, phase 3): pest devices, visits, glass items, checks and
 * breakages, storage units, readings and corrective actions each carry their facility (an area's or
 * unit's when they have one, else the one chosen), stamped on their sync changes. Lists are limited
 * to the caller's facilities (`access`), gets of another facility's record are `404`, and writes
 * need write access there. "What's due" is per facility, in each facility's time zone.
 */

type DeviceRow = typeof sitePestDevices.$inferSelect;
type VisitRow = typeof sitePestVisits.$inferSelect;
type FindingRow = typeof sitePestFindings.$inferSelect;
type GlassItemRow = typeof siteGlassItems.$inferSelect;
type GlassCheckRow = typeof siteGlassChecks.$inferSelect;
type BreakageRow = typeof siteGlassBreakages.$inferSelect;
type UnitRow = typeof siteStorageUnits.$inferSelect;
type ReadingRow = typeof siteStorageReadings.$inferSelect;
type ActionRow = typeof siteCorrectiveActions.$inferSelect;
/** The review stamp a new reading starts with: a person's own entry is approved by them; a token's waits. */
function reviewOnEntry(source: SiteSource, actorId: string, at: Date) {
  const reviewStatus = initialReviewStatus(source);
  return reviewStatus === "approved"
    ? { reviewStatus, reviewedBy: actorId, reviewedAt: at }
    : { reviewStatus, reviewedBy: null, reviewedAt: null };
}

// ─── Areas (the asset register) ──────────────────────────────────────────────

/** Live areas of the asset register: where devices, items, assets, units and checklists are. */
export async function listAreas(
  db: Database,
  workspaceId: string,
  access: FacilityAccess,
  facilityIds?: readonly string[],
) {
  return { areas: await listRegisterAreas(db, workspaceId, access, facilityIds) };
}

/** `code` must be free among live rows of a table that has `workspaceId`, `code` and `deletedAt`. */
async function assertCodeFree(
  tx: Executor,
  table: typeof sitePestDevices | typeof siteStorageUnits,
  workspaceId: string,
  code: string,
  what: string,
  exceptId?: string,
) {
  const [taken] = await tx
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        isNull(table.deletedAt),
        sql`lower(${table.code}) = lower(${code})`,
        exceptId ? ne(table.id, exceptId) : undefined,
      ),
    );
  if (taken) throw new ApiError(409, "code_taken", `Another ${what} uses the code "${code}"`);
}

// ─── Facilities ──────────────────────────────────────────────────────────────

/**
 * A register entry's facility after an edit: unchanged unless the area or facility changes. A new
 * area at a facility decides it; a facility asked for must agree. The caller needs write access at
 * the new facility as well as the old one.
 */
async function movedFacility(
  tx: Executor,
  workspaceId: string,
  actorId: string,
  access: FacilityAccess,
  current: { facilityId: string; areaId: string | null },
  patch: { areaId?: string | null | undefined; facilityId?: string | undefined },
  what: string,
): Promise<string> {
  if (patch.areaId === undefined && patch.facilityId === undefined) return current.facilityId;
  const areaId = patch.areaId !== undefined ? patch.areaId : current.areaId;
  const anchor = await assetFacilityId(tx, workspaceId, areaId);
  const requested = patch.facilityId ?? (anchor ? undefined : current.facilityId);
  return newRecordFacility(tx, workspaceId, actorId, access, anchor, requested, what);
}

/**
 * When a register entry moves to another facility, members who saw it at the old one drop it: a
 * delete stamped with the old facility, sent before the upsert stamped with the new one.
 */
const movedAway = (entity: ChangeInput["entity"], id: string, from: string, to: string): ChangeInput[] =>
  from === to ? [] : [{ entity, entityId: id, action: "delete", facilityId: from }];

// ─── Pest control ────────────────────────────────────────────────────────────

const notCorrectedVisit = sql`not exists (select 1 from ${sitePestVisits} c where c.corrects_visit_id = ${sitePestVisits.id})`;

async function findDevice(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  const [row] = await db
    .select()
    .from(sitePestDevices)
    .where(
      and(
        eq(sitePestDevices.id, id),
        eq(sitePestDevices.workspaceId, workspaceId),
        isNull(sitePestDevices.deletedAt),
      ),
    );
  if (!row) throw notFound("Pest control device");
  assertFacilityAccess(access, row.facilityId, needed, "Pest control device");
  return row;
}

/** The latest finding at each device (from visits that no correction replaced). */
async function lastFindings(db: Executor, workspaceId: string, deviceIds: string[]) {
  if (deviceIds.length === 0)
    return new Map<
      string,
      { activity: string; pest: string | null; count: number | null; visitedOn: string; visitId: string }
    >();
  const rows = await db
    .selectDistinctOn([sitePestFindings.deviceId], {
      deviceId: sitePestFindings.deviceId,
      activity: sitePestFindings.activity,
      pest: sitePestFindings.pest,
      count: sitePestFindings.count,
      visitedOn: sitePestVisits.visitedOn,
      visitId: sitePestVisits.id,
    })
    .from(sitePestFindings)
    .innerJoin(sitePestVisits, eq(sitePestVisits.id, sitePestFindings.visitId))
    .innerJoin(
      sitePestDevices,
      and(
        eq(sitePestDevices.id, sitePestFindings.deviceId),
        eq(sitePestDevices.facilityId, sitePestVisits.facilityId),
      ),
    )
    .where(
      and(
        eq(sitePestFindings.workspaceId, workspaceId),
        inArray(sitePestFindings.deviceId, deviceIds),
        notCorrectedVisit,
      ),
    )
    .orderBy(
      sitePestFindings.deviceId,
      desc(sitePestVisits.visitedOn),
      desc(sitePestVisits.createdAt),
      desc(sitePestVisits.id),
    );
  return new Map(rows.map((r) => [r.deviceId!, r]));
}

export async function listPestDevices(
  db: Database,
  workspaceId: string,
  query: PestDeviceListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(sitePestDevices.workspaceId, workspaceId),
    isNull(sitePestDevices.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), sitePestDevices.facilityId),
  ];
  if (query.status !== "all") where.push(eq(sitePestDevices.status, query.status));
  const rows = await db
    .select()
    .from(sitePestDevices)
    .where(and(...where))
    .orderBy(asc(sitePestDevices.code), asc(sitePestDevices.id));
  return { devices: await describeDevices(db, workspaceId, rows) };
}

async function describeDevices(db: Executor, workspaceId: string, rows: DeviceRow[]) {
  const [areas, last] = await Promise.all([
    areasById(
      db,
      rows.map((r) => r.areaId),
    ),
    lastFindings(
      db,
      workspaceId,
      rows.map((r) => r.id),
    ),
  ]);
  return rows.map((row) => ({
    ...stripSoft(row),
    area: areaOf(areas, row.areaId),
    lastFinding: last.get(row.id) ?? null,
  }));
}

export async function createPestDevice(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: PestDeviceCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await assertCodeFree(tx, sitePestDevices, workspaceId, input.code, "pest control device");
    if (input.areaId) await assertArea(tx, workspaceId, input.areaId);
    const { id, facilityId: requested, ...fields } = input;
    const facilityId = await newRecordFacility(
      tx,
      workspaceId,
      actorId,
      access,
      await assetFacilityId(tx, workspaceId, input.areaId),
      requested,
      "pest control device",
    );
    const [created] = await tx
      .insert(sitePestDevices)
      .values({ ...(id ? { id } : {}), ...fields, facilityId, workspaceId })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_pest_device", created!, facilityId)]);
    return created!;
  });
  return (await describeDevices(db, workspaceId, [row]))[0]!;
}

export async function updatePestDevice(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: PestDeviceUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const device = await findDevice(tx, workspaceId, id, access, "write");
    if (patch.code)
      await assertCodeFree(tx, sitePestDevices, workspaceId, patch.code, "pest control device", id);
    if (patch.areaId) await assertArea(tx, workspaceId, patch.areaId);
    const facilityId = await movedFacility(
      tx,
      workspaceId,
      actorId,
      access,
      device,
      patch,
      "pest control device",
    );
    const [updated] = await tx
      .update(sitePestDevices)
      .set({ ...patch, facilityId })
      .where(eq(sitePestDevices.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [
      ...movedAway("site_pest_device", id, device.facilityId, facilityId),
      change("site_pest_device", updated!, facilityId),
    ]);
    return updated!;
  });
  return (await describeDevices(db, workspaceId, [row]))[0]!;
}

async function describeVisits(db: Executor, rows: VisitRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [findings, corrections, names] = await Promise.all([
    db
      .select({ finding: sitePestFindings, device: sitePestDevices })
      .from(sitePestFindings)
      .leftJoin(sitePestDevices, eq(sitePestDevices.id, sitePestFindings.deviceId))
      .where(inArray(sitePestFindings.visitId, ids))
      .orderBy(asc(sitePestFindings.createdAt), asc(sitePestFindings.id)),
    db
      .select({ id: sitePestVisits.id, correctsVisitId: sitePestVisits.correctsVisitId })
      .from(sitePestVisits)
      .where(inArray(sitePestVisits.correctsVisitId, ids)),
    userNames(
      db,
      rows.map((r) => r.recordedBy),
    ),
  ]);
  const correctedBy = new Map(corrections.map((c) => [c.correctsVisitId!, c.id]));
  return rows.map((row) => {
    const own = findings.filter((f) => f.finding.visitId === row.id);
    return {
      ...strip(row),
      recordedByName: nameOf(names, row.recordedBy),
      correctedByVisitId: correctedBy.get(row.id) ?? null,
      highestActivity: highestActivity(own.map((f) => f.finding)),
      findings: own.map(({ finding, device }) => ({
        ...strip(finding),
        device: device
          ? { id: device.id, code: device.code, kind: device.kind, location: device.location }
          : null,
      })),
    };
  });
}

/**
 * Findings of the visits in a range that no correction replaced, as sightings over time per
 * device, area or pest (`pestTrendSeries`).
 */
export async function getPestTrends(
  db: Database,
  workspaceId: string,
  query: PestTrendQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(sitePestVisits.workspaceId, workspaceId),
    notCorrectedVisit,
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), sitePestVisits.facilityId),
  ];
  // Visit dates are calendar dates, compared as such.
  if (query.from) where.push(gte(sitePestVisits.visitedOn, query.from));
  if (query.to) where.push(sql`${sitePestVisits.visitedOn} <= ${query.to}`);
  const rows = await db
    .select({
      visitedOn: sitePestVisits.visitedOn,
      deviceId: sitePestFindings.deviceId,
      location: sitePestFindings.location,
      pest: sitePestFindings.pest,
      activity: sitePestFindings.activity,
      count: sitePestFindings.count,
      deviceCode: sitePestDevices.code,
      deviceLocation: sitePestDevices.location,
      areaId: sitePestDevices.areaId,
    })
    .from(sitePestFindings)
    .innerJoin(sitePestVisits, eq(sitePestVisits.id, sitePestFindings.visitId))
    .leftJoin(sitePestDevices, eq(sitePestDevices.id, sitePestFindings.deviceId))
    .where(and(...where))
    .orderBy(asc(sitePestVisits.visitedOn));
  const areas = await areasById(
    db,
    rows.map((r) => r.areaId),
  );
  const findings: PestTrendFinding[] = rows.map((r) => ({
    ...r,
    areaName: r.areaId ? (areas.get(r.areaId)?.name ?? null) : null,
  }));
  const visitDates = [...new Set(findings.map((f) => f.visitedOn))].sort();
  return {
    groupBy: query.groupBy,
    from: visitDates[0] ?? null,
    to: visitDates.at(-1) ?? null,
    visits: visitDates.length,
    series: pestTrendSeries(findings, query.groupBy),
  };
}

export async function getPestVisit(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [row] = await db
    .select()
    .from(sitePestVisits)
    .where(and(eq(sitePestVisits.id, id), eq(sitePestVisits.workspaceId, workspaceId)));
  if (!row) throw notFound("Pest control visit");
  assertFacilityAccess(access, row.facilityId, "read", "Pest control visit");
  return (await describeVisits(db, [row]))[0]!;
}

/** Visits, newest first. */
export async function listPestVisits(
  db: Database,
  workspaceId: string,
  query: PestVisitListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(sitePestVisits.workspaceId, workspaceId),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), sitePestVisits.facilityId),
  ];
  if (query.from) where.push(gte(sitePestVisits.visitedOn, query.from));
  if (query.to) where.push(sql`${sitePestVisits.visitedOn} <= ${query.to}`);
  if (query.deviceId) {
    where.push(
      sql`exists (select 1 from ${sitePestFindings} f where f.visit_id = ${sitePestVisits.id} and f.device_id = ${query.deviceId})`,
    );
  }
  if (query.activity) {
    where.push(
      sql`exists (select 1 from ${sitePestFindings} f where f.visit_id = ${sitePestVisits.id} and f.activity in ('moderate', 'high'))`,
    );
  }
  if (!query.includeCorrected) where.push(notCorrectedVisit);
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(sitePestVisits)
      .where(and(...where))
      .orderBy(desc(sitePestVisits.visitedOn), desc(sitePestVisits.createdAt), desc(sitePestVisits.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(sitePestVisits)
      .where(and(...where)),
  ]);
  const p = page(await describeVisits(db, rows), total?.n, query);
  return { visits: p.rows, total: p.total, limit: p.limit, offset: p.offset };
}

type VisitInput = Omit<PestVisitCreateInput, "id">;

async function insertVisit(
  tx: Transaction,
  workspaceId: string,
  actorId: string,
  source: SiteSource,
  input: VisitInput & { id?: string | undefined },
  correction?: { originalId: string; reason: string; facilityId: string },
  access: FacilityAccess = ALL_FACILITIES,
) {
  const deviceIds = [...new Set(input.findings.map((f) => f.deviceId).filter((d): d is string => !!d))];
  const found = deviceIds.length
    ? await tx
        .select({ id: sitePestDevices.id, facilityId: sitePestDevices.facilityId })
        .from(sitePestDevices)
        .where(
          and(
            eq(sitePestDevices.workspaceId, workspaceId),
            isNull(sitePestDevices.deletedAt),
            inArray(sitePestDevices.id, deviceIds),
          ),
        )
    : [];
  if (found.length !== deviceIds.length) throw notFound("Pest control device");
  // A visit is to one facility: its devices' (they must all be there), else the one chosen.
  for (const device of found) assertFacilityAccess(access, device.facilityId, "read", "Pest control device");
  const deviceFacilities = [...new Set(found.map((d) => d.facilityId))];
  if (deviceFacilities.length > 1) {
    throw new ApiError(409, "facility_mismatch", "A visit's devices must all be at one facility");
  }
  const facilityId = await newRecordFacility(
    tx,
    workspaceId,
    actorId,
    access,
    correction?.facilityId ?? deviceFacilities[0],
    input.facilityId,
    "pest control visit",
  );
  const timeZone = await facilityZone(tx, workspaceId, facilityId);
  if (input.visitedOn > todayInZone(timeZone, Date.now() + FUTURE_SKEW_MS)) {
    throw badRequest("A visit can't be dated in the future");
  }
  const [visit] = await tx
    .insert(sitePestVisits)
    .values({
      ...(input.id ? { id: input.id } : {}),
      workspaceId,
      facilityId,
      contractor: input.contractor,
      technician: input.technician ?? null,
      visitedOn: input.visitedOn,
      summary: input.summary ?? null,
      recommendations: input.recommendations ?? null,
      actionsTaken: input.actionsTaken ?? null,
      nextVisitOn: input.nextVisitOn ?? null,
      source,
      recordedBy: actorId,
      correctsVisitId: correction?.originalId ?? null,
      correctionReason: correction?.reason ?? null,
    })
    .returning();
  const findings: FindingRow[] = input.findings.length
    ? await tx
        .insert(sitePestFindings)
        .values(
          input.findings.map((f: PestFindingInput) => ({
            workspaceId,
            visitId: visit!.id,
            deviceId: f.deviceId ?? null,
            location: f.location ?? null,
            activity: f.activity,
            pest: f.pest ?? null,
            count: f.count ?? null,
            note: f.note ?? null,
            action: f.action ?? null,
          })),
        )
        .returning()
    : [];
  await recordChanges(tx, workspaceId, actorId, [
    change("site_pest_visit", visit!, facilityId),
    ...findings.map((f) => change("site_pest_finding", f, facilityId)),
  ]);
  return visit!.id;
}

/** Records a contractor's visit. API tokens may (an agent entering a service report). */
export async function recordPestVisit(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: PestVisitCreateInput,
  options: { source: SiteSource; access?: FacilityAccess },
) {
  const access = options.access ?? ALL_FACILITIES;
  const id = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    return insertVisit(tx, workspaceId, actorId, options.source, input, undefined, access);
  });
  return getPestVisit(db, workspaceId, id, access);
}

/** Corrects a visit: the whole visit again, pointing at the one it replaces. A person's act (the route). */
export async function correctPestVisit(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: PestVisitCorrectInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const newId = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [original] = await tx
      .select()
      .from(sitePestVisits)
      .where(and(eq(sitePestVisits.id, id), eq(sitePestVisits.workspaceId, workspaceId)));
    if (!original) throw notFound("Pest control visit");
    assertFacilityAccess(access, original.facilityId, "write", "Pest control visit");
    const [already] = await tx
      .select({ id: sitePestVisits.id })
      .from(sitePestVisits)
      .where(eq(sitePestVisits.correctsVisitId, id));
    if (already) throw new ApiError(409, "already_corrected", "This visit has already been corrected");
    const { reason, ...visit } = input;
    return insertVisit(
      tx,
      workspaceId,
      actorId,
      "manual",
      visit,
      { originalId: id, reason, facilityId: original.facilityId },
      access,
    );
  });
  return getPestVisit(db, workspaceId, newId, access);
}

// ─── Glass and brittle plastics ──────────────────────────────────────────────

const notCorrectedGlassCheck = sql`not exists (select 1 from ${siteGlassChecks} c where c.corrects_check_id = ${siteGlassChecks.id})`;

async function findGlassItem(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  const [row] = await db
    .select()
    .from(siteGlassItems)
    .where(
      and(
        eq(siteGlassItems.id, id),
        eq(siteGlassItems.workspaceId, workspaceId),
        isNull(siteGlassItems.deletedAt),
      ),
    );
  if (!row) throw notFound("Glass register item");
  assertFacilityAccess(access, row.facilityId, needed, "Glass register item");
  return row;
}

/** The latest check of each item (not replaced by a correction). */
async function lastGlassChecks(db: Executor, workspaceId: string, itemIds: string[]) {
  if (itemIds.length === 0) return new Map<string, GlassCheckRow>();
  const rows = await db
    .selectDistinctOn([siteGlassChecks.itemId])
    .from(siteGlassChecks)
    .where(
      and(
        eq(siteGlassChecks.workspaceId, workspaceId),
        inArray(siteGlassChecks.itemId, itemIds),
        sql`exists (select 1 from ${siteGlassItems} where ${siteGlassItems.id} = ${siteGlassChecks.itemId} and ${siteGlassItems.facilityId} = ${siteGlassChecks.facilityId})`,
        notCorrectedGlassCheck,
      ),
    )
    .orderBy(
      siteGlassChecks.itemId,
      desc(siteGlassChecks.checkedAt),
      desc(siteGlassChecks.createdAt),
      desc(siteGlassChecks.id),
    );
  return new Map(rows.map((r) => [r.itemId, r]));
}

async function describeGlassItems(db: Executor, workspaceId: string, rows: GlassItemRow[]) {
  const [workspaceZone, zones] = await Promise.all([
    workspaceTimeZone(db, workspaceId),
    facilityZoneMap(db, workspaceId),
  ]);
  const [areas, last] = await Promise.all([
    areasById(
      db,
      rows.map((r) => r.areaId),
    ),
    lastGlassChecks(
      db,
      workspaceId,
      rows.map((r) => r.id),
    ),
  ]);
  return rows.map((row) => {
    const check = last.get(row.id) ?? null;
    const frequency = { every: row.checkEvery, unit: row.checkUnit };
    const timeZone = zones.get(row.facilityId) ?? workspaceZone;
    const due = siteCheckDueState({ frequency, lastAt: check?.checkedAt ?? null, timeZone });
    return {
      ...stripSoft(row),
      checkFrequency: frequency,
      frequencyText: describeFrequency({ every: row.checkEvery, unit: row.checkUnit }),
      area: areaOf(areas, row.areaId),
      lastCheck: check
        ? { id: check.id, condition: check.condition, note: check.note, checkedAt: check.checkedAt }
        : null,
      due: row.status === "active" ? due : null,
    };
  });
}

export async function listGlassItems(
  db: Database,
  workspaceId: string,
  query: GlassItemListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteGlassItems.workspaceId, workspaceId),
    isNull(siteGlassItems.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteGlassItems.facilityId),
  ];
  if (query.areaId) where.push(eq(siteGlassItems.areaId, query.areaId));
  if (query.status !== "all") where.push(eq(siteGlassItems.status, query.status));
  const rows = await db
    .select()
    .from(siteGlassItems)
    .where(and(...where))
    .orderBy(asc(siteGlassItems.areaId), asc(siteGlassItems.description), asc(siteGlassItems.id));
  return { items: await describeGlassItems(db, workspaceId, rows) };
}

const glassFrequencyColumns = (f: SiteFrequency | undefined) =>
  f ? { checkEvery: f.every, checkUnit: f.unit } : {};

export async function createGlassItem(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: GlassItemCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await assertArea(tx, workspaceId, input.areaId);
    const { id, checkFrequency, facilityId: requested, ...fields } = input;
    // A glass item is where its area is.
    const facilityId = await newRecordFacility(
      tx,
      workspaceId,
      actorId,
      access,
      await assetFacilityId(tx, workspaceId, input.areaId),
      requested,
      "glass register item",
    );
    const [created] = await tx
      .insert(siteGlassItems)
      .values({
        ...(id ? { id } : {}),
        ...fields,
        ...glassFrequencyColumns(checkFrequency),
        facilityId,
        workspaceId,
      } as typeof siteGlassItems.$inferInsert)
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_glass_item", created!, facilityId)]);
    return created!;
  });
  return (await describeGlassItems(db, workspaceId, [row]))[0]!;
}

export async function updateGlassItem(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: GlassItemUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const item = await findGlassItem(tx, workspaceId, id, access, "write");
    if (patch.areaId) await assertArea(tx, workspaceId, patch.areaId);
    const facilityId = await movedFacility(
      tx,
      workspaceId,
      actorId,
      access,
      item,
      { areaId: patch.areaId },
      "glass register item",
    );
    const { checkFrequency, ...fields } = patch;
    const [updated] = await tx
      .update(siteGlassItems)
      .set({ ...fields, ...glassFrequencyColumns(checkFrequency), facilityId })
      .where(eq(siteGlassItems.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [
      ...movedAway("site_glass_item", id, item.facilityId, facilityId),
      change("site_glass_item", updated!, facilityId),
    ]);
    return updated!;
  });
  return (await describeGlassItems(db, workspaceId, [row]))[0]!;
}

async function describeGlassChecks(db: Executor, rows: GlassCheckRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [items, areas, corrections, names] = await Promise.all([
    db
      .select()
      .from(siteGlassItems)
      .where(inArray(siteGlassItems.id, [...new Set(rows.map((r) => r.itemId))])),
    areasById(
      db,
      rows.map((r) => r.areaId),
    ),
    db
      .select({ id: siteGlassChecks.id, correctsCheckId: siteGlassChecks.correctsCheckId })
      .from(siteGlassChecks)
      .where(inArray(siteGlassChecks.correctsCheckId, ids)),
    userNames(
      db,
      rows.map((r) => r.recordedBy),
    ),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const correctedBy = new Map(corrections.map((c) => [c.correctsCheckId!, c.id]));
  return rows.map((row) => {
    const item = itemById.get(row.itemId);
    return {
      ...strip(row),
      recordedByName: nameOf(names, row.recordedBy),
      area: areaOf(areas, row.areaId),
      item: item
        ? { id: item.id, kind: item.kind, description: item.description, location: item.location }
        : null,
      correctedByCheckId: correctedBy.get(row.id) ?? null,
    };
  });
}

export async function getGlassCheck(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [row] = await db
    .select()
    .from(siteGlassChecks)
    .where(and(eq(siteGlassChecks.id, id), eq(siteGlassChecks.workspaceId, workspaceId)));
  if (!row) throw notFound("Glass check");
  assertFacilityAccess(access, row.facilityId, "read", "Glass check");
  return (await describeGlassChecks(db, [row]))[0]!;
}

export async function listGlassChecks(
  db: Database,
  workspaceId: string,
  query: GlassCheckListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteGlassChecks.workspaceId, workspaceId),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteGlassChecks.facilityId),
  ];
  if (query.itemId) where.push(eq(siteGlassChecks.itemId, query.itemId));
  if (query.areaId) where.push(eq(siteGlassChecks.areaId, query.areaId));
  // `from` and `to` are inclusive local dates in the workspace's time zone.
  const zone = query.from || query.to ? await workspaceTimeZone(db, workspaceId) : null;
  if (query.from) where.push(gte(siteGlassChecks.checkedAt, startOfDayInZone(query.from, zone!)));
  if (query.to) where.push(lt(siteGlassChecks.checkedAt, endOfDayInZone(query.to, zone!)));
  if (query.problems) where.push(ne(siteGlassChecks.condition, "intact"));
  if (!query.includeCorrected) where.push(notCorrectedGlassCheck);
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(siteGlassChecks)
      .where(and(...where))
      .orderBy(desc(siteGlassChecks.checkedAt), desc(siteGlassChecks.createdAt), desc(siteGlassChecks.id))
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(siteGlassChecks)
      .where(and(...where)),
  ]);
  const p = page(await describeGlassChecks(db, rows), total?.n, query);
  return { checks: p.rows, total: p.total, limit: p.limit, offset: p.offset };
}

/** Records a round of condition checks. A person's attestation (the route refuses tokens). */
export async function recordGlassChecks(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: GlassChecksCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const ids = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const wanted = input.checks.map((c) => c.itemId);
    const items = await tx
      .select()
      .from(siteGlassItems)
      .where(
        and(
          eq(siteGlassItems.workspaceId, workspaceId),
          isNull(siteGlassItems.deletedAt),
          inArray(siteGlassItems.id, wanted),
        ),
      );
    if (items.length !== wanted.length) throw notFound("Glass register item");
    // Each check is where its item is: the caller writes at every item's facility.
    for (const item of items) assertFacilityAccess(access, item.facilityId, "write", "Glass register item");
    const removed = items.find((i) => i.status === "removed");
    if (removed) {
      throw new ApiError(409, "item_removed", `${removed.description} was removed from the register`);
    }
    const itemById = new Map(items.map((i) => [i.id, i]));
    const checkedAt = momentOf(input.checkedAt, new Date());
    const rows = await tx
      .insert(siteGlassChecks)
      .values(
        input.checks.map((c) => ({
          workspaceId,
          facilityId: itemById.get(c.itemId)!.facilityId,
          itemId: c.itemId,
          areaId: itemById.get(c.itemId)!.areaId,
          condition: c.condition,
          note: c.note ?? null,
          checkedAt,
          recordedBy: actorId,
        })),
      )
      .returning();
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      rows.map((r) => change("site_glass_check", r, r.facilityId)),
    );
    return rows.map((r) => r.id);
  });
  const rows = await db
    .select()
    .from(siteGlassChecks)
    .where(and(eq(siteGlassChecks.workspaceId, workspaceId), inArray(siteGlassChecks.id, ids)))
    .orderBy(asc(siteGlassChecks.createdAt), asc(siteGlassChecks.id));
  return { checks: await describeGlassChecks(db, rows) };
}

/** Corrects a check: a new row with the right condition, pointing at the wrong one. A person's act. */
export async function correctGlassCheck(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: GlassCheckCorrectInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const newId = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [original] = await tx
      .select()
      .from(siteGlassChecks)
      .where(and(eq(siteGlassChecks.id, id), eq(siteGlassChecks.workspaceId, workspaceId)));
    if (!original) throw notFound("Glass check");
    assertFacilityAccess(access, original.facilityId, "write", "Glass check");
    const [already] = await tx
      .select({ id: siteGlassChecks.id })
      .from(siteGlassChecks)
      .where(eq(siteGlassChecks.correctsCheckId, id));
    if (already) throw new ApiError(409, "already_corrected", "This check has already been corrected");
    const [row] = await tx
      .insert(siteGlassChecks)
      .values({
        workspaceId,
        facilityId: original.facilityId,
        itemId: original.itemId,
        areaId: original.areaId,
        condition: input.condition,
        note: input.note ?? null,
        checkedAt: original.checkedAt,
        recordedBy: actorId,
        correctsCheckId: original.id,
        correctionReason: input.reason,
      })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_glass_check", row!, row!.facilityId)]);
    return row!.id;
  });
  return getGlassCheck(db, workspaceId, newId, access);
}

// Breakages ---------------------------------------------------------------

async function describeBreakages(db: Executor, rows: BreakageRow[]) {
  if (rows.length === 0) return [];
  const itemIds = [...new Set(rows.map((r) => r.itemId).filter((i): i is string => !!i))];
  const [areas, items, names] = await Promise.all([
    areasById(
      db,
      rows.map((r) => r.areaId),
    ),
    itemIds.length
      ? db.select().from(siteGlassItems).where(inArray(siteGlassItems.id, itemIds))
      : Promise.resolve([] as GlassItemRow[]),
    userNames(
      db,
      rows.flatMap((r) => [r.raisedBy, r.cleanDownBy, r.releasedBy]),
    ),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  return rows.map((row) => {
    const item = row.itemId ? itemById.get(row.itemId) : undefined;
    return {
      ...strip(row),
      area: areaOf(areas, row.areaId),
      item: item ? { id: item.id, kind: item.kind, description: item.description } : null,
      raisedByName: nameOf(names, row.raisedBy),
      cleanDownByName: nameOf(names, row.cleanDownBy),
      releasedByName: nameOf(names, row.releasedBy),
    };
  });
}

async function findBreakage(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  const [row] = await db
    .select()
    .from(siteGlassBreakages)
    .where(and(eq(siteGlassBreakages.id, id), eq(siteGlassBreakages.workspaceId, workspaceId)));
  if (!row) throw notFound("Glass breakage");
  assertFacilityAccess(access, row.facilityId, needed, "Glass breakage");
  return row;
}

export async function getGlassBreakage(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return (await describeBreakages(db, [await findBreakage(db, workspaceId, id, access)]))[0]!;
}

/** Breakages, open ones first. */
export async function listGlassBreakages(
  db: Database,
  workspaceId: string,
  query: GlassBreakageListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteGlassBreakages.workspaceId, workspaceId),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteGlassBreakages.facilityId),
  ];
  if (query.status !== "all") where.push(eq(siteGlassBreakages.status, query.status));
  if (query.areaId) where.push(eq(siteGlassBreakages.areaId, query.areaId));
  // `from` and `to` are inclusive local dates in the workspace's time zone.
  const zone = query.from || query.to ? await workspaceTimeZone(db, workspaceId) : null;
  if (query.from) where.push(gte(siteGlassBreakages.occurredAt, startOfDayInZone(query.from, zone!)));
  if (query.to) where.push(lt(siteGlassBreakages.occurredAt, endOfDayInZone(query.to, zone!)));
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(siteGlassBreakages)
      .where(and(...where))
      .orderBy(
        sql`(${siteGlassBreakages.status} = 'open') desc`,
        desc(siteGlassBreakages.occurredAt),
        desc(siteGlassBreakages.id),
      )
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(siteGlassBreakages)
      .where(and(...where)),
  ]);
  const p = page(await describeBreakages(db, rows), total?.n, query);
  return { breakages: p.rows, total: p.total, limit: p.limit, offset: p.offset };
}

/** Raises a breakage: the area is held until a person releases it. API tokens may raise one. */
export async function createGlassBreakage(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: GlassBreakageCreateInput,
  options: { source: SiteSource; access?: FacilityAccess },
) {
  const access = options.access ?? ALL_FACILITIES;
  const id = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await assertArea(tx, workspaceId, input.areaId);
    let anchor = await assetFacilityId(tx, workspaceId, input.areaId);
    if (input.itemId) {
      const item = await findGlassItem(tx, workspaceId, input.itemId, access);
      if (item.areaId !== input.areaId) throw badRequest("That item is in a different area");
      anchor ??= item.facilityId;
    }
    const facilityId = await newRecordFacility(
      tx,
      workspaceId,
      actorId,
      access,
      anchor,
      input.facilityId,
      "glass breakage",
    );
    const now = new Date();
    const [row] = await tx
      .insert(siteGlassBreakages)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        facilityId,
        areaId: input.areaId,
        itemId: input.itemId ?? null,
        occurredAt: momentOf(input.occurredAt, now),
        description: input.description,
        quarantined: input.quarantined,
        ...(input.cleanDown ? { cleanDown: input.cleanDown, cleanDownAt: now, cleanDownBy: actorId } : {}),
        source: options.source,
        raisedBy: actorId,
        updatedBy: actorId,
      })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_glass_breakage", row!, facilityId)]);
    return row!.id;
  });
  return getGlassBreakage(db, workspaceId, id, access);
}

/** Records what was quarantined and the clean-down while the breakage is open. */
export async function updateGlassBreakage(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: GlassBreakageUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findBreakage(tx, workspaceId, id, access, "write");
    if (row.status !== "open") {
      throw new ApiError(409, "breakage_released", "This breakage was released and can't change");
    }
    const { cleanDown, ...fields } = patch;
    const [updated] = await tx
      .update(siteGlassBreakages)
      .set({
        ...fields,
        // Who did the clean-down and when changes only with what was done, not on every edit.
        ...(cleanDown !== undefined && cleanDown !== row.cleanDown
          ? { cleanDown, cleanDownAt: new Date(), cleanDownBy: actorId }
          : {}),
        updatedBy: actorId,
      })
      .where(eq(siteGlassBreakages.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_glass_breakage", updated!, row.facilityId)]);
  });
  return getGlassBreakage(db, workspaceId, id, access);
}

/**
 * Releases the area after a breakage: the sign-off (`manage` and a signed-in person, checked by
 * the route). Needs the clean-down recorded, and a second person: not whoever reported the
 * breakage or recorded the clean-down (unless the only manager). Once; a released breakage never
 * changes.
 */
export async function releaseGlassBreakage(
  db: Database,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  id: string,
  input: GlassBreakageReleaseInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const row = await findBreakage(tx, workspaceId, id, access, "write");
    if (row.status !== "open") {
      throw new ApiError(409, "already_released", "This area has already been released");
    }
    if (!row.cleanDown) {
      throw new ApiError(409, "clean_down_missing", "Record the clean-down before releasing the area");
    }
    await assertFourEyes(
      tx,
      workspaceId,
      active,
      actorId,
      [row.raisedBy, row.cleanDownBy],
      "reported this breakage or recorded its clean-down",
      "site",
    );
    const [updated] = await tx
      .update(siteGlassBreakages)
      .set({
        status: "released",
        releasedAt: new Date(),
        releasedBy: actorId,
        releaseNote: input.note ?? null,
        updatedBy: actorId,
      })
      .where(and(eq(siteGlassBreakages.id, id), eq(siteGlassBreakages.status, "open")))
      .returning();
    if (!updated) throw new ApiError(409, "already_released", "This area has already been released");
    await recordChanges(tx, workspaceId, actorId, [change("site_glass_breakage", updated, row.facilityId)]);
  });
  return getGlassBreakage(db, workspaceId, id, access);
}

// ─── Storage temperatures ────────────────────────────────────────────────────

const notCorrectedReading = sql`not exists (select 1 from ${siteStorageReadings} c where c.corrects_reading_id = ${siteStorageReadings.id})`;
const notRejectedReading = ne(siteStorageReadings.reviewStatus, "rejected");

async function findUnit(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  const [row] = await db
    .select()
    .from(siteStorageUnits)
    .where(
      and(
        eq(siteStorageUnits.id, id),
        eq(siteStorageUnits.workspaceId, workspaceId),
        isNull(siteStorageUnits.deletedAt),
      ),
    );
  if (!row) throw notFound("Storage unit");
  assertFacilityAccess(access, row.facilityId, needed, "Storage unit");
  return row;
}

/** The latest reading of each unit that counts: not replaced by a correction, not rejected. */
async function lastReadings(db: Executor, workspaceId: string, unitIds: string[]) {
  if (unitIds.length === 0) return new Map<string, ReadingRow>();
  const rows = await db
    .selectDistinctOn([siteStorageReadings.unitId])
    .from(siteStorageReadings)
    .where(
      and(
        eq(siteStorageReadings.workspaceId, workspaceId),
        inArray(siteStorageReadings.unitId, unitIds),
        sql`exists (select 1 from ${siteStorageUnits} where ${siteStorageUnits.id} = ${siteStorageReadings.unitId} and ${siteStorageUnits.facilityId} = ${siteStorageReadings.facilityId})`,
        notCorrectedReading,
        notRejectedReading,
      ),
    )
    .orderBy(
      siteStorageReadings.unitId,
      desc(siteStorageReadings.checkedAt),
      desc(siteStorageReadings.createdAt),
      desc(siteStorageReadings.id),
    );
  return new Map(rows.map((r) => [r.unitId, r]));
}

const unitFrequency = (unit: UnitRow): SiteFrequency => ({
  every: unit.readingEvery,
  unit: unit.readingUnit,
});
const limitsOf = (row: { limitMin: number | null; limitMax: number | null }) => ({
  limitMin: row.limitMin,
  limitMax: row.limitMax,
});

async function describeUnits(db: Executor, workspaceId: string, rows: UnitRow[]) {
  const [workspaceZone, zones] = await Promise.all([
    workspaceTimeZone(db, workspaceId),
    facilityZoneMap(db, workspaceId),
  ]);
  const [areas, last] = await Promise.all([
    areasById(
      db,
      rows.map((r) => r.areaId),
    ),
    lastReadings(
      db,
      workspaceId,
      rows.map((r) => r.id),
    ),
  ]);
  return rows.map((row) => {
    const reading = last.get(row.id) ?? null;
    return {
      ...stripSoft(row),
      readingFrequency: unitFrequency(row),
      frequencyText: describeFrequency(unitFrequency(row)),
      limitsText: describeStorageLimits(limitsOf(row), row.unit),
      area: areaOf(areas, row.areaId),
      lastReading: reading
        ? {
            id: reading.id,
            value: reading.value,
            text: describeStorageReading(reading.value, reading.unit),
            withinLimits: reading.withinLimits,
            checkedAt: reading.checkedAt,
            reviewStatus: reading.reviewStatus,
          }
        : null,
      due:
        row.status === "active"
          ? siteCheckDueState({
              frequency: unitFrequency(row),
              lastAt: reading?.checkedAt ?? null,
              timeZone: zones.get(row.facilityId) ?? workspaceZone,
            })
          : null,
    };
  });
}

export async function listStorageUnits(
  db: Database,
  workspaceId: string,
  query: StorageUnitListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteStorageUnits.workspaceId, workspaceId),
    isNull(siteStorageUnits.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteStorageUnits.facilityId),
  ];
  if (query.kind) where.push(eq(siteStorageUnits.kind, query.kind));
  if (query.measure) where.push(eq(siteStorageUnits.measure, query.measure));
  if (query.status !== "all") where.push(eq(siteStorageUnits.status, query.status));
  const rows = await db
    .select()
    .from(siteStorageUnits)
    .where(and(...where))
    .orderBy(asc(siteStorageUnits.name), asc(siteStorageUnits.id));
  return { units: await describeUnits(db, workspaceId, rows) };
}

const unitFrequencyColumns = (f: SiteFrequency | undefined) =>
  f ? { readingEvery: f.every, readingUnit: f.unit } : {};

export async function createStorageUnit(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: StorageUnitCreateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    if (input.code) await assertCodeFree(tx, siteStorageUnits, workspaceId, input.code, "storage unit");
    if (input.areaId) await assertArea(tx, workspaceId, input.areaId);
    const { id, readingFrequency, facilityId: requested, ...fields } = input;
    const facilityId = await newRecordFacility(
      tx,
      workspaceId,
      actorId,
      access,
      await assetFacilityId(tx, workspaceId, input.areaId),
      requested,
      "storage unit",
    );
    const [created] = await tx
      .insert(siteStorageUnits)
      .values({
        ...(id ? { id } : {}),
        ...fields,
        // The measure's own unit (°C, %RH, Pa) unless one was given.
        unit: storageUnitOf(input.measure, input.unit),
        ...unitFrequencyColumns(readingFrequency),
        facilityId,
        workspaceId,
      } as typeof siteStorageUnits.$inferInsert)
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_storage_unit", created!, facilityId)]);
    return created!;
  });
  return (await describeUnits(db, workspaceId, [row]))[0]!;
}

/**
 * Edits a unit. New limits apply to readings from then on; readings already recorded keep the
 * limits they were judged against.
 */
export async function updateStorageUnit(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: StorageUnitUpdateInput,
  access: FacilityAccess,
  canManage: boolean,
) {
  const row = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const unit = await findUnit(tx, workspaceId, id, access, "write");
    if (patch.code) await assertCodeFree(tx, siteStorageUnits, workspaceId, patch.code, "storage unit", id);
    if (patch.areaId) await assertArea(tx, workspaceId, patch.areaId);
    const min = patch.limitMin !== undefined ? patch.limitMin : unit.limitMin;
    const max = patch.limitMax !== undefined ? patch.limitMax : unit.limitMax;
    if (min === null && max === null) throw badRequest("A storage unit needs a minimum, a maximum or both");
    if (min !== null && max !== null && min > max) throw badRequest("The maximum is below the minimum");
    const measure = patch.measure ?? unit.measure;
    if (
      measure === "humidity" &&
      ((min !== null && (min < 0 || min > 100)) || (max !== null && (max < 0 || max > 100)))
    ) {
      throw badRequest("Relative humidity limits are between 0 and 100");
    }
    let unitText = patch.unit;
    if (patch.measure && patch.measure !== unit.measure) {
      // What a unit measures is fixed once it has readings: they would change meaning.
      const [read] = await tx
        .select({ id: siteStorageReadings.id })
        .from(siteStorageReadings)
        .where(eq(siteStorageReadings.unitId, id))
        .limit(1);
      if (read) {
        throw new ApiError(
          409,
          "measure_has_readings",
          "This unit already has readings, so what it measures can't change. Archive it and add a new unit.",
        );
      }
      unitText = patch.unit ?? storageMeasureDefaultUnits[patch.measure] ?? undefined;
      if (!unitText) throw badRequest("Give the unit this measure is read in");
    }
    // Moving a unit moves its future readings; past readings stay where they were taken.
    const facilityId = await movedFacility(tx, workspaceId, actorId, access, unit, patch, "storage unit");
    if (facilityId !== unit.facilityId) {
      if (!access.all)
        throw new ApiError(
          403,
          "facility_scope_required",
          "Moving a storage unit requires access to every facility",
        );
      if (!canManage)
        throw new ApiError(403, "module_forbidden", "Moving a storage unit requires manage access to Site");
    }
    const { readingFrequency, ...fields } = patch;
    const [updated] = await tx
      .update(siteStorageUnits)
      .set({
        ...fields,
        facilityId,
        ...(unitText !== undefined ? { unit: unitText } : {}),
        ...unitFrequencyColumns(readingFrequency),
      })
      .where(eq(siteStorageUnits.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [
      ...(facilityId === unit.facilityId
        ? []
        : [unit.facilityId, facilityId].map((site): ChangeInput => ({
            entity: "facility_scope",
            entityId: site,
            action: "upsert",
            facilityId: site,
            data: { reason: "reassigned" },
          }))),
      ...movedAway("site_storage_unit", id, unit.facilityId, facilityId),
      change("site_storage_unit", updated!, facilityId),
    ]);
    return updated!;
  });
  return (await describeUnits(db, workspaceId, [row]))[0]!;
}

async function describeReadings(db: Executor, rows: ReadingRow[]) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [units, corrections, actions, names] = await Promise.all([
    db
      .select()
      .from(siteStorageUnits)
      .where(inArray(siteStorageUnits.id, [...new Set(rows.map((r) => r.unitId))])),
    db
      .select({ id: siteStorageReadings.id, correctsReadingId: siteStorageReadings.correctsReadingId })
      .from(siteStorageReadings)
      .where(inArray(siteStorageReadings.correctsReadingId, ids)),
    db
      .select({
        id: siteCorrectiveActions.id,
        readingId: siteCorrectiveActions.readingId,
        title: siteCorrectiveActions.title,
        status: siteCorrectiveActions.status,
      })
      .from(siteCorrectiveActions)
      .where(and(inArray(siteCorrectiveActions.readingId, ids), isNull(siteCorrectiveActions.deletedAt))),
    userNames(
      db,
      rows.flatMap((r) => [r.recordedBy, r.reviewedBy]),
    ),
  ]);
  const unitById = new Map(units.map((u) => [u.id, u]));
  const correctedBy = new Map(corrections.map((c) => [c.correctsReadingId!, c.id]));
  return rows.map((row) => {
    const unit = unitById.get(row.unitId);
    return {
      ...strip(row),
      readingText: describeStorageReading(row.value, row.unit),
      limitsText: describeStorageLimits(limitsOf(row), row.unit),
      recordedByName: nameOf(names, row.recordedBy),
      reviewedByName: nameOf(names, row.reviewedBy),
      unit: unit ? { id: unit.id, code: unit.code, name: unit.name, kind: unit.kind } : null,
      /** The reading that corrected this one, if any: this reading no longer counts. */
      correctedByReadingId: correctedBy.get(row.id) ?? null,
      correctiveActions: actions.filter((a) => a.readingId === row.id).map(({ readingId: _r, ...a }) => a),
    };
  });
}

export async function getStorageReading(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [row] = await db
    .select()
    .from(siteStorageReadings)
    .where(and(eq(siteStorageReadings.id, id), eq(siteStorageReadings.workspaceId, workspaceId)));
  if (!row) throw notFound("Storage reading");
  assertFacilityAccess(access, row.facilityId, "read", "Storage reading");
  return (await describeReadings(db, [row]))[0]!;
}

/** Storage readings, newest first. */
export async function listStorageReadings(
  db: Database,
  workspaceId: string,
  query: StorageReadingListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteStorageReadings.workspaceId, workspaceId),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteStorageReadings.facilityId),
  ];
  if (query.unitId) where.push(eq(siteStorageReadings.unitId, query.unitId));
  // `from` and `to` are inclusive local dates in the workspace's time zone.
  const zone = query.from || query.to ? await workspaceTimeZone(db, workspaceId) : null;
  if (query.from) where.push(gte(siteStorageReadings.checkedAt, startOfDayInZone(query.from, zone!)));
  if (query.to) where.push(lt(siteStorageReadings.checkedAt, endOfDayInZone(query.to, zone!)));
  if (query.outOfLimits !== undefined) where.push(eq(siteStorageReadings.withinLimits, !query.outOfLimits));
  if (query.source) where.push(eq(siteStorageReadings.source, query.source));
  if (query.review) where.push(eq(siteStorageReadings.reviewStatus, query.review));
  if (!query.includeCorrected) where.push(notCorrectedReading);
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(siteStorageReadings)
      .where(and(...where))
      .orderBy(
        desc(siteStorageReadings.checkedAt),
        desc(siteStorageReadings.createdAt),
        desc(siteStorageReadings.id),
      )
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(siteStorageReadings)
      .where(and(...where)),
  ]);
  const p = page(await describeReadings(db, rows), total?.n, query);
  return { readings: p.rows, total: p.total, limit: p.limit, offset: p.offset };
}

/** The corrective action an out-of-limit reading opens. */
function excursionAction(
  workspaceId: string,
  actorId: string,
  source: SiteSource,
  unit: UnitRow,
  reading: ReadingRow,
  details: StorageReadingCreateInput["correctiveAction"],
) {
  return {
    workspaceId,
    // The excursion is where the reading was taken.
    facilityId: reading.facilityId,
    title:
      `${unit.name}: ${describeStorageReading(reading.value, reading.unit)} (limit ${describeStorageLimits(limitsOf(reading), reading.unit)})`.slice(
        0,
        200,
      ),
    readingId: reading.id,
    actionTaken: details?.actionTaken ?? null,
    rootCause: details?.rootCause ?? null,
    preventiveAction: details?.preventiveAction ?? null,
    source,
    raisedBy: actorId,
    updatedBy: actorId,
  };
}

/**
 * Records a storage reading and flags it against the unit's limits. An out-of-limit reading opens
 * a corrective action in the same transaction, whoever recorded it: a deviation never waits for
 * review. `source` follows the credential (`api` for an API token: a sensor feed or an agent). A
 * person's reading is approved as they enter it; a token's is `pending` until a person with
 * `manage` reviews it.
 */
export async function recordStorageReading(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: StorageReadingCreateInput,
  options: { source: SiteSource; access?: FacilityAccess },
) {
  const access = options.access ?? ALL_FACILITIES;
  let notified: NotificationRow[] = [];
  const id = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    // A reading is taken where its unit is: the caller writes there.
    const unit = await findUnit(tx, workspaceId, input.unitId, access, "write");
    if (unit.status === "archived") {
      throw new ApiError(
        409,
        "unit_archived",
        `${unit.name} is archived; nothing more is recorded against it`,
      );
    }
    const now = new Date();
    const evaluation = evaluateStorageReading(limitsOf(unit), input.value);
    const [reading] = await tx
      .insert(siteStorageReadings)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        facilityId: unit.facilityId,
        unitId: unit.id,
        value: input.value,
        ...limitsOf(unit),
        unit: unit.unit,
        withinLimits: evaluation.withinLimits,
        deviationReason: evaluation.reason,
        note: input.note ?? null,
        source: options.source,
        checkedAt: momentOf(input.checkedAt, now),
        recordedBy: actorId,
        ...reviewOnEntry(options.source, actorId, now),
      })
      .returning();
    const changes: ChangeInput[] = [change("site_storage_reading", reading!, reading!.facilityId)];
    if (!evaluation.withinLimits) {
      const [action] = await tx
        .insert(siteCorrectiveActions)
        .values(excursionAction(workspaceId, actorId, options.source, unit, reading!, input.correctiveAction))
        .returning();
      changes.push(change("site_corrective_action", action!, action!.facilityId));
      notified = await notifyReadingOutOfLimit(tx, workspaceId, actorId, "site", {
        id: reading!.id,
        title: action!.title,
        facilityId: reading!.facilityId,
      });
    }
    await recordChanges(tx, workspaceId, actorId, changes);
    return reading!.id;
  });
  void deliverNotifications(db, notified);
  return getStorageReading(db, workspaceId, id, access);
}

/**
 * Corrects a reading: a new reading for the same unit and time, judged against the limits the
 * original was, pointing at the one it corrects. A signed-in person only (the route); correcting
 * an out-of-limit reading also needs `manage`, so a deviation can't be quietly written away. A
 * correction that is still out of limits reuses an open corrective action of the chain of
 * corrections back to the original reading, or opens a new one, which notifies managers like an
 * out-of-limit reading (`reading_out_of_limit`, emailed after commit). The correction is a
 * person's own entry, so it is approved as written; a pending reading it replaces leaves the
 * review queue.
 */
export async function correctStorageReading(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: StorageReadingCorrectInput,
  options: { canManage: boolean; access?: FacilityAccess },
) {
  const access = options.access ?? ALL_FACILITIES;
  let notified: NotificationRow[] = [];
  const newId = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [original] = await tx
      .select()
      .from(siteStorageReadings)
      .where(and(eq(siteStorageReadings.id, id), eq(siteStorageReadings.workspaceId, workspaceId)));
    if (!original) throw notFound("Storage reading");
    assertFacilityAccess(access, original.facilityId, "write", "Storage reading");
    const [already] = await tx
      .select({ id: siteStorageReadings.id })
      .from(siteStorageReadings)
      .where(eq(siteStorageReadings.correctsReadingId, id));
    if (already) throw new ApiError(409, "already_corrected", "This reading has already been corrected");
    if (!original.withinLimits && !options.canManage) {
      throw new ApiError(
        403,
        "module_forbidden",
        "Correcting an out-of-limit reading needs manage access to the site module",
      );
    }
    const unit = await findUnit(tx, workspaceId, original.unitId);
    const evaluation = evaluateStorageReading(limitsOf(original), input.value);
    const [reading] = await tx
      .insert(siteStorageReadings)
      .values({
        workspaceId,
        // A correction is of the reading where it was taken, wherever the unit is now.
        facilityId: original.facilityId,
        unitId: original.unitId,
        value: input.value,
        ...limitsOf(original),
        unit: original.unit,
        withinLimits: evaluation.withinLimits,
        deviationReason: evaluation.reason,
        note: input.note ?? null,
        source: "manual",
        checkedAt: original.checkedAt,
        recordedBy: actorId,
        correctsReadingId: original.id,
        correctionReason: input.reason,
        ...reviewOnEntry("manual", actorId, new Date()),
      })
      .returning();
    const changes: ChangeInput[] = [change("site_storage_reading", reading!, reading!.facilityId)];
    if (!evaluation.withinLimits) {
      const chain = [original.id];
      for (let previous = original.correctsReadingId; previous;) {
        chain.push(previous);
        const [row] = await tx
          .select({ correctsReadingId: siteStorageReadings.correctsReadingId })
          .from(siteStorageReadings)
          .where(eq(siteStorageReadings.id, previous));
        previous = row?.correctsReadingId ?? null;
      }
      const [existing] = await tx
        .select({ id: siteCorrectiveActions.id })
        .from(siteCorrectiveActions)
        // Only an open action carries over: a closed one dealt with the earlier excursion, and a
        // reading that is still out of limits needs something open for a person to close.
        .where(and(inArray(siteCorrectiveActions.readingId, chain), eq(siteCorrectiveActions.status, "open")))
        .limit(1);
      if (!existing) {
        const [action] = await tx
          .insert(siteCorrectiveActions)
          .values(excursionAction(workspaceId, actorId, "manual", unit, reading!, undefined))
          .returning();
        changes.push(change("site_corrective_action", action!, action!.facilityId));
        // A new excursion: managers hear about it as about a reading recorded out of limits.
        notified = await notifyReadingOutOfLimit(tx, workspaceId, actorId, "site", {
          id: reading!.id,
          title: action!.title,
          facilityId: reading!.facilityId,
        });
      }
    }
    await recordChanges(tx, workspaceId, actorId, changes);
    return reading!.id;
  });
  void deliverNotifications(db, notified);
  return getStorageReading(db, workspaceId, newId, access);
}

/**
 * Reviews readings an API token recorded: a person with `manage` (checked by the route) approves
 * or rejects them, all of them or none. Every reading must exist, be `pending` and not have been
 * corrected. A rejected reading no longer counts as done, so the check is due again; a corrective
 * action it opened stays open for a person to close (the excursion may still be real).
 */
export async function reviewStorageReadings(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: StorageReadingBulkReviewInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const ids = [...new Set(input.ids)];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const rows = await tx
      .select()
      .from(siteStorageReadings)
      .where(and(eq(siteStorageReadings.workspaceId, workspaceId), inArray(siteStorageReadings.id, ids)));
    if (rows.length !== ids.length) throw notFound("Storage reading");
    for (const row of rows) assertFacilityAccess(access, row.facilityId, "write", "Storage reading");
    const reviewed = rows.filter((r) => r.reviewStatus !== "pending");
    if (reviewed.length) {
      throw new ApiError(
        409,
        "already_reviewed",
        `A reading is already ${ccpLogReviewStatusLabels[reviewed[0]!.reviewStatus].toLowerCase()}; nothing was reviewed`,
        { ids: reviewed.map((r) => r.id) },
      );
    }
    const corrected = await tx
      .select({ correctsReadingId: siteStorageReadings.correctsReadingId })
      .from(siteStorageReadings)
      .where(inArray(siteStorageReadings.correctsReadingId, ids));
    if (corrected.length) {
      throw new ApiError(
        409,
        "already_corrected",
        "A correction has replaced a reading, so there is nothing to review; nothing was reviewed",
        { ids: corrected.map((r) => r.correctsReadingId) },
      );
    }
    const updated = await tx
      .update(siteStorageReadings)
      .set({
        reviewStatus: reviewStatusFor(input.decision),
        reviewedBy: actorId,
        reviewedAt: new Date(),
        reviewNote: input.note ?? null,
      })
      .where(and(inArray(siteStorageReadings.id, ids), eq(siteStorageReadings.reviewStatus, "pending")))
      .returning();
    if (updated.length !== ids.length) {
      throw new ApiError(409, "already_reviewed", "Someone else reviewed these readings first");
    }
    await recordChanges(
      tx,
      workspaceId,
      actorId,
      updated.map((row) => change("site_storage_reading", row, row.facilityId)),
    );
  });
  const rows = await db
    .select()
    .from(siteStorageReadings)
    .where(and(eq(siteStorageReadings.workspaceId, workspaceId), inArray(siteStorageReadings.id, ids)))
    .orderBy(desc(siteStorageReadings.checkedAt), desc(siteStorageReadings.id));
  return { readings: await describeReadings(db, rows), reviewed: rows.length };
}

export async function reviewStorageReading(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: StorageReadingReviewInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await reviewStorageReadings(db, workspaceId, actorId, { ...input, ids: [id] }, access);
  return getStorageReading(db, workspaceId, id, access);
}

// Corrective actions ----------------------------------------------------------

async function findAction(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
  needed: "read" | "write" = "read",
) {
  const [row] = await db
    .select()
    .from(siteCorrectiveActions)
    .where(
      and(
        eq(siteCorrectiveActions.id, id),
        eq(siteCorrectiveActions.workspaceId, workspaceId),
        isNull(siteCorrectiveActions.deletedAt),
      ),
    );
  if (!row) throw notFound("Corrective action");
  assertFacilityAccess(access, row.facilityId, needed, "Corrective action");
  return row;
}

async function describeActions(db: Executor, rows: ActionRow[]) {
  if (rows.length === 0) return [];
  const readingIds = [...new Set(rows.map((r) => r.readingId).filter((i): i is string => !!i))];
  const [readings, names] = await Promise.all([
    readingIds.length
      ? db
          .select({ reading: siteStorageReadings, unit: siteStorageUnits })
          .from(siteStorageReadings)
          .innerJoin(siteStorageUnits, eq(siteStorageUnits.id, siteStorageReadings.unitId))
          .where(inArray(siteStorageReadings.id, readingIds))
      : Promise.resolve([] as { reading: ReadingRow; unit: UnitRow }[]),
    userNames(
      db,
      rows.flatMap((r) => [r.raisedBy, r.updatedBy, r.closedBy]),
    ),
  ]);
  const readingById = new Map(readings.map((r) => [r.reading.id, r]));
  return rows.map((row) => {
    const found = row.readingId ? readingById.get(row.readingId) : undefined;
    return {
      ...stripSoft(row),
      raisedByName: nameOf(names, row.raisedBy),
      closedByName: nameOf(names, row.closedBy),
      reading: found
        ? {
            id: found.reading.id,
            text: describeStorageReading(found.reading.value, found.reading.unit),
            limitsText: describeStorageLimits(limitsOf(found.reading), found.reading.unit),
            checkedAt: found.reading.checkedAt,
            unit: { id: found.unit.id, name: found.unit.name },
          }
        : null,
      /** What a person must still record before closing. */
      missing: missingForClose(row),
    };
  });
}

const missingForClose = (row: Pick<ActionRow, "actionTaken" | "rootCause" | "preventiveAction">) =>
  (
    [
      ["actionTaken", row.actionTaken],
      ["rootCause", row.rootCause],
      ["preventiveAction", row.preventiveAction],
    ] as const
  )
    .filter(([, v]) => !v?.trim())
    .map(([k]) => k);

export async function getSiteAction(
  db: Executor,
  workspaceId: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return (await describeActions(db, [await findAction(db, workspaceId, id, access)]))[0]!;
}

export async function listSiteActions(
  db: Database,
  workspaceId: string,
  query: SiteActionListQuery,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const where: (SQL | undefined)[] = [
    eq(siteCorrectiveActions.workspaceId, workspaceId),
    isNull(siteCorrectiveActions.deletedAt),
    facilityPredicate(narrowFacilityAccess(access, query.facilityIds), siteCorrectiveActions.facilityId),
  ];
  if (query.status !== "all") where.push(eq(siteCorrectiveActions.status, query.status));
  if (query.readingId) where.push(eq(siteCorrectiveActions.readingId, query.readingId));
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(siteCorrectiveActions)
      .where(and(...where))
      .orderBy(
        sql`(${siteCorrectiveActions.status} = 'open') desc`,
        desc(siteCorrectiveActions.createdAt),
        desc(siteCorrectiveActions.id),
      )
      .limit(query.limit)
      .offset(query.offset),
    db
      .select({ n: count() })
      .from(siteCorrectiveActions)
      .where(and(...where)),
  ]);
  const p = page(await describeActions(db, rows), total?.n, query);
  return { actions: p.rows, total: p.total, limit: p.limit, offset: p.offset };
}

/** Raises a corrective action (a person, or an agent proposing one). */
export async function createSiteAction(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: SiteActionCreateInput,
  options: { source: SiteSource; access?: FacilityAccess },
) {
  const access = options.access ?? ALL_FACILITIES;
  const id = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    let anchor: string | null = null;
    if (input.readingId) {
      const [reading] = await tx
        .select()
        .from(siteStorageReadings)
        .where(
          and(eq(siteStorageReadings.id, input.readingId), eq(siteStorageReadings.workspaceId, workspaceId)),
        );
      if (!reading) throw notFound("Storage reading");
      assertFacilityAccess(access, reading.facilityId, "read", "Storage reading");
      anchor = reading.facilityId;
      if (reading.withinLimits) {
        throw badRequest("That reading was within its limits; there is no excursion to act on");
      }
      // An out-of-limit reading opens its own action; a second open one for it would split the
      // follow-up (an agent proposing an action for a reading it just recorded, for example).
      const [open] = await tx
        .select({ id: siteCorrectiveActions.id })
        .from(siteCorrectiveActions)
        .where(and(eq(siteCorrectiveActions.readingId, reading.id), eq(siteCorrectiveActions.status, "open")))
        .limit(1);
      if (open) {
        throw new ApiError(409, "site_action_exists", "That reading already has an open corrective action", {
          actionId: open.id,
        });
      }
    }
    const facilityId = await newRecordFacility(
      tx,
      workspaceId,
      actorId,
      access,
      anchor,
      input.facilityId,
      "corrective action",
    );
    const [row] = await tx
      .insert(siteCorrectiveActions)
      .values({
        ...(input.id ? { id: input.id } : {}),
        workspaceId,
        facilityId,
        title: input.title,
        readingId: input.readingId ?? null,
        actionTaken: input.actionTaken ?? null,
        rootCause: input.rootCause ?? null,
        preventiveAction: input.preventiveAction ?? null,
        source: options.source,
        raisedBy: actorId,
        updatedBy: actorId,
      })
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_corrective_action", row!, facilityId)]);
    return row!.id;
  });
  return getSiteAction(db, workspaceId, id, access);
}

const assertActionOpen = (row: ActionRow) => {
  if (row.status !== "open") {
    throw new ApiError(409, "site_action_closed", "This corrective action is closed and can't change");
  }
};

export async function updateSiteAction(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  patch: SiteActionUpdateInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    assertActionOpen(await findAction(tx, workspaceId, id, access, "write"));
    const [row] = await tx
      .update(siteCorrectiveActions)
      .set({ ...patch, updatedBy: actorId })
      .where(eq(siteCorrectiveActions.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_corrective_action", row!, row!.facilityId)]);
  });
  return getSiteAction(db, workspaceId, id, access);
}

/** The sign-off that closes a corrective action: needs all three fields recorded. */
export async function closeSiteAction(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: SiteActionCloseInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const action = await findAction(tx, workspaceId, id, access, "write");
    assertActionOpen(action);
    const missing = missingForClose(action);
    if (missing.length) {
      throw new ApiError(
        409,
        "site_action_incomplete",
        "Record what was done, the root cause and the preventive action before closing",
        { missing },
      );
    }
    const [row] = await tx
      .update(siteCorrectiveActions)
      .set({
        status: "closed",
        closedAt: new Date(),
        closedBy: actorId,
        closureNote: input.note ?? null,
        updatedBy: actorId,
      })
      .where(eq(siteCorrectiveActions.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change("site_corrective_action", row!, row!.facilityId)]);
  });
  return getSiteAction(db, workspaceId, id, access);
}

// ─── What is due ─────────────────────────────────────────────────────────────

/**
 * Everything scheduled across the programmes and where it stands, most urgent first, computed on
 * read. `include: "due"` keeps overdue and due items only. Glass checks are grouped by area (one
 * line per area with how many items are due). `counts` holds what waits for a person: readings to
 * review, checks to sign off, clearances to give, breakages to release, open corrective actions,
 * damaged or missing glass, and pest activity on the last visit.
 */
export interface SiteDueOptions {
  withMaintenance?: boolean;
  withChecklists?: boolean;
  withProduction?: boolean;
  /** The moment to decide due states at (the notification sweep passes its own); default now. */
  now?: Date;
  /**
   * Filled with each due glass area's latest item due date. The area's line shows the earliest,
   * which moves when the oldest item is checked; the latest only moves when another item falls
   * due, so the notification sweep keys on it.
   */
  glassLatestDueOn?: Map<string, string>;
}

export async function getSiteDue(
  db: Database,
  workspaceId: string,
  query: SiteDueQuery,
  options: SiteDueOptions = {},
  access: FacilityAccess = ALL_FACILITIES,
) {
  const workspaceZone = await workspaceTimeZone(db, workspaceId);
  const now = options.now ?? new Date();
  // What's due is per facility, in each facility's zone (docs/plans/multi-site.md, phase 3).
  const scope = narrowFacilityAccess(access, query.facilityIds);
  const facilities = await visibleActiveFacilities(db, workspaceId, scope);
  const zoneOf = new Map(facilities.map((f) => [f.id, f.timeZone]));
  const facilityName = new Map(facilities.map((f) => [f.id, f.name]));
  const several = facilities.length > 1;
  /** "Where" with the facility first when the caller sees several. */
  const at = (facilityId: string, where: string | null) =>
    several ? [facilityName.get(facilityId), where].filter(Boolean).join(" · ") || null : where;
  const visible = (column: Parameters<typeof facilityPredicate>[1]) => facilityPredicate(scope, column);
  // The page's "today": the one facility's when a single one is shown, else the workspace's.
  const timeZone = facilities.length === 1 ? facilities[0]!.timeZone : workspaceZone;
  const today = todayInZone(timeZone, now);
  const items: SiteDueItem[] = [];
  const want = (programme: SiteDueItem["programme"]) => !query.programme || query.programme === programme;

  // Pest control: per facility, the next visit its latest visit set.
  if (want("pest")) {
    const lastVisits = await db
      .selectDistinctOn([sitePestVisits.facilityId])
      .from(sitePestVisits)
      .where(
        and(
          eq(sitePestVisits.workspaceId, workspaceId),
          notCorrectedVisit,
          visible(sitePestVisits.facilityId),
        ),
      )
      .orderBy(
        sitePestVisits.facilityId,
        desc(sitePestVisits.visitedOn),
        desc(sitePestVisits.createdAt),
        desc(sitePestVisits.id),
      );
    const lastAt = new Map(lastVisits.map((v) => [v.facilityId, v]));
    const withDevices = new Set(
      (
        await db
          .selectDistinct({ facilityId: sitePestDevices.facilityId })
          .from(sitePestDevices)
          .where(
            and(
              eq(sitePestDevices.workspaceId, workspaceId),
              isNull(sitePestDevices.deletedAt),
              eq(sitePestDevices.status, "active"),
              visible(sitePestDevices.facilityId),
            ),
          )
      ).map((r) => r.facilityId),
    );
    for (const facility of facilities) {
      const last = lastAt.get(facility.id);
      // The subject stays "pest-visit"; the item's facility says where (the sweep keys on both).
      const subjectId = "pest-visit";
      if (!last) {
        // Devices are in place but nobody has visited: that needs attention. No devices, no programme yet.
        if (withDevices.has(facility.id)) {
          items.push({
            programme: "pest",
            subjectId,
            facilityId: facility.id,
            title: "Pest control visit",
            where: at(facility.id, null),
            state: "due",
            dueOn: null,
            dueAt: null,
            lastAt: null,
            note: siteDueReasonLabels.no_visit_recorded,
            reason: "no_visit_recorded",
          });
        }
        continue;
      }
      const noNext = !last.nextVisitOn;
      items.push({
        programme: "pest",
        subjectId,
        facilityId: facility.id,
        title: `Pest control visit (${last.contractor})`,
        where: at(facility.id, null),
        // Without a next date nothing says when the contractor returns: treat it as needing attention.
        state: last.nextVisitOn
          ? nextVisitState(last.nextVisitOn, todayInZone(facility.timeZone, now))
          : "due",
        dueOn: last.nextVisitOn,
        dueAt: null,
        lastAt: last.visitedOn,
        note: noNext ? siteDueReasonLabels.no_next_visit : null,
        reason: noNext ? "no_next_visit" : null,
      });
    }
  }

  // Glass: one line per area (an area is at one facility).
  if (want("glass")) {
    const glass = await db
      .select()
      .from(siteGlassItems)
      .where(
        and(
          eq(siteGlassItems.workspaceId, workspaceId),
          isNull(siteGlassItems.deletedAt),
          eq(siteGlassItems.status, "active"),
          visible(siteGlassItems.facilityId),
        ),
      );
    const [last, areas] = await Promise.all([
      lastGlassChecks(
        db,
        workspaceId,
        glass.map((g) => g.id),
      ),
      areasById(
        db,
        glass.map((g) => g.areaId),
      ),
    ]);
    const byArea = new Map<
      string,
      {
        facilityId: string;
        states: DueState[];
        dueOn: string | null;
        latestDueOn: string | null;
        lastAt: Date | null;
        n: number;
      }
    >();
    for (const item of glass) {
      if (!zoneOf.has(item.facilityId)) continue; // an archived facility: nothing is due there
      const check = last.get(item.id);
      const due = siteCheckDueState({
        frequency: { every: item.checkEvery, unit: item.checkUnit },
        lastAt: check?.checkedAt ?? null,
        now,
        timeZone: zoneOf.get(item.facilityId)!,
      });
      if (query.include === "due" && !(actionableDueStates as readonly string[]).includes(due.state))
        continue;
      const entry = byArea.get(item.areaId) ?? {
        facilityId: item.facilityId,
        states: [],
        dueOn: null,
        latestDueOn: null,
        lastAt: null,
        n: 0,
      };
      entry.states.push(due.state);
      entry.n += 1;
      if (due.dueOn && (!entry.dueOn || due.dueOn < entry.dueOn)) entry.dueOn = due.dueOn;
      if (due.dueOn && (!entry.latestDueOn || due.dueOn > entry.latestDueOn)) entry.latestDueOn = due.dueOn;
      if (check && (!entry.lastAt || check.checkedAt > entry.lastAt)) entry.lastAt = check.checkedAt;
      byArea.set(item.areaId, entry);
    }
    for (const [areaId, entry] of byArea) {
      if (entry.latestDueOn) options.glassLatestDueOn?.set(areaId, entry.latestDueOn);
      const area = areas.get(areaId);
      items.push({
        programme: "glass",
        subjectId: areaId,
        facilityId: entry.facilityId,
        title: `Glass and brittle plastics checks${area ? `: ${area.name}` : ""}`,
        where: at(entry.facilityId, area?.name ?? null),
        state: [...entry.states].sort(compareDueStates)[0] ?? "ok",
        dueOn: entry.dueOn,
        dueAt: null,
        lastAt: entry.lastAt?.toISOString() ?? null,
        note: `${entry.n} ${entry.n === 1 ? "item" : "items"}`,
      });
    }
  }

  if (options.withMaintenance && want("maintenance")) {
    items.push(...(await maintenanceDueItems(db, workspaceId, today, timeZone, scope, now)));
  }

  // Storage: each active unit, in its facility's zone.
  if (want("storage")) {
    const units = (
      await db
        .select()
        .from(siteStorageUnits)
        .where(
          and(
            eq(siteStorageUnits.workspaceId, workspaceId),
            isNull(siteStorageUnits.deletedAt),
            eq(siteStorageUnits.status, "active"),
            visible(siteStorageUnits.facilityId),
          ),
        )
    ).filter((u) => zoneOf.has(u.facilityId));
    const last = await lastReadings(
      db,
      workspaceId,
      units.map((u) => u.id),
    );
    for (const unit of units) {
      const reading = last.get(unit.id) ?? null;
      const due = siteCheckDueState({
        frequency: unitFrequency(unit),
        lastAt: reading?.checkedAt ?? null,
        now,
        timeZone: zoneOf.get(unit.facilityId)!,
      });
      items.push({
        programme: "storage",
        subjectId: unit.id,
        facilityId: unit.facilityId,
        title: `${unit.name}: temperature reading`,
        where: at(unit.facilityId, unit.location),
        state: due.state,
        dueOn: due.dueOn,
        dueAt: due.dueAt,
        lastAt: reading?.checkedAt.toISOString() ?? null,
        note: describeFrequency(unitFrequency(unit)),
      });
    }
  }

  if (options.withChecklists && want("checklist")) {
    items.push(
      ...(await checklistDueItems(db, workspaceId, "site", now, timeZone, options.withProduction, scope)),
    );
  }

  const shown =
    query.include === "all"
      ? items
      : items.filter((i) => (actionableDueStates as readonly string[]).includes(i.state));

  const one = async (q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;
  const [
    awaitingReview,
    awaitingSignOff,
    openBreakages,
    openActions,
    pestActivity,
    glassProblems,
    maintenance,
  ] = await Promise.all([
    one(
      db
        .select({ n: count() })
        .from(siteStorageReadings)
        .where(
          and(
            eq(siteStorageReadings.workspaceId, workspaceId),
            eq(siteStorageReadings.reviewStatus, "pending"),
            visible(siteStorageReadings.facilityId),
            notCorrectedReading,
          ),
        ),
    ),
    options.withChecklists ? pendingSiteChecks(db, workspaceId, scope) : 0,
    one(
      db
        .select({ n: count() })
        .from(siteGlassBreakages)
        .where(
          and(
            eq(siteGlassBreakages.workspaceId, workspaceId),
            eq(siteGlassBreakages.status, "open"),
            visible(siteGlassBreakages.facilityId),
          ),
        ),
    ),
    one(
      db
        .select({ n: count() })
        .from(siteCorrectiveActions)
        .where(
          and(
            eq(siteCorrectiveActions.workspaceId, workspaceId),
            eq(siteCorrectiveActions.status, "open"),
            isNull(siteCorrectiveActions.deletedAt),
            visible(siteCorrectiveActions.facilityId),
          ),
        ),
    ),
    pestActivityOnLastVisit(db, workspaceId, scope),
    glassNeedingAction(db, workspaceId, scope),
    options.withMaintenance
      ? maintenanceCounts(db, workspaceId, scope)
      : { awaitingClearance: 0, openWorkOrders: 0 },
  ]);

  return {
    today,
    items: sortSiteDueItems(shown),
    counts: {
      overdue: items.filter((i) => i.state === "overdue").length,
      due: items.filter((i) => i.state === "due").length,
      awaitingReview,
      awaitingSignOff,
      openBreakages,
      openActions,
      pestActivity,
      glassProblems,
      ...maintenance,
    },
  };
}

/** Findings of moderate or high activity on the latest visit at each visible facility. */
async function pestActivityOnLastVisit(db: Executor, workspaceId: string, access: FacilityAccess) {
  const lastVisits = await db
    .selectDistinctOn([sitePestVisits.facilityId], { id: sitePestVisits.id })
    .from(sitePestVisits)
    .where(
      and(
        eq(sitePestVisits.workspaceId, workspaceId),
        notCorrectedVisit,
        facilityPredicate(access, sitePestVisits.facilityId),
      ),
    )
    .orderBy(
      sitePestVisits.facilityId,
      desc(sitePestVisits.visitedOn),
      desc(sitePestVisits.createdAt),
      desc(sitePestVisits.id),
    );
  if (lastVisits.length === 0) return 0;
  const findings = await db
    .select()
    .from(sitePestFindings)
    .where(
      inArray(
        sitePestFindings.visitId,
        lastVisits.map((v) => v.id),
      ),
    );
  return findings.filter((f) => activityNeedsAction(f.activity)).length;
}

/** Active items whose latest check found them damaged or missing. */
async function glassNeedingAction(db: Executor, workspaceId: string, access: FacilityAccess) {
  const items = await db
    .select({ id: siteGlassItems.id })
    .from(siteGlassItems)
    .where(
      and(
        eq(siteGlassItems.workspaceId, workspaceId),
        isNull(siteGlassItems.deletedAt),
        eq(siteGlassItems.status, "active"),
        facilityPredicate(access, siteGlassItems.facilityId),
      ),
    );
  const last = await lastGlassChecks(
    db,
    workspaceId,
    items.map((i) => i.id),
  );
  return [...last.values()].filter((c) => glassConditionNeedsAction(c.condition)).length;
}
