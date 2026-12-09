/**
 * Goal links: Governance objectives linked to the projects (Tasks) and initiatives (Roadmap) that
 * deliver them, many to many. Owned by Governance; a link shows only to members who can read both
 * sides. Kept in its own file so the governance, tasks and roadmap schemas don't import each other.
 */
import { sql } from "drizzle-orm";
import { check, index, pgTable, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "../schema";
import { governanceObjectives } from "./governance";
import { pk, ts, workspaceRef } from "./helpers";
import { initiatives } from "./roadmap";
import { projects } from "./tasks";

export const governanceObjectiveLinks = pgTable(
  "governance_objective_links",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    objectiveId: uuid("objective_id")
      .notNull()
      .references(() => governanceObjectives.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    initiativeId: uuid("initiative_id").references(() => initiatives.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("governance_objective_links_project_key").on(t.objectiveId, t.projectId),
    uniqueIndex("governance_objective_links_initiative_key").on(t.objectiveId, t.initiativeId),
    index("governance_objective_links_project_idx").on(t.workspaceId, t.projectId),
    index("governance_objective_links_initiative_idx").on(t.workspaceId, t.initiativeId),
    check("governance_objective_links_one_target", sql`num_nonnulls(${t.projectId}, ${t.initiativeId}) = 1`),
  ],
);
