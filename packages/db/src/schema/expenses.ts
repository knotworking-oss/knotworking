import type { ExpenseSettings, ExpenseStatus } from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { customers } from "./customers";
import { pk, timestamps, ts, workspaceRef } from "./helpers";
import { projects } from "./tasks";

export const expenseSettings = pgTable("expense_settings", {
  workspaceId: workspaceRef().primaryKey(),
  revision: uuid("revision").notNull(),
  settings: jsonb("settings").$type<ExpenseSettings>().notNull(),
});

export const expenseClaims = pgTable(
  "expense_claims",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    claimantId: uuid("claimant_id")
      .notNull()
      .references(() => users.id),
    title: text("title").notNull(),
    currency: text("currency").notNull(),
    status: text("status").$type<ExpenseStatus>().notNull().default("draft"),
    revision: uuid("revision").notNull(),
    submittedAt: ts("submitted_at"),
    reviewedAt: ts("reviewed_at"),
    reviewedOn: date("reviewed_on"),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    rejectionReason: text("rejection_reason"),
    paidAt: ts("paid_at"),
    paidBy: uuid("paid_by").references(() => users.id),
    paymentReference: text("payment_reference"),
    ...timestamps(),
  },
  (t) => [
    unique("expense_claims_workspace_id_key").on(t.workspaceId, t.id),
    index("expense_claims_claimant_idx").on(t.workspaceId, t.claimantId, t.createdAt, t.id),
    index("expense_claims_status_idx").on(t.workspaceId, t.status, t.createdAt, t.id),
    check(
      "expense_claims_status_check",
      sql`${t.status} in ('draft', 'submitted', 'approved', 'rejected', 'paid')`,
    ),
    check("expense_claims_review_actor_check", sql`${t.reviewedBy} <> ${t.claimantId}`),
  ],
);

export const expenseLines = pgTable(
  "expense_lines",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    claimId: uuid("claim_id").notNull(),
    date: date("date").notNull(),
    kind: text("kind").$type<"expense" | "mileage">().notNull(),
    categoryId: uuid("category_id").notNull(),
    categoryName: text("category_name").notNull(),
    taxRate: numeric("tax_rate", { precision: 7, scale: 4 }).notNull(),
    accountCode: text("account_code").notNull(),
    amount: numeric("amount", { precision: 16, scale: 4 }).notNull(),
    tax: numeric("tax", { precision: 16, scale: 4 }).notNull(),
    description: text("description").notNull(),
    projectId: uuid("project_id").references(() => projects.id),
    customerId: uuid("customer_id").references(() => customers.id),
    vehicle: text("vehicle"),
    distance: numeric("distance", { precision: 8, scale: 3 }),
    mileageUnit: text("mileage_unit").$type<"mi" | "km">(),
    mileageRate: numeric("mileage_rate", { precision: 8, scale: 4 }),
    ...timestamps(),
  },
  (t) => [
    foreignKey({
      name: "expense_lines_claim_fk",
      columns: [t.workspaceId, t.claimId],
      foreignColumns: [expenseClaims.workspaceId, expenseClaims.id],
    }).onDelete("cascade"),
    index("expense_lines_claim_idx").on(t.workspaceId, t.claimId, t.createdAt, t.id),
    index("expense_lines_report_idx").on(t.workspaceId, t.date),
    check("expense_lines_amount_check", sql`${t.amount} > 0 and ${t.tax} >= 0`),
    check(
      "expense_lines_mileage_check",
      sql`(${t.kind} = 'expense' and ${t.vehicle} is null and ${t.distance} is null and ${t.mileageUnit} is null and ${t.mileageRate} is null)
        or (${t.kind} = 'mileage' and ${t.vehicle} is not null and ${t.distance} is not null and ${t.distance} > 0 and ${t.mileageUnit} in ('mi', 'km') and ${t.mileageUnit} is not null and ${t.mileageRate} is not null and ${t.mileageRate} > 0)`,
    ),
  ],
);
