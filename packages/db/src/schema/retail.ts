import type { RetailKind, RetailReview } from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { facilities } from "./facilities";
import { ts, workspaceRef } from "./helpers";

export const retailRecords = pgTable(
  "retail_records",
  {
    workspaceId: workspaceRef(),
    id: uuid("id").notNull(),
    /**
     * Facility where this waste, till import or stock count occurred: the stock location's
     * facility when one is given, else chosen explicitly or defaulted to the caller's site.
     * A BEFORE INSERT trigger fills an omitted one from the workspace primary.
     */
    facilityId: uuid("facility_id")
      .notNull()
      .default(sql`null`),
    /** Assigned to the primary during the 0170 upgrade of a multi-facility workspace: for review. */
    facilityDefaulted: boolean("facility_defaulted").notNull().default(false),
    kind: text("kind").$type<RetailKind>().notNull(),
    requestHash: text("request_hash").notNull(),
    review: jsonb("review").$type<RetailReview>().notNull(),
    movementIds: uuid("movement_ids").array().notNull(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    appliedAt: ts("applied_at").notNull().defaultNow(),
    reversedAt: ts("reversed_at"),
    reversedBy: uuid("reversed_by").references(() => users.id, { onDelete: "set null" }),
    reversalReason: text("reversal_reason"),
    reversalMovementIds: uuid("reversal_movement_ids").array(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    foreignKey({
      columns: [t.workspaceId, t.facilityId],
      foreignColumns: [facilities.workspaceId, facilities.id],
      name: "retail_records_workspace_facility_fk",
    }),
    check("retail_records_kind_check", sql`${t.kind} in ('waste', 'pos_import', 'count')`),
    index("retail_records_history_idx").on(t.workspaceId, t.kind, t.appliedAt, t.id),
    index("retail_records_workspace_facility_kind_idx").on(
      t.workspaceId,
      t.facilityId,
      t.kind,
      t.appliedAt,
      t.id,
    ),
  ],
);

export const retailSaleKeys = pgTable(
  "retail_sale_keys",
  {
    workspaceId: workspaceRef(),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.source, t.externalId] })],
);
