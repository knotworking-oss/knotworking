/** Contracts: the register of customer, supplier and other contracts, one row per term. */
import type { ContractStoredStatus, ContractType } from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { customers } from "./customers";
import { pk, ts, workspaceRef } from "./helpers";
import { suppliers } from "./items";

/**
 * One term of a contract. Renewing records a successor row (`previous_id`) and marks this one
 * `renewed`. `expiring` and `expired` are derived from the dates, never stored. The notice deadline
 * is `end_date - notice_period_days`.
 */
export const contracts = pgTable(
  "contracts",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    reference: text("reference").notNull(),
    title: text("title").notNull(),
    type: text("type").$type<ContractType>().notNull().default("other"),
    status: text("status").$type<ContractStoredStatus>().notNull().default("active"),
    /** The counterparty: a customer (Customers), a supplier (Items) and/or a party named in words. */
    customerId: uuid("customer_id").references(() => customers.id),
    supplierId: uuid("supplier_id").references(() => suppliers.id),
    partyName: text("party_name"),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    startDate: date("start_date").notNull(),
    /** Null: open-ended. */
    endDate: date("end_date"),
    autoRenew: boolean("auto_renew").notNull().default(false),
    noticePeriodDays: integer("notice_period_days"),
    value: numeric("value", { precision: 14, scale: 2, mode: "number" }),
    currency: text("currency").notNull(),
    notes: text("notes").notNull().default(""),
    /** The term this one renews. A term is renewed once. */
    previousId: uuid("previous_id").references((): AnyPgColumn => contracts.id),
    terminatedOn: date("terminated_on"),
    terminatedAt: ts("terminated_at"),
    terminatedBy: uuid("terminated_by").references(() => users.id, { onDelete: "set null" }),
    terminationReason: text("termination_reason"),
    renewedAt: ts("renewed_at"),
    renewedBy: uuid("renewed_by").references(() => users.id, { onDelete: "set null" }),
    revision: integer("revision").notNull().default(1),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
    deletedBy: uuid("deleted_by").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("contracts_workspace_reference_key").on(t.workspaceId, t.reference),
    uniqueIndex("contracts_previous_key")
      .on(t.previousId)
      .where(sql`${t.previousId} is not null and ${t.deletedAt} is null`),
    index("contracts_workspace_status_idx").on(t.workspaceId, t.status, t.endDate),
    index("contracts_workspace_customer_idx").on(t.workspaceId, t.customerId),
    index("contracts_workspace_supplier_idx").on(t.workspaceId, t.supplierId),
    index("contracts_workspace_owner_idx").on(t.workspaceId, t.ownerId),
    check("contracts_status_check", sql`${t.status} in ('draft', 'active', 'terminated', 'renewed')`),
    check(
      "contracts_type_check",
      sql`${t.type} in ('sales', 'supply', 'service', 'lease', 'licence', 'nda', 'partnership', 'other')`,
    ),
    check(
      "contracts_party_check",
      sql`${t.customerId} is not null or ${t.supplierId} is not null or ${t.partyName} is not null`,
    ),
    check("contracts_dates_check", sql`${t.endDate} is null or ${t.endDate} >= ${t.startDate}`),
    check("contracts_value_check", sql`${t.value} is null or ${t.value} >= 0`),
    check(
      "contracts_notice_check",
      sql`${t.noticePeriodDays} is null or ${t.noticePeriodDays} between 0 and 3650`,
    ),
    check(
      "contracts_terminated_check",
      sql`(${t.status} = 'terminated') = (${t.terminatedAt} is not null and ${t.terminatedOn} is not null)`,
    ),
    check("contracts_renewed_check", sql`(${t.status} = 'renewed') = (${t.renewedAt} is not null)`),
  ],
);
