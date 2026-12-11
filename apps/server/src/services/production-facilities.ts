import { facilityAccessFromSnapshot, facilityCap, type FacilityAccess } from "@knotworking/core";
import {
  facilities,
  productionBatches,
  productionDeviceReadings,
  productionDevices,
  productionDowntime,
  productionLabour,
  productionLines,
  productionNonWorkingDays,
  productionPackingChecks,
  productionPackingRuns,
  productionRejects,
  productionReservations,
  stockLocations,
  workspaceMembers,
  workspaces,
  type Executor,
} from "@knotworking/db";
import { and, eq, inArray } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { assertFacilityAccess, facilityPredicate } from "../middleware/facilities";

/**
 * Production's facility scope (docs/facilities.md, docs/plans/multi-site.md section 4): lines and
 * batches carry a facility; line configuration, downtime, shifts and changeovers follow the line;
 * records, reservations, rejects, labour and packing follow the batch. Days off and devices take
 * their line's facility, or none (a group record).
 *
 * The `…FacilityOf` lookups answer the facility a record is at (404 when it doesn't exist), for
 * routes to check with `assertFacility` before acting on it.
 */

/**
 * Where a new record goes when the caller didn't say: their default facility when they can write
 * there, else their only writable one. All-facilities callers get the workspace primary. Refuses
 * an archived facility or one the caller can't write at.
 */
export async function chooseNewFacility(
  tx: Executor,
  workspaceId: string,
  actorId: string,
  access: FacilityAccess,
  requested: string | null | undefined,
  what: string,
): Promise<string> {
  let selected = requested ?? undefined;
  if (!selected && access.all) {
    const [workspace] = await tx
      .select({ primary: workspaces.primaryFacilityId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    selected = workspace?.primary ?? undefined;
  }
  if (!selected) {
    const [membership] = await tx
      .select({ preferred: workspaceMembers.defaultFacilityId })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, actorId)));
    // Only facilities the member can write at: read-only ones can't hold a new record.
    const writable = (
      await tx
        .select({ id: facilities.id })
        .from(facilities)
        .where(
          and(
            eq(facilities.workspaceId, workspaceId),
            eq(facilities.status, "active"),
            facilityPredicate(access, facilities.id),
          ),
        )
    ).filter((f) => facilityCap(access, f.id) === "full");
    selected =
      writable.find((f) => f.id === membership?.preferred)?.id ??
      (writable.length === 1 ? writable[0]!.id : undefined);
    if (!selected) throw badRequest(`Choose a facility for the ${what}`);
  }
  assertFacilityAccess(access, selected, "write", "Facility");
  await assertActiveFacility(tx, workspaceId, selected);
  return selected;
}

/** A facility of the workspace that accepts new records, or `404`/`409 facility_archived`. */
export async function assertActiveFacility(tx: Executor, workspaceId: string, facilityId: string) {
  const [target] = await tx
    .select({ status: facilities.status })
    .from(facilities)
    .where(and(eq(facilities.workspaceId, workspaceId), eq(facilities.id, facilityId)));
  if (!target) throw notFound("Facility");
  if (target.status !== "active")
    throw new ApiError(409, "facility_archived", "An archived facility accepts no new records");
}

/**
 * Where a batch is made: at its line's facility, else (on no line) where the caller says, else where
 * its output goes. A caller-chosen facility must match the line's. The output location may be at
 * another facility: callers then need write access there too (see `assertBatchTargets`).
 */
export function batchFacility(
  lineFacilityId: string | null | undefined,
  locationFacilityId: string | null | undefined,
  requested?: string | null,
): string | null {
  if (lineFacilityId && requested && lineFacilityId !== requested) {
    throw new ApiError(400, "facility_mismatch", "A batch is made at its line's facility");
  }
  return lineFacilityId ?? requested ?? locationFacilityId ?? null;
}

/**
 * A batch's line and output location must be visible and writable to whoever points the batch at
 * them, so an invisible one is a 404 (not a facility mismatch that would confirm it exists).
 */
export function assertBatchTargets(
  access: FacilityAccess,
  line: { facilityId: string } | null | undefined,
  location: { facilityId: string } | null | undefined,
) {
  if (line) assertFacilityAccess(access, line.facilityId, "write", "Line");
  if (location) assertFacilityAccess(access, location.facilityId, "write", "Location");
}

async function one(rows: Promise<{ facilityId: string | null }[]>, what: string) {
  const [row] = await rows;
  if (!row) throw notFound(what);
  return row.facilityId;
}

export const lineFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionLines.facilityId })
      .from(productionLines)
      .where(and(eq(productionLines.workspaceId, workspaceId), eq(productionLines.id, id))),
    "Production line",
  ))!;

export const batchFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionBatches)
      .where(and(eq(productionBatches.workspaceId, workspaceId), eq(productionBatches.id, id))),
    "Batch",
  ))!;

export const locationFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: stockLocations.facilityId })
      .from(stockLocations)
      .where(and(eq(stockLocations.workspaceId, workspaceId), eq(stockLocations.id, id))),
    "Location",
  ))!;

export const reservationFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionReservations)
      .innerJoin(productionBatches, eq(productionBatches.id, productionReservations.batchId))
      .where(and(eq(productionReservations.workspaceId, workspaceId), eq(productionReservations.id, id))),
    "Reservation",
  ))!;

export const packingRunFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionPackingRuns)
      .innerJoin(productionBatches, eq(productionBatches.id, productionPackingRuns.batchId))
      .where(and(eq(productionPackingRuns.workspaceId, workspaceId), eq(productionPackingRuns.id, id))),
    "Packing run",
  ))!;

export const packingCheckFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionPackingChecks)
      .innerJoin(productionPackingRuns, eq(productionPackingRuns.id, productionPackingChecks.runId))
      .innerJoin(productionBatches, eq(productionBatches.id, productionPackingRuns.batchId))
      .where(and(eq(productionPackingChecks.workspaceId, workspaceId), eq(productionPackingChecks.id, id))),
    "Packing check",
  ))!;

export const downtimeFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionLines.facilityId })
      .from(productionDowntime)
      .innerJoin(productionLines, eq(productionLines.id, productionDowntime.lineId))
      .where(and(eq(productionDowntime.workspaceId, workspaceId), eq(productionDowntime.id, id))),
    "Downtime",
  ))!;

export const rejectFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionRejects)
      .innerJoin(productionBatches, eq(productionBatches.id, productionRejects.batchId))
      .where(and(eq(productionRejects.workspaceId, workspaceId), eq(productionRejects.id, id))),
    "Reject",
  ))!;

export const labourFacilityOf = async (db: Executor, workspaceId: string, id: string) =>
  (await one(
    db
      .select({ facilityId: productionBatches.facilityId })
      .from(productionLabour)
      .innerJoin(productionBatches, eq(productionBatches.id, productionLabour.batchId))
      .where(and(eq(productionLabour.workspaceId, workspaceId), eq(productionLabour.id, id))),
    "Labour",
  ))!;

/** A device's line's facility, or null for a device on no line (a group device). */
export const deviceFacilityOf = (db: Executor, workspaceId: string, id: string) =>
  one(
    db
      .select({ facilityId: productionLines.facilityId })
      .from(productionDevices)
      .leftJoin(productionLines, eq(productionLines.id, productionDevices.lineId))
      .where(and(eq(productionDevices.workspaceId, workspaceId), eq(productionDevices.id, id))),
    "Device",
  );

/** A day off's line's facility, or null for a workspace-wide day (a group day). */
export const nonWorkingDayFacilityOf = (db: Executor, workspaceId: string, id: string) =>
  one(
    db
      .select({ facilityId: productionLines.facilityId })
      .from(productionNonWorkingDays)
      .leftJoin(productionLines, eq(productionLines.id, productionNonWorkingDays.lineId))
      .where(and(eq(productionNonWorkingDays.workspaceId, workspaceId), eq(productionNonWorkingDays.id, id))),
    "Non-working day",
  );

/** Facilities of several lines (for stamping their records' sync changes). */
export async function lineFacilities(db: Executor, lineIds: (string | null)[]) {
  const ids = [...new Set(lineIds.filter((id): id is string => !!id))];
  if (!ids.length) return new Map<string, string>();
  const rows = await db
    .select({ id: productionLines.id, facilityId: productionLines.facilityId })
    .from(productionLines)
    .where(inArray(productionLines.id, ids));
  return new Map(rows.map((r) => [r.id, r.facilityId]));
}

/** Facilities of several batches (for stamping their records' sync changes). */
export async function batchFacilities(db: Executor, batchIds: string[]) {
  const ids = [...new Set(batchIds)];
  if (!ids.length) return new Map<string, string>();
  const rows = await db
    .select({ id: productionBatches.id, facilityId: productionBatches.facilityId })
    .from(productionBatches)
    .where(inArray(productionBatches.id, ids));
  return new Map(rows.map((r) => [r.id, r.facilityId]));
}

/**
 * Group records (a workspace-wide day off, a device on no line) apply at every facility, so only
 * an all-facilities caller may write them.
 */
export function assertGroupWrite(access: FacilityAccess) {
  if (!access.all)
    throw new ApiError(
      403,
      "facility_scope_required",
      "Records for every facility need access to every facility in the workspace",
    );
}

/** Ids of the lines at the visible facilities, as a subquery, or `undefined` for all facilities. */
export function visibleLines(db: Executor, workspaceId: string, access: FacilityAccess) {
  if (access.all) return undefined;
  return db
    .select({ id: productionLines.id })
    .from(productionLines)
    .where(
      and(
        eq(productionLines.workspaceId, workspaceId),
        facilityPredicate(access, productionLines.facilityId),
      ),
    );
}

/** Ids of the batches at the visible facilities, as a subquery, or `undefined` for all facilities. */
export function visibleBatches(db: Executor, workspaceId: string, access: FacilityAccess) {
  if (access.all) return undefined;
  return db
    .select({ id: productionBatches.id })
    .from(productionBatches)
    .where(
      and(
        eq(productionBatches.workspaceId, workspaceId),
        facilityPredicate(access, productionBatches.facilityId),
      ),
    );
}

/** The part of `access` the caller can write at (its `full` facilities). */
export function writableAccess(access: FacilityAccess): FacilityAccess {
  if (access.all) return access;
  return facilityAccessFromSnapshot(
    false,
    [...access.caps].filter(([, cap]) => cap === "full").map(([id]) => ({ id, cap: "full" as const })),
  );
}
