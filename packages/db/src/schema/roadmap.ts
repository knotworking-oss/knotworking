import type { ProjectHealth, ProjectStatus, RoadmapGoalTarget } from "@knotworking/core";
import { date, index, jsonb, pgTable, text, uniqueIndex, uuid, type AnyPgColumn } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { governanceObjectives } from "./governance";
import { pk, timestamps, workspaceRef } from "./helpers";
import { projects } from "./tasks";

export const initiatives = pgTable(
  "initiatives",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => initiatives.id, { onDelete: "set null" }),
    status: text("status").$type<ProjectStatus>().notNull().default("planned"),
    health: text("health").$type<ProjectHealth>(),
    targetDate: date("target_date"),
    ...timestamps(),
  },
  (t) => [index("initiatives_workspace_idx").on(t.workspaceId)],
);

export const initiativeProjects = pgTable(
  "initiative_projects",
  {
    workspaceId: workspaceRef(),
    initiativeId: uuid("initiative_id")
      .notNull()
      .references(() => initiatives.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("initiative_projects_key").on(t.initiativeId, t.projectId)],
);

export const roadmapGoals = pgTable(
  "roadmap_goals",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    target: text("target").$type<RoadmapGoalTarget>().notNull(),
    targetId: uuid("target_id").notNull(),
    objectiveId: uuid("objective_id")
      .notNull()
      .references(() => governanceObjectives.id, { onDelete: "cascade" }),
  },
  (t) => [uniqueIndex("roadmap_goals_key").on(t.workspaceId, t.target, t.targetId)],
);

export const roadmapWorkingHours = pgTable(
  "roadmap_working_hours",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    minutes: jsonb("minutes").$type<number[]>().notNull(),
  },
  (t) => [uniqueIndex("roadmap_working_hours_key").on(t.workspaceId, t.userId)],
);
