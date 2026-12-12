import { ALL_FACILITIES, type FacilityAccess } from "@knotworking/core";
import { assets, facilities, type ChangeInput, type Executor } from "@knotworking/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ApiError } from "../errors";
import { assertFacilityAccess } from "../middleware/facilities";
import { assertActiveFacility, chooseNewFacility } from "./production-facilities";

/**
 * Facility scope for food safety and site operations (docs/plans/multi-site.md, phase 3): HACCP,
 * Site programmes, Checklists and the Kitchen diary. Registers (pest devices, glass items, storage
 * units) and records (CCP logs, cleaning, calibration, checks, readings, visits, breakages,
 * corrective actions, day sign-offs) carry a required facility, written when they are created:
 * the anchor's (area, asset, unit, item, log, batch) when it has one, else the one chosen.
 * HACCP plans and checklist templates are optional: null is a group record.
 */

/** The asset register's facility column (0171). Read raw so this module doesn't depend on its shape. */
const assetFacility = sql<string | null>`${assets}.facility_id`;

/** The facility of an asset or area (null: a group asset, or none given). */
export async function assetFacilityId(
  db: Executor,
  workspaceId: string,
  assetId: string | null | undefined,
): Promise<string | null> {
  if (!assetId) return null;
  const [row] = await db
    .select({ facilityId: assetFacility })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), eq(assets.id, assetId)));
  return row?.facilityId ?? null;
}

/** Facilities of several assets or areas, by asset id (group assets are left out). */
export async function assetFacilityIds(
  db: Executor,
  workspaceId: string,
  ids: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map();
  const rows = await db
    .select({ id: assets.id, facilityId: assetFacility })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), inArray(assets.id, wanted)));
  return new Map(rows.filter((r) => r.facilityId).map((r) => [r.id, r.facilityId!]));
}

/**
 * The facility of a new record. With an anchor at a facility, that facility (a different one asked
 * for is `409 facility_mismatch`); without one, the one asked for or the caller's
 * (`chooseNewFacility`). Either way the caller needs write access there and it must be active.
 */
export async function newRecordFacility(
  tx: Executor,
  workspaceId: string,
  actorId: string,
  access: FacilityAccess | undefined,
  anchorFacilityId: string | null | undefined,
  requested: string | null | undefined,
  what: string,
): Promise<string> {
  const scope = access ?? ALL_FACILITIES;
  if (anchorFacilityId) {
    if (requested && requested !== anchorFacilityId) {
      throw new ApiError(
        409,
        "facility_mismatch",
        `This ${what} belongs to another facility than the one chosen`,
      );
    }
    assertFacilityAccess(scope, anchorFacilityId, "write", "Facility");
    await assertActiveFacility(tx, workspaceId, anchorFacilityId);
    return anchorFacilityId;
  }
  return chooseNewFacility(tx, workspaceId, actorId, scope, requested, what);
}

/**
 * Group records (a group HACCP plan, a group checklist) apply at every facility, so creating or
 * changing one needs all-facilities access (`403 facility_scope_required`), like other
 * workspace-wide actions.
 */
export function assertGroupWrite(access: FacilityAccess | undefined, what: string) {
  if (access && !access.all) {
    throw new ApiError(
      403,
      "facility_scope_required",
      `A group ${what} applies at every facility, so changing it needs access to every facility`,
    );
  }
}

/** An optional (group-capable) record's write check: its facility, or all facilities for a group one. */
export function assertOptionalWrite(
  access: FacilityAccess | undefined,
  facilityId: string | null | undefined,
  what: string,
) {
  if (facilityId) assertFacilityAccess(access ?? ALL_FACILITIES, facilityId, "write", what);
  else assertGroupWrite(access, what);
}

/** A sync change stamped with the facility it belongs to (`recordChanges` checks the stamp). */
export const stamped = (change: ChangeInput, facilityId: string | null | undefined): ChangeInput => ({
  ...change,
  facilityId: facilityId ?? null,
});

/** `{ id, code, name }` of facilities, for responses that name where a record is. */
export async function facilityNames(db: Executor, workspaceId: string, ids: readonly (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, { id: string; code: string; name: string }>();
  const rows = await db
    .select({ id: facilities.id, code: facilities.code, name: facilities.name })
    .from(facilities)
    .where(and(eq(facilities.workspaceId, workspaceId), inArray(facilities.id, wanted)));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Drops the upgrade-only `facilityDefaulted` flag from a row sent to clients. */
export const withoutDefaulted = <T extends { facilityDefaulted?: boolean }>(row: T) => {
  const { facilityDefaulted: _defaulted, ...rest } = row;
  return rest as Omit<T, "facilityDefaulted">;
};
