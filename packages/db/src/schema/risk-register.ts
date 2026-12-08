import type {
  RiskMatrix,
  RiskRating,
  RiskScoreSnapshot,
  riskActivityKinds,
  riskControlEffectiveness,
  riskControlTypes,
  riskStatuses,
} from "@knotworking/core";
import { sql } from "drizzle-orm";
import { check, date, index, integer, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { governanceObjectives } from "./governance";
import { hseRecords } from "./hse";
import { pk, ts, workspaceRef } from "./helpers";
import { tasks } from "./tasks";

export const riskRegisterMatrix = pgTable("risk_register_matrix", {
  workspaceId: workspaceRef().primaryKey(),
  revision: uuid("revision").notNull(),
  matrix: jsonb("matrix").$type<RiskMatrix>().notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
});

export const riskRegisterRisks = pgTable(
  "risk_register_risks",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    revision: uuid("revision").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull(),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    description: text("description").notNull(),
    cause: text("cause").notNull(),
    consequence: text("consequence").notNull(),
    inherent: jsonb("inherent").$type<RiskRating>().notNull(),
    residual: jsonb("residual").$type<RiskRating>().notNull(),
    reviewEveryDays: integer("review_every_days").notNull(),
    nextReviewOn: date("next_review_on").notNull(),
    status: text("status").$type<(typeof riskStatuses)[number]>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("risk_register_risks_due_idx")
      .on(t.workspaceId, t.nextReviewOn)
      .where(sql`${t.status} <> 'closed'`),
    index("risk_register_risks_list_idx").on(t.workspaceId, t.updatedAt, t.id),
  ],
);

const riskId = () =>
  uuid("risk_id")
    .notNull()
    .references(() => riskRegisterRisks.id, { onDelete: "cascade" });
const author = () => uuid("actor_id").references(() => users.id, { onDelete: "set null" });

export const riskRegisterControls = pgTable(
  "risk_register_controls",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    riskId: riskId(),
    description: text("description").notNull(),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    type: text("type").$type<(typeof riskControlTypes)[number]>().notNull(),
    effectiveness: text("effectiveness").$type<(typeof riskControlEffectiveness)[number]>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("risk_register_controls_risk_idx").on(t.workspaceId, t.riskId)],
);

export const riskRegisterActions = pgTable(
  "risk_register_actions",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    riskId: riskId(),
    description: text("description").notNull(),
    completedAt: ts("completed_at"),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("risk_register_actions_risk_idx").on(t.workspaceId, t.riskId)],
);

export const riskRegisterReferences = pgTable(
  "risk_register_references",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    riskId: riskId(),
    objectiveId: uuid("objective_id").references(() => governanceObjectives.id, { onDelete: "cascade" }),
    hseRecordId: uuid("hse_record_id").references(() => hseRecords.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("risk_register_reference_objective_key").on(t.riskId, t.objectiveId),
    uniqueIndex("risk_register_reference_hse_key").on(t.riskId, t.hseRecordId),
    check("risk_register_reference_one_target", sql`num_nonnulls(${t.objectiveId}, ${t.hseRecordId}) = 1`),
  ],
);

export const riskRegisterReviews = pgTable(
  "risk_register_reviews",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    riskId: riskId(),
    actorId: author(),
    reviewedOn: date("reviewed_on").notNull(),
    nextReviewOn: date("next_review_on").notNull(),
    scores: jsonb("scores").$type<RiskScoreSnapshot>().notNull(),
    notes: text("notes").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("risk_register_reviews_risk_idx").on(t.workspaceId, t.riskId, t.createdAt, t.id)],
);

export const riskRegisterActivity = pgTable(
  "risk_register_activity",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    riskId: riskId(),
    actorId: author(),
    source: text("source").$type<"session" | "token" | "internal">().notNull(),
    kind: text("kind").$type<(typeof riskActivityKinds)[number]>().notNull(),
    subjectId: uuid("subject_id"),
    fields: jsonb("fields").$type<string[]>().notNull().default([]),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("risk_register_activity_risk_idx").on(t.workspaceId, t.riskId, t.createdAt, t.id)],
);
