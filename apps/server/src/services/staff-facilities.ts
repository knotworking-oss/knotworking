import { canSeeFacility, type FacilityAccess, type SyncChange } from "@knotworking/core";
import { staff, staffJobRoles, trainingRecords, type Executor } from "@knotworking/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { assertFacilityAccess, facilityPredicate } from "../middleware/facilities";
import { requestFacilityAccess } from "../middleware/facility-recheck";
import { assertActiveFacility, chooseNewFacility } from "./production-facilities";
import { ApiError } from "../errors";

/** Full staff records, training and credentials follow the home facility. Null is shared. */
export const staffHome = (access: FacilityAccess) =>
  facilityPredicate(access, staff.homeFacilityId, "optional");
export const atHome = (access: FacilityAccess, home: string | null) =>
  home === null || canSeeFacility(access, home);

/** For the register only. The last live clock event is evaluated independently at each site. */
export function visibleStaff(access: FacilityAccess) {
  if (access.all) return undefined;
  return or(
    staffHome(access),
    sql`("staff"."status" = 'active' and (
 exists (select 1 from workforce_rota_entries r join workforce_shifts s on s.id=r.shift_id
 where r.staff_id="staff"."id" and r.workspace_id="staff"."workspace_id" and r.state='active'
 and ${facilityPredicate(access, sql`s.facility_id`)})
 or exists (select 1 from (
 select distinct on (e.facility_id) e.kind from attendance_events e
 where e.staff_id="staff"."id" and e.workspace_id="staff"."workspace_id" and e.voided_at is null
 and ${facilityPredicate(access, sql`e.facility_id`)}
 order by e.facility_id,e.at desc,e.id desc
 ) last_clock where last_clock.kind='in')
 ))`,
  );
}

export async function newStaffHome(db: Executor, ws: string, actor: string, requested?: string | null) {
  const access = requestFacilityAccess(ws);
  if (requested === null && !access.all)
    throw new ApiError(403, "facility_scope_required", "Creating group staff needs access to every facility");
  if (access.all && !requested) return null;
  return chooseNewFacility(db, ws, actor, access, requested, "staff member");
}

export async function checkHomeChange(db: Executor, ws: string, current: string | null, next: string | null) {
  if (current === next) return;
  const access = requestFacilityAccess(ws);
  assertFacilityAccess(access, next, "write", "Facility");
  if (!access.all)
    throw new ApiError(
      403,
      "facility_scope_required",
      "Moving a staff member needs access to every facility",
    );
  if (next) await assertActiveFacility(db, ws, next);
}

/** Recheck the current home too. An older sync page may predate a transfer or the migration. */
export async function filterStaffChanges(
  db: Executor,
  ws: string,
  access: FacilityAccess,
  changes: SyncChange[],
) {
  if (access.all) return changes;
  const roleIds = changes.flatMap((c) =>
    c.entity === "staff_job_role" && !c.data?.staffId ? [c.entityId] : [],
  );
  const trainingIds = changes.flatMap((c) =>
    c.entity === "attachment" &&
    c.data?.entityType === "training_record" &&
    typeof c.data.entityId === "string"
      ? [c.data.entityId]
      : [],
  );
  const roles = new Map(
    roleIds.length
      ? (
          await db
            .select({ id: staffJobRoles.id, staffId: staffJobRoles.staffId })
            .from(staffJobRoles)
            .where(and(eq(staffJobRoles.workspaceId, ws), inArray(staffJobRoles.id, roleIds)))
        ).map((r) => [r.id, r.staffId] as const)
      : [],
  );
  const records = new Map(
    trainingIds.length
      ? (
          await db
            .select({ id: trainingRecords.id, staffId: trainingRecords.staffId })
            .from(trainingRecords)
            .where(and(eq(trainingRecords.workspaceId, ws), inArray(trainingRecords.id, trainingIds)))
        ).map((r) => [r.id, r.staffId] as const)
      : [],
  );
  const owner = (c: SyncChange) => {
    if (c.entity === "staff") return c.entityId;
    if (c.entity === "staff_job_role") return c.data?.staffId ?? roles.get(c.entityId);
    if (c.entity === "training_record") return c.data?.staffId;
    if (c.entity === "attachment" && c.data?.entityType === "training_record")
      return records.get(String(c.data.entityId));
    return null;
  };
  const ids = [...new Set(changes.map(owner).filter((id): id is string => typeof id === "string"))];
  const visible = new Set(
    ids.length
      ? (
          await db
            .select({ id: staff.id })
            .from(staff)
            .where(and(eq(staff.workspaceId, ws), inArray(staff.id, ids), staffHome(access)))
        ).map((r) => r.id)
      : [],
  );
  return changes.filter((c) => {
    const id = owner(c);
    if (id === null) return true;
    return typeof id === "string" && visible.has(id);
  });
}
