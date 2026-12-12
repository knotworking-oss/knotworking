import {
  canSeeFacility,
  facilityAccessFromSnapshot,
  facilityCap,
  facilityScopedEntities,
  mustStampFacility,
  type FacilityAccess,
  type SyncChange,
} from "@knotworking/core";
import type { StampedSyncChange } from "@knotworking/db";
import { isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { WorkspaceEnv } from "../env";
import { ApiError, notFound } from "../errors";
import { facilityScopeOfRoute } from "../modules/facility-scope";
import { workspaceSubPath } from "../modules/routes";

/**
 * Facility scope on workspace routes (docs/plans/multi-site.md, section 5). `workspaceAccess`
 * resolves `c.var.facilities` once per request; these helpers turn it into SQL filters and checks.
 *
 * - Lists of a scoped table add `facilityFilter`.
 * - Gets resolve the record's facility (its column, or its anchor's) and call `assertFacility`.
 * - Writes call `assertFacility(c, id, "write")` for **every** facility they read or change.
 * - Trace, recall, impact and workspace-wide exports use `requireAllFacilities`.
 */

const uuidArray = (ids: Iterable<string>) => sql`${`{${[...ids].join(",")}}`}::uuid[]`;

/**
 * A predicate limiting `column` to the visible facilities, or `undefined` for all-facilities
 * access (no filter at all). `required` columns keep only the visible facilities; `optional`
 * ones also keep group records (null).
 */
export function facilityPredicate(
  access: FacilityAccess,
  column: AnyPgColumn | SQL,
  cls: "required" | "optional" = "required",
): SQL | undefined {
  if (access.all) return undefined;
  const nullable = cls === "optional" ? isNull(column) : undefined;
  if (access.ids.size === 0) return nullable ?? sql`false`;
  const inScope = sql`${column} = any(${uuidArray(access.ids)})`;
  return nullable ? or(nullable, inScope) : inScope;
}

/**
 * A list or report narrowed to the switcher's selection (`facilityIds`): it can only narrow the
 * caller's visible facilities, never widen them. Without a selection, the caller's access.
 */
export function narrowFacilityAccess(access: FacilityAccess, ids?: readonly string[]): FacilityAccess {
  if (!ids) return access;
  return facilityAccessFromSnapshot(
    false,
    ids.filter((id) => canSeeFacility(access, id)).map((id) => ({ id, cap: "read" as const })),
  );
}

/**
 * Filters a `label` facility column (e.g. `demand_lines.facility_id`) when the caller selects
 * specific facilities (`facilityIds`). Without a selection, no filter is applied (a label never
 * restricts row visibility). With a selection, only facilities the caller can see are matched so
 * invisible facility ids cannot be probed through filtering.
 */
export function labelFacilityFilter(
  access: FacilityAccess,
  facilityIds: readonly string[] | undefined,
  column: AnyPgColumn | SQL,
): SQL | undefined {
  if (!facilityIds) return undefined;
  const visible = facilityIds.filter((id) => canSeeFacility(access, id));
  if (visible.length === 0) return sql`false`;
  return sql`${column} = any(${uuidArray(visible)})`;
}

/** Masks a label/reference facility id to `null` when the viewer can't see that facility. */
export const visibleFacilityRef = (access: FacilityAccess, facilityId: string | null): string | null =>
  facilityId !== null && canSeeFacility(access, facilityId) ? facilityId : null;

/** `facilityPredicate` for the caller of a workspace route. */
export const facilityFilter = (
  c: Context<WorkspaceEnv>,
  column: AnyPgColumn | SQL,
  cls: "required" | "optional" = "required",
) => facilityPredicate(c.var.facilities, column, cls);

/**
 * Throws unless the caller may use `facilityId` at `needed`: `404 not_found` when the facility
 * isn't visible (records at other sites don't reveal they exist, as for other workspaces), and
 * `403 facility_read_only` when the caller's cap there is `read` and `needed` is `write`. A null
 * facility (a group record or an unscoped one) passes: module access decides.
 */
export function assertFacilityAccess(
  access: FacilityAccess,
  facilityId: string | null | undefined,
  needed: "read" | "write" = "read",
  what = "Record",
) {
  if (facilityId == null) return;
  const cap = facilityCap(access, facilityId);
  if (cap === null) throw notFound(what);
  if (needed === "write" && cap === "read") {
    throw new ApiError(403, "facility_read_only", "You have read-only access at this facility");
  }
}

/** `assertFacilityAccess` for the caller of a workspace route. */
export const assertFacility = (
  c: Context<WorkspaceEnv>,
  facilityId: string | null | undefined,
  needed: "read" | "write" = "read",
  what = "Record",
) => assertFacilityAccess(c.var.facilities, facilityId, needed, what);

/**
 * For routes that need every facility (trace, recall, impact, workspace-wide exports, payroll): a
 * member restricted to some facilities gets `403 facility_scope_required`. A 403 rather than a 404
 * because the route exists and the reason is useful.
 */
export const requireAllFacilities = createMiddleware<WorkspaceEnv>(async (c, next) => {
  if (!c.var.facilities.all) {
    throw new ApiError(
      403,
      "facility_scope_required",
      "This needs access to every facility in the workspace",
    );
  }
  await next();
});

/** Module entities whose sync changes carry a facility stamp (core `facilityScope`). */
const STAMPED_MODULE_ENTITIES: ReadonlySet<string> = new Set(
  facilityScopedEntities()
    .filter((e) => mustStampFacility(e.cls))
    .map((e) => e.entity),
);
/**
 * Entities whose null-stamped sync changes are visible ONLY with all-facilities access:
 * required/derived-from-required entities (legacy pre-upgrade events) plus supplier invoices and
 * credit notes (where null means an unmatched or legacy multi-facility group-only invoice).
 */
const ALL_FACILITIES_WHEN_NULL: ReadonlySet<string> = new Set([
  ...STAMPED_MODULE_ENTITIES,
  "despatch",
  "purchase_invoice",
  "purchase_invoice_line",
  "purchase_credit_note",
  "purchase_credit_note_line",
]);
/** Attachment target types whose parent entity is facility-scoped (including receipt lines). */
const STAMPED_ATTACHMENT_TARGETS: ReadonlySet<string> = new Set([
  ...ALL_FACILITIES_WHEN_NULL,
  "purchase_receipt_line",
]);

/**
 * Drops sync-log changes stamped with a facility the viewer can't see, after module filtering.
 * Unstamped changes (null) pass. The stamp itself is server-side only and never sent. The page's
 * cursor is untouched: the viewer still advances past what they may not see.
 */
export function filterChangesByFacility(
  access: FacilityAccess,
  changes: readonly StampedSyncChange[],
): SyncChange[] {
  const out: SyncChange[] = [];
  for (const { facilityId, ...change } of changes) {
    // Legacy events of required/derived entities and group-only supplier invoices/credit notes
    // carry a null stamp and are visible only to all-facilities viewers.
    if (!access.all && facilityId === null && ALL_FACILITIES_WHEN_NULL.has(change.entity)) continue;
    // Historical or group-only attachments on scoped module records likewise stay hidden.
    if (
      !access.all &&
      facilityId === null &&
      change.entity === "attachment" &&
      typeof change.data?.entityType === "string" &&
      STAMPED_ATTACHMENT_TARGETS.has(change.data.entityType)
    ) {
      continue;
    }
    if (facilityId !== null && !access.all && !access.ids.has(facilityId)) continue;
    if (!access.all && change.data) {
      const { type, statusNote } = change.data;
      // Group plans and lot status are shared. Their linked point and failed sample may be private.
      if (change.entity === "testing_plan" && change.data.samplingPointId) {
        out.push({ ...change, data: { ...change.data, samplingPointId: null } });
        continue;
      }
      if (
        change.entity === "stock_lot" &&
        typeof statusNote === "string" &&
        statusNote.startsWith("On hold: test sample ")
      ) {
        out.push({ ...change, data: { ...change.data, statusNote: "On hold after a failed test" } });
        continue;
      }
      if (change.entity === "stock_movement" && ["despatch", "customer_return"].includes(String(type))) {
        out.push({ ...change, data: { ...change.data, reference: null } });
        continue;
      }
      if (
        change.entity === "stock_lot" &&
        typeof statusNote === "string" &&
        statusNote.startsWith("Customer return from ")
      ) {
        out.push({
          ...change,
          data: { ...change.data, statusNote: "Customer return awaiting QA disposition" },
        });
        continue;
      }
    }
    out.push(change);
  }
  return out;
}

/**
 * Facility ids that unscoped sync changes carry as a reference: the workspace's primary facility,
 * a team's facility label and a demand line's facility label. Those changes reach every viewer, so
 * the reference is cleared when the viewer can't see it, as API responses and the bootstrap do: an
 * invisible facility's id never leaves the server.
 */
const facilityRefFields: Readonly<Partial<Record<string, string>>> = {
  workspace: "primaryFacilityId",
  team: "facilityId",
  demand_line: "facilityId",
};

/** Clears facility references (`facilityRefFields`) the viewer can't see in sync changes. */
export function hideInvisibleFacilityRefs(access: FacilityAccess, changes: SyncChange[]): SyncChange[] {
  if (access.all) return changes;
  return changes.map((change) => {
    const field = facilityRefFields[change.entity];
    const ref = field && change.data ? change.data[field] : undefined;
    if (typeof ref !== "string" || canSeeFacility(access, ref)) return change;
    return { ...change, data: { ...change.data, [field!]: null } };
  });
}

/**
 * After `moduleGuard`: refuses routes classified `all_facilities` (`modules/facility-scope.ts`) to
 * callers restricted to some facilities, so a route can't forget `requireAllFacilities`.
 */
export const facilityGuard = createMiddleware<WorkspaceEnv>(async (c, next) => {
  const sub = workspaceSubPath(c.req.path);
  if (sub !== null && !c.var.facilities.all && facilityScopeOfRoute(c.req.method, sub) === "all_facilities") {
    throw new ApiError(
      403,
      "facility_scope_required",
      "This needs access to every facility in the workspace",
    );
  }
  await next();
});
