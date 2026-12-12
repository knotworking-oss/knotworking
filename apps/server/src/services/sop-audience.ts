import type { ModuleId } from "@knotworking/core";
import { sops, jobRoles, sopTargets, staff, staffJobRoles, type Executor } from "@knotworking/db";
import { sql, and, eq, inArray, isNotNull, isNull } from "drizzle-orm";

/**
 * Who must read which SOP. An SOP with live targets is for the named members plus the members who
 * work at a targeted home facility or hold a targeted job role (through the active staff record linked to their login; needs the
 * `people` module). An SOP with none is for everyone with `read` on SOPs, so it has no entry here.
 * The result is not filtered by access: callers intersect it with the members who can read SOPs.
 * Kept free of the notification and SOP services so both can use it.
 */
export async function sopTargetUserIds(
  db: Executor,
  workspaceId: string,
  active: readonly ModuleId[],
  sopIds: string[],
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>();
  if (sopIds.length === 0) return result;
  const targets = await db
    .select({
      sopId: sopTargets.sopId,
      facilityId: sopTargets.facilityId,
      jobRoleId: sopTargets.jobRoleId,
      userId: sopTargets.userId,
    })
    .from(sopTargets)
    .where(
      and(
        eq(sopTargets.workspaceId, workspaceId),
        inArray(sopTargets.sopId, sopIds),
        isNull(sopTargets.deletedAt),
      ),
    );
  for (const t of targets) if (!result.has(t.sopId)) result.set(t.sopId, new Set());
  for (const t of targets) if (t.userId) result.get(t.sopId)!.add(t.userId);
  const sites = new Set(targets.flatMap((t) => (t.facilityId ? [t.facilityId] : [])));
  if (sites.size && active.includes("people")) {
    const workers = await db
      .select({ site: staff.homeFacilityId, userId: staff.userId })
      .from(staff)
      .where(
        and(
          eq(staff.workspaceId, workspaceId),
          eq(staff.status, "active"),
          isNull(staff.deletedAt),
          isNotNull(staff.userId),
          inArray(staff.homeFacilityId, [...sites]),
        ),
      );
    for (const t of targets)
      if (t.facilityId)
        for (const worker of workers)
          if (worker.site === t.facilityId) result.get(t.sopId)!.add(worker.userId!);
  }
  const roleIds = [...new Set(targets.flatMap((t) => (t.jobRoleId ? [t.jobRoleId] : [])))];
  if (roleIds.length && active.includes("people")) {
    const holders = await db
      .select({ jobRoleId: staffJobRoles.jobRoleId, userId: staff.userId })
      .from(staffJobRoles)
      .innerJoin(staff, eq(staff.id, staffJobRoles.staffId))
      .innerJoin(jobRoles, and(eq(jobRoles.id, staffJobRoles.jobRoleId), isNull(jobRoles.deletedAt)))
      .where(
        and(
          eq(staffJobRoles.workspaceId, workspaceId),
          inArray(staffJobRoles.jobRoleId, roleIds),
          isNull(staffJobRoles.deletedAt),
          eq(staff.status, "active"),
          isNull(staff.deletedAt),
          isNotNull(staff.userId),
        ),
      );
    for (const t of targets) {
      if (!t.jobRoleId) continue;
      for (const h of holders) if (h.jobRoleId === t.jobRoleId) result.get(t.sopId)!.add(h.userId!);
    }
  }
  return result;
}

/** Single-reader equivalent of sopTargetUserIds for paginated kiosk prompts.
 * No live targets means everyone. A live target with no matching reader means nobody. */
export function requiredSopForUser(userId: string, active: readonly ModuleId[]) {
  return sql`coalesce((
 select bool_or(coalesce(t.user_id=${userId},false) or
   (${active.includes("people")} and exists (
     select 1 from staff p
     where p.workspace_id=t.workspace_id and p.user_id=${userId} and p.status='active' and p.deleted_at is null
     and (p.home_facility_id=t.facility_id or exists (
       select 1 from staff_job_roles link join job_roles role on role.id=link.job_role_id
       where link.staff_id=p.id and link.job_role_id=t.job_role_id
       and link.deleted_at is null and role.deleted_at is null
     ))
   )))
 from sop_targets t where t.sop_id=${sops.id} and t.workspace_id=${sops.workspaceId} and t.deleted_at is null
 ),true)`;
}
