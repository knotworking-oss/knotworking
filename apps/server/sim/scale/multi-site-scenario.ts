import type { ModuleAccessLevel, ModuleId } from "@knotworking/core";
import { memberFacilityAccess, workspaceMembers } from "@knotworking/db";
import { and, eq, inArray } from "drizzle-orm";
import type { TestCtx } from "../../src/test-utils";

/**
 * The multi-site scenario's people and places, as pure data, so the multi-site plan's Phase 1 rerun
 * (docs/plans/multi-site.md, section 8) builds exactly the same workspace and only changes the hooks
 * at the bottom of this file. `multi-site.sim.ts` seeds and measures it.
 */

export interface FacilitySpec {
  index: number;
  code: string;
  name: string;
  /** The plan's optional grouping label. Not stored today: Phase 1 adds `facilities.region`. */
  region: string;
  /** The plan's `kind`. Not stored today either. */
  kind: "factory" | "outlet" | "warehouse";
}

export interface MemberSpec {
  index: number;
  email: string;
  name: string;
  title: string;
  /**
   * `all`: an area manager, technical or supply chain member who works across every facility.
   * `selected`: a site member restricted to `facilityIndexes` (from Phase 1; in the Phase 0
   * baseline both kinds saw the same data).
   */
  scope: "all" | "selected";
  facilityIndexes: number[];
}

const PLACES = [
  "Leeds",
  "York",
  "Hull",
  "Sheffield",
  "Bradford",
  "Wakefield",
  "Harrogate",
  "Doncaster",
  "Lincoln",
  "Durham",
  "Newcastle",
  "Sunderland",
  "Carlisle",
  "Lancaster",
  "Preston",
  "Bolton",
  "Chester",
  "Derby",
  "Nottingham",
  "Leicester",
  "Coventry",
  "Norwich",
  "Ipswich",
  "Oxford",
];
const REGIONS = ["North", "North East", "North West", "Midlands"];

/** Facility `i` (0-based). Every fifth is a factory, one in ten a warehouse, the rest outlets. */
export function facilitySpecs(count: number): FacilitySpec[] {
  return Array.from({ length: count }, (_, index) => {
    const place = PLACES[index % PLACES.length]! + (index >= PLACES.length ? ` ${index + 1}` : "");
    const kind = index % 5 === 0 ? "factory" : index % 10 === 3 ? "warehouse" : "outlet";
    return {
      index,
      code: `F${String(index + 1).padStart(2, "0")}`,
      name: `${place} ${kind === "factory" ? "kitchen" : kind === "warehouse" ? "depot" : "outlet"}`,
      region: REGIONS[Math.floor((index * REGIONS.length) / count)]!,
      kind,
    };
  });
}

/**
 * Member `i` (0-based). The first half are all-facilities members, the second half site members,
 * each at one facility (`i % facilities`), so every facility has the same number of site members.
 */
export function memberSpecs(count: number, facilities: number): MemberSpec[] {
  const half = Math.floor(count / 2);
  return Array.from({ length: count }, (_, index) => {
    const restricted = index >= half;
    const n = String(index + 1).padStart(3, "0");
    return {
      index,
      email: `member${n}@multisite.example.test`,
      name: `${restricted ? "Site" : "Group"} member ${n}`,
      title: restricted ? "Site supervisor" : "Area manager",
      scope: restricted ? "selected" : "all",
      facilityIndexes: restricted ? [index % facilities] : Array.from({ length: facilities }, (_, f) => f),
    };
  });
}

/**
 * The same module levels for every scenario member, so an all-facilities member and a site member
 * differ only in facility scope. Every module in `SYNC_MIX` is readable, hard dependencies
 * included (`resolveModuleAccess` drops a module whose `dependsOn` isn't readable): Despatch and
 * Sales need Customers, Training needs People, Food items needs Items.
 */
export const MEMBER_ACCESS: Partial<Record<ModuleId, ModuleAccessLevel>> = {
  items: "read",
  food_items: "read",
  recipes: "read",
  stock: "write",
  waste: "write",
  production: "write",
  routings: "read",
  demand: "read",
  customers: "read",
  despatch: "read",
  sales: "read",
  purchasing: "read",
  haccp: "write",
  site: "write",
  checklists: "write",
  food_diary: "write",
  assets: "read",
  maintenance: "read",
  quality: "read",
  people: "read",
  training: "read",
  attendance: "write",
  workforce: "read",
};

/**
 * Share of the generated sync log per owning module (`moduleOfEntity`). Attendance isn't here: clock
 * times are personal data and write nothing to the sync log (its `syncEntities` is empty), so its
 * cost is in its own routes, not in `/sync` or the bootstrap.
 */
export const SYNC_MIX: Record<string, number> = {
  /** Lots and movements, bulk-loaded into the real ledger tables too (see `multi-site.sim.ts`). */
  stock: 0.4,
  production: 0.12,
  haccp: 0.12,
  site: 0.1,
  checklists: 0.06,
  tasks: 0.06,
  purchasing: 0.04,
  despatch: 0.03,
  sales: 0.02,
  quality: 0.02,
  /** Every other entity the activity wrote (people, training, items, recipes and so on). */
  other: 0.03,
};

/**
 * Entities whose generated sync rows carry an intended facility, by the plan's classes
 * (docs/plans/multi-site.md, section 4): Required ones, and Derived ones whose anchor is Required
 * or, for purchasing, the order's delivery location. Every other entity is generated unscoped
 * (null): Never ones (stock lots, tasks, items, recipes, customers, training and the rest), and
 * Optional ones, which are generated as group records (HACCP plans and their CCPs, assets and
 * their HACCP schedules, checklist templates and their items, sales orders, quality records,
 * staff). `recordChanges` asserts a null stamp for Never entities in Phase 1, so a lot must never
 * carry one.
 *
 * Every row, scoped or not, has its `locationId`, `outputLocationId`, `deliveryLocationId` and
 * `lineId` pointed at the anchors of one facility, which is the stamped one when it's stamped.
 */
export const FACILITY_STAMPED_ENTITIES = new Set([
  // Stock: locations Required, movements Derived. Lots are Never.
  "stock_location",
  "stock_movement",
  // Production: batches Required, records Derived.
  "production_batch",
  "production_record",
  // HACCP: monitoring records Required. Plans are Optional (generated as group plans), and an
  // asset's HACCP schedule follows its asset, Optional for equipment (generated as group-owned).
  "haccp_ccp_log",
  "haccp_cleaning_record",
  "haccp_corrective_action",
  // Site programmes: storage units Required, readings Derived.
  "site_storage_unit",
  "site_storage_reading",
  // Checklists: checks Required, their results Derived. Templates are Optional.
  "checklist_check",
  "checklist_check_item",
  // Despatch: Required (the ship-from facility).
  "despatch",
  // Purchasing: orders Derived from the delivery location, lines and receipts from the order.
  "purchase_order",
  "purchase_order_line",
  "purchase_receipt",
]);

// ─── Phase 1 hooks ──────────────────────────────────────────────────────────────

/**
 * Column of `sync_changes` that receives each generated row's intended facility. Phase 0 had none
 * (null). Phase 1 added `sync_changes.facility_id`, so the restricted member's `/sync` pages are
 * filtered the way the plan's stamp works.
 */
export const SYNC_FACILITY_COLUMN: string | null = "facility_id";

/**
 * Gives each member its facility scope. Phase 0 used the report grants (`facility_view_grants`).
 * Phase 1 replaced them with `workspace_members.facility_scope` and `member_facility_access`:
 * all-facilities members keep the default `all`, site members become `selected` with their own
 * facilities (cap `full`).
 */
export async function applyFacilityScope(
  ctx: TestCtx,
  workspaceId: string,
  members: (MemberSpec & { userId: string })[],
  facilityIds: string[],
) {
  const db = ctx.handle.db;
  const selected = members.filter((m) => m.scope === "selected");
  for (let at = 0; at < selected.length; at += 1_000) {
    await db
      .update(workspaceMembers)
      .set({ facilityScope: "selected" })
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          inArray(
            workspaceMembers.userId,
            selected.slice(at, at + 1_000).map((m) => m.userId),
          ),
        ),
      );
  }
  const grants = selected.flatMap((m) =>
    m.facilityIndexes.map((f) => ({
      workspaceId,
      userId: m.userId,
      facilityId: facilityIds[f]!,
      cap: "full" as const,
    })),
  );
  for (let at = 0; at < grants.length; at += 1_000) {
    await db
      .insert(memberFacilityAccess)
      .values(grants.slice(at, at + 1_000))
      .onConflictDoNothing();
  }
}
