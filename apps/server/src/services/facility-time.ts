import {
  ALL_FACILITIES,
  canSeeFacility,
  facilityCap,
  facilityTimeZone,
  todayInZone,
  type FacilityAccess,
} from "@knotworking/core";
import { facilities, workspaceMembers, workspaces, type Executor } from "@knotworking/db";
import { and, asc, eq } from "drizzle-orm";
import { notFound } from "../errors";
import { assertFacilityAccess } from "../middleware/facilities";
import { workspaceTimeZone } from "./time-zone";

/**
 * Facilities' business dates for Phase 3 of docs/plans/multi-site.md: "what's due", a kitchen day
 * and a HACCP day sign-off are decided in the facility's own time zone (`facilityTimeZone`), which
 * follows the workspace's when the facility has none.
 */

export type FacilityZone = { id: string; code: string; name: string; status: string; timeZone: string };

/** Every facility of the workspace with its effective zone, active first, by code. */
export async function facilityZones(db: Executor, workspaceId: string): Promise<FacilityZone[]> {
  const [workspaceZone, rows] = await Promise.all([
    workspaceTimeZone(db, workspaceId),
    db
      .select({
        id: facilities.id,
        code: facilities.code,
        name: facilities.name,
        status: facilities.status,
        timeZone: facilities.timeZone,
      })
      .from(facilities)
      .where(eq(facilities.workspaceId, workspaceId))
      .orderBy(asc(facilities.code)),
  ]);
  return rows.map((row) => ({ ...row, timeZone: facilityTimeZone(row, workspaceZone) }));
}

/** The active facilities the caller can see (narrowed to `facilityIds` when given), with zones. */
export async function visibleActiveFacilities(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess = ALL_FACILITIES,
  facilityIds?: readonly string[],
): Promise<FacilityZone[]> {
  const wanted = facilityIds ? new Set(facilityIds) : null;
  return (await facilityZones(db, workspaceId)).filter(
    (f) => f.status === "active" && canSeeFacility(access, f.id) && (!wanted || wanted.has(f.id)),
  );
}

/** One facility's effective time zone (the workspace's when it has none or isn't found). */
export async function facilityZone(db: Executor, workspaceId: string, facilityId: string): Promise<string> {
  const [workspaceZone, [row]] = await Promise.all([
    workspaceTimeZone(db, workspaceId),
    db
      .select({ timeZone: facilities.timeZone })
      .from(facilities)
      .where(and(eq(facilities.workspaceId, workspaceId), eq(facilities.id, facilityId))),
  ]);
  return facilityTimeZone(row, workspaceZone);
}

/** Today's date (`YYYY-MM-DD`) at a facility. */
export async function facilityToday(
  db: Executor,
  workspaceId: string,
  facilityId: string,
  now: Date | number = Date.now(),
) {
  return todayInZone(await facilityZone(db, workspaceId, facilityId), now);
}

/** The facilities among `ids` the caller can write at. */
export const writableFacilities = (access: FacilityAccess, ids: readonly string[]) =>
  ids.filter((id) => facilityCap(access, id) === "full");

/**
 * The facility a per-facility page shows (a kitchen day, a sign-off sheet) when the caller names
 * none: all-facilities members see the primary; others their default facility, else their first
 * visible active one. A named one must be visible (`404` otherwise).
 */
export async function readFacility(
  db: Executor,
  workspaceId: string,
  userId: string,
  access: FacilityAccess,
  requested: string | null | undefined,
): Promise<string> {
  if (requested) {
    assertFacilityAccess(access, requested, "read", "Facility");
    const [row] = await db
      .select({ id: facilities.id })
      .from(facilities)
      .where(and(eq(facilities.workspaceId, workspaceId), eq(facilities.id, requested)));
    if (!row) throw notFound("Facility");
    return requested;
  }
  if (access.all) {
    const [workspace] = await db
      .select({ primary: workspaces.primaryFacilityId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));
    if (workspace) return workspace.primary;
  }
  const [membership] = await db
    .select({ preferred: workspaceMembers.defaultFacilityId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  const visible = await visibleActiveFacilities(db, workspaceId, access);
  const chosen = visible.find((f) => f.id === membership?.preferred) ?? visible[0];
  if (!chosen) throw notFound("Facility");
  return chosen.id;
}

/** Effective time zone by facility id (every facility of the workspace). */
export async function facilityZoneMap(db: Executor, workspaceId: string): Promise<Map<string, string>> {
  return new Map((await facilityZones(db, workspaceId)).map((f) => [f.id, f.timeZone]));
}
