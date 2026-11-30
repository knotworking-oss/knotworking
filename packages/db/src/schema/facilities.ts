import { index, pgTable, primaryKey, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { workspaceMembers } from "../schema";
import { pk, workspaceRef } from "./helpers";
import { productionLines } from "./production";
import { stockLocations } from "./stock";

export const facilities = pgTable(
  "facilities",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    code: text("code").notNull(),
    name: text("name").notNull(),
  },
  (t) => [uniqueIndex("facilities_workspace_code_key").on(t.workspaceId, t.code)],
);

export const facilityViewGrants = pgTable(
  "facility_view_grants",
  {
    facilityId: uuid("facility_id")
      .notNull()
      .references(() => facilities.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => workspaceMembers.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.facilityId, t.memberId] }),
    index("facility_view_grants_member_idx").on(t.memberId),
  ],
);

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
