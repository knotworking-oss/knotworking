import { canSeeFacility, type FacilityAccess, type SyncChange } from "@knotworking/core";
import { haccpPlans, haccpPlanVersions, type Executor } from "@knotworking/db";
import { and, eq, inArray, or } from "drizzle-orm";

/**
 * A group HACCP plan can cover a subset of outlets. A single facility stamp cannot
 * express that subset. Resolve the page's plan and version references in one query,
 * using the same replica snapshot as the caller. No extra query for ordinary pages.
 */
export async function filterPlanChanges(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess,
  changes: SyncChange[],
) {
  if (access.all) return changes;
  const plans = new Set<string>(),
    versions = new Set<string>();
  for (const c of changes) {
    if (c.action === "delete") continue;
    if (c.entity === "haccp_plan") plans.add(c.entityId);
    if (c.entity === "haccp_plan_version" && typeof c.data?.planId === "string") plans.add(c.data.planId);
    if (
      (c.entity === "haccp_process_step" || c.entity === "haccp_ccp") &&
      typeof c.data?.versionId === "string"
    )
      versions.add(c.data.versionId);
  }
  if (!plans.size && !versions.size) return changes;
  const rows = await db
    .select({
      plan: haccpPlans.id,
      version: haccpPlanVersions.id,
      facility: haccpPlans.facilityId,
      coverage: haccpPlans.coveredFacilityIds,
    })
    .from(haccpPlans)
    .leftJoin(
      haccpPlanVersions,
      and(eq(haccpPlanVersions.planId, haccpPlans.id), inArray(haccpPlanVersions.id, [...versions])),
    )
    .where(
      and(
        eq(haccpPlans.workspaceId, workspaceId),
        or(inArray(haccpPlans.id, [...plans]), inArray(haccpPlanVersions.id, [...versions])),
      ),
    );
  const visible = new Set<string>();
  for (const row of rows) {
    if (!(row.facility ? [row.facility] : row.coverage).some((id) => canSeeFacility(access, id))) continue;
    visible.add(row.plan);
    if (row.version) visible.add(row.version);
  }
  return changes.flatMap((c) => {
    if (c.action === "delete") return [c];
    switch (c.entity) {
      case "haccp_plan": {
        if (!visible.has(c.entityId)) return [];
        const ids = c.data?.coveredFacilityIds;
        return Array.isArray(ids)
          ? [
              {
                ...c,
                data: {
                  ...c.data,
                  coveredFacilityIds: ids.filter(
                    (id) => typeof id === "string" && canSeeFacility(access, id),
                  ),
                },
              },
            ]
          : [c];
      }
      case "haccp_plan_version":
        return typeof c.data?.planId === "string" && visible.has(c.data.planId) ? [c] : [];
      case "haccp_process_step":
      case "haccp_ccp":
        return typeof c.data?.versionId === "string" && visible.has(c.data.versionId) ? [c] : [];
      default:
        return [c];
    }
  });
}
