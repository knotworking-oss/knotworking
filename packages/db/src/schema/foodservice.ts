import type { KitchenSnapshot, MenuDraft } from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { siteChecklistChecks } from "./checklists";
import { facilities } from "./facilities";
import { pk, ts, workspaceRef } from "./helpers";

const actor = (name: string) => uuid(name).references(() => users.id, { onDelete: "set null" });

export const kitchenDays = pgTable(
  "kitchen_days",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    /** Where it happened. A BEFORE INSERT trigger fills an omitted one from the workspace primary. */
    facilityId: uuid("facility_id")
      .notNull()
      .default(sql`null`),
    /** Assigned to the primary during the 0172 upgrade of a multi-facility workspace: for review. */
    facilityDefaulted: boolean("facility_defaulted").notNull().default(false),
    day: date("day").notNull(),
    openingId: uuid("opening_id").references(() => siteChecklistChecks.id),
    closingId: uuid("closing_id").references(() => siteChecklistChecks.id),
  },
  (t) => [
    foreignKey({
      columns: [t.workspaceId, t.facilityId],
      foreignColumns: [facilities.workspaceId, facilities.id],
      name: "kitchen_days_workspace_facility_fk",
    }),
    index("kitchen_days_workspace_facility_idx").on(t.workspaceId, t.facilityId),
    unique("kitchen_days_workspace_facility_day_key").on(t.workspaceId, t.facilityId, t.day),
  ],
);

export const kitchenProbes = pgTable(
  "kitchen_probes",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    /** Where it happened. A BEFORE INSERT trigger fills an omitted one from the workspace primary. */
    facilityId: uuid("facility_id")
      .notNull()
      .default(sql`null`),
    /** Assigned to the primary during the 0172 upgrade of a multi-facility workspace: for review. */
    facilityDefaulted: boolean("facility_defaulted").notNull().default(false),
    day: date("day").notNull(),
    subject: text("subject").notNull(),
    celsius: numeric("celsius", { precision: 6, scale: 2, mode: "number" }).notNull(),
    measuredAt: ts("measured_at").notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
    recordedBy: actor("recorded_by"),
    recordedByName: text("recorded_by_name").notNull(),
    note: text("note"),
  },
  (t) => [
    foreignKey({
      columns: [t.workspaceId, t.facilityId],
      foreignColumns: [facilities.workspaceId, facilities.id],
      name: "kitchen_probes_workspace_facility_fk",
    }),
    index("kitchen_probes_workspace_facility_idx").on(t.workspaceId, t.facilityId),
    index("kitchen_probes_workspace_day_idx").on(t.workspaceId, t.day),
  ],
);

export const kitchenReviews = pgTable(
  "kitchen_reviews",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    /** Where it happened. A BEFORE INSERT trigger fills an omitted one from the workspace primary. */
    facilityId: uuid("facility_id")
      .notNull()
      .default(sql`null`),
    /** Assigned to the primary during the 0172 upgrade of a multi-facility workspace: for review. */
    facilityDefaulted: boolean("facility_defaulted").notNull().default(false),
    day: date("day").notNull(),
    evidence: text("evidence").notNull(),
    snapshot: jsonb("snapshot").$type<KitchenSnapshot>().notNull(),
    reviewedAt: ts("reviewed_at").notNull().defaultNow(),
    reviewedBy: actor("reviewed_by"),
    reviewedByName: text("reviewed_by_name").notNull(),
    note: text("note").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.workspaceId, t.facilityId],
      foreignColumns: [facilities.workspaceId, facilities.id],
      name: "kitchen_reviews_workspace_facility_fk",
    }),
    index("kitchen_reviews_workspace_facility_idx").on(t.workspaceId, t.facilityId),
    index("kitchen_reviews_workspace_day_idx").on(t.workspaceId, t.day, t.reviewedAt),
  ],
);

export const foodMenus = pgTable(
  "food_menus",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    archived: boolean("archived").notNull().default(false),
    dishes: jsonb("dishes").$type<MenuDraft["dishes"]>().notNull(),
    revision: integer("revision").notNull().default(1),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("food_menus_workspace_id_key").on(t.workspaceId, t.id),
    index("food_menus_workspace_name_idx").on(t.workspaceId, t.name),
  ],
);

export const menuFacilities = pgTable(
  "menu_facilities",
  {
    workspaceId: uuid("workspace_id").notNull(),
    menuId: uuid("menu_id").notNull(),
    facilityId: uuid("facility_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.menuId, t.facilityId] }),
    foreignKey({
      columns: [t.workspaceId, t.menuId],
      foreignColumns: [foodMenus.workspaceId, foodMenus.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.facilityId],
      foreignColumns: [facilities.workspaceId, facilities.id],
    }),
  ],
);
