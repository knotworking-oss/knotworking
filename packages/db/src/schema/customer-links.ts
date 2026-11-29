import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { customers } from "./customers";
import { pk, ts, workspaceRef } from "./helpers";

export const customerLinkKinds = [
  "service-quote",
  "sales-quote",
  "invoice",
  "order-status",
  "service-status",
] as const;
export type CustomerLinkKind = (typeof customerLinkKinds)[number];

export const customerLinks = pgTable(
  "customer_links",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    recordId: uuid("record_id").notNull(),
    kind: text("kind").$type<CustomerLinkKind>().notNull(),
    revision: integer("revision").notNull(),
    includeDelivery: boolean("include_delivery").notNull().default(false),
    tokenHash: text("token_hash").notNull().unique(),
    issuedBy: uuid("issued_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by").references(() => users.id, { onDelete: "set null" }),
    acceptedAt: ts("accepted_at"),
    acceptedByName: text("accepted_by_name"),
    acceptedEvidence: jsonb("accepted_evidence").$type<Record<string, unknown>>(),
  },
  (t) => [
    index("customer_links_record_idx").on(t.workspaceId, t.kind, t.recordId, t.createdAt),
    uniqueIndex("customer_links_acceptance_idx")
      .on(t.workspaceId, t.kind, t.recordId, t.revision)
      .where(sql`${t.acceptedAt} is not null`),
    check(
      "customer_links_kind_check",
      sql`${t.kind} in ('service-quote', 'sales-quote', 'invoice', 'order-status', 'service-status')`,
    ),
    check("customer_links_expiry_check", sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      "customer_links_acceptance_check",
      sql`(${t.acceptedAt} is null and ${t.acceptedByName} is null and ${t.acceptedEvidence} is null) or (${t.kind} in ('sales-quote', 'service-quote') and ${t.acceptedAt} is not null and ${t.acceptedByName} is not null and ${t.acceptedEvidence} is not null)`,
    ),
  ],
);
