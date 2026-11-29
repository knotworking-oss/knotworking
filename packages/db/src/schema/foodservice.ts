import type { KitchenSnapshot, MenuDraft } from "@knotworking/core";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { siteChecklistChecks } from "./checklists";
import { pk, ts, workspaceRef } from "./helpers";

const actor = (name: string) => uuid(name).references(() => users.id, { onDelete: "set null" });

export const kitchenDays = pgTable(
  "kitchen_days",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    day: date("day").notNull(),
    openingId: uuid("opening_id").references(() => siteChecklistChecks.id),
    closingId: uuid("closing_id").references(() => siteChecklistChecks.id),
  },
  (t) => [unique("kitchen_days_workspace_day_key").on(t.workspaceId, t.day)],
);

export const kitchenProbes = pgTable(
  "kitchen_probes",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    day: date("day").notNull(),
    subject: text("subject").notNull(),
    celsius: numeric("celsius", { precision: 6, scale: 2, mode: "number" }).notNull(),
    measuredAt: ts("measured_at").notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
    recordedBy: actor("recorded_by"),
    recordedByName: text("recorded_by_name").notNull(),
    note: text("note"),
  },
  (t) => [index("kitchen_probes_workspace_day_idx").on(t.workspaceId, t.day)],
);

export const kitchenReviews = pgTable(
  "kitchen_reviews",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    day: date("day").notNull(),
    evidence: text("evidence").notNull(),
    snapshot: jsonb("snapshot").$type<KitchenSnapshot>().notNull(),
    reviewedAt: ts("reviewed_at").notNull().defaultNow(),
    reviewedBy: actor("reviewed_by"),
    reviewedByName: text("reviewed_by_name").notNull(),
    note: text("note").notNull(),
  },
  (t) => [index("kitchen_reviews_workspace_day_idx").on(t.workspaceId, t.day, t.reviewedAt)],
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
  (t) => [index("food_menus_workspace_name_idx").on(t.workspaceId, t.name)],
);
