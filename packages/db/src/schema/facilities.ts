import type { FacilityCap, FacilityKind, FacilityStatus } from "@knotworking/core";
import { index, integer, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { pk, timestamps, workspaceRef } from "./helpers";
import { stockLocations } from "./stock";
import { productionLines } from "./production";

/**
 * The workspace's places: factories, outlets, warehouses, kitchens, offices (docs/facilities.md,
 * docs/plans/multi-site.md). Every workspace has at least one, and `workspaces.primary_facility_id`
 * names the one new records default to: a trigger gives a new workspace a `MAIN` facility.
 * Facilities are flat (no nesting) and never deleted while records point at them: archive instead.
 * Synced as the platform entity `facility`, stamped with its own id, so members who can't see a
 * facility never receive it.
 */
export const facilities = pgTable(
  "facilities",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    /** Unique per workspace, stored in uppercase. */
    code: text("code").notNull(),
    name: text("name").notNull(),
    /** For icons and defaults only, never for access (`facilityKinds` in core). */
    kind: text("kind").$type<FacilityKind>().notNull().default("other"),
    /** `active` or `archived`: an archived facility takes no new records and leaves the switcher. */
    status: text("status").$type<FacilityStatus>().notNull().default("active"),
    /** Optional grouping label ("North"). Never takes part in access checks. */
    region: text("region"),
    /** Printed as "deliver to" and "ship from" on documents. */
    address: text("address"),
    phone: text("phone"),
    /** IANA zone for the facility's business dates; null follows the workspace's zone. */
    timeZone: text("time_zone"),
    revision: integer("revision").notNull().default(1),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("facilities_workspace_code_key").on(t.workspaceId, t.code),
    uniqueIndex("facilities_workspace_id_key").on(t.workspaceId, t.id),
  ],
);

/**
 * The facilities of a member whose `workspace_members.facility_scope` is `selected`, with a cap
 * each (`full` keeps their module level there, `read` caps it at read). Ignored for owners, admins
 * and `all` members. Changes are recorded as `facility_access` in the sync log.
 */
export const memberFacilityAccess = pgTable(
  "member_facility_access",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    cap: text("cap").$type<FacilityCap>().notNull().default("full"),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("member_facility_access_key").on(t.workspaceId, t.userId, t.facilityId),
    index("member_facility_access_facility_idx").on(t.facilityId),
  ],
);

/** Compatibility mirror for installations upgrading from 0163. */
export const facilityStockLocations = pgTable(
  "facility_stock_locations",
  {
    locationId: uuid("location_id")
      .primaryKey()
      .references(() => stockLocations.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
  },
  (t) => [index("facility_stock_locations_facility_idx").on(t.facilityId)],
);

/** Compatibility mirror for installations upgrading from 0164. */
export const facilityProductionLines = pgTable(
  "facility_production_lines",
  {
    lineId: uuid("line_id")
      .primaryKey()
      .references(() => productionLines.id, { onDelete: "cascade" }),
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
  },
  (t) => [index("facility_production_lines_facility_idx").on(t.facilityId)],
);
