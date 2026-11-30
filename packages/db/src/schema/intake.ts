import type { IntakeDecision, IntakeFormInput } from "@knotworking/core";
import { boolean, index, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { pk, timestamps, ts, workspaceRef } from "./helpers";
import { tasks } from "./tasks";

export const intakeForms = pgTable(
  "intake_forms",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    revision: uuid("revision").notNull(),
    teamId: uuid("team_id").notNull(),
    projectId: uuid("project_id"),
    triageStateId: uuid("triage_state_id").notNull(),
    acceptStateId: uuid("accept_state_id").notNull(),
    visibility: text("visibility").$type<IntakeFormInput["visibility"]>().notNull(),
    enabled: boolean("enabled").notNull(),
    emailEnabled: boolean("email_enabled").notNull(),
    fields: jsonb("fields").$type<IntakeFormInput["fields"]>().notNull(),
    ...timestamps(),
  },
  (t) => [index("intake_forms_workspace_idx").on(t.workspaceId)],
);

export const intakeSubmissions = pgTable(
  "intake_submissions",
  {
    // Preserve retry receipts even when a task is removed from the workspace.
    taskId: uuid("task_id").primaryKey(),
    workspaceId: workspaceRef(),
    formId: uuid("form_id")
      .notNull()
      .references(() => intakeForms.id, { onDelete: "cascade" }),
    acceptStateId: uuid("accept_state_id").notNull(),
    channel: text("channel").$type<"member" | "public" | "email">().notNull(),
    deliveryKey: text("delivery_key").notNull(),
    payloadHash: text("payload_hash").notNull(),
    activatedAt: ts("activated_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("intake_submissions_delivery_key").on(t.formId, t.deliveryKey),
    index("intake_submissions_quota_idx").on(t.formId, t.channel, t.createdAt),
  ],
);

export const intakeTriage = pgTable("intake_triage", {
  taskId: uuid("task_id")
    .primaryKey()
    .references(() => tasks.id, { onDelete: "cascade" }),
  workspaceId: workspaceRef(),
  snoozedUntil: ts("snoozed_until"),
  lastDecision: jsonb("last_decision").$type<IntakeDecision>().notNull(),
  decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
  decidedAt: ts("decided_at").notNull().defaultNow(),
});
