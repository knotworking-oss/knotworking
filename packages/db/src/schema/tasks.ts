/**
 * Tasks module (`tasks`): workflow states, labels, projects, tasks, their labels and
 * dependencies, and comments. Teams are platform (`../schema`). See docs/modules.md.
 */
import type {
  CycleEstimateScale,
  CustomFieldOption,
  CustomFieldTarget,
  CustomFieldType,
  DocContent,
  ProjectHealth,
  ProjectStatus,
  TagColorName,
  TaskActivityDetails,
  TaskActivitySource,
  TaskRelationKind,
  TaskViewScope,
  TaskViewSpec,
  WorkflowStateType,
} from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { teams, users } from "../schema";
import { documents } from "./docs";
import { pk, timestamps, ts, workspaceRef } from "./helpers";

// ─── Workflow ────────────────────────────────────────────────────────────────

export const workflowStates = pgTable(
  "workflow_states",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").$type<WorkflowStateType>().notNull(),
    description: text("description"),
    sortOrder: text("sort_order").notNull(),
    ...timestamps(),
  },
  (t) => [index("workflow_states_team_idx").on(t.teamId)],
);

export const labels = pgTable(
  "labels",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    /** Null = workspace-wide label, available to every team. */
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").$type<TagColorName>().notNull().default("gray"),
    ...timestamps(),
  },
  (t) => [index("labels_workspace_idx").on(t.workspaceId)],
);

// ─── Projects ────────────────────────────────────────────────────────────────

export const projects = pgTable(
  "projects",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    description: text("description"),
    icon: text("icon"),
    color: text("color").$type<TagColorName>().notNull().default("purple"),
    status: text("status").$type<ProjectStatus>().notNull().default("planned"),
    health: text("health").$type<ProjectHealth>(),
    leadId: uuid("lead_id").references(() => users.id, { onDelete: "set null" }),
    startDate: date("start_date"),
    targetDate: date("target_date"),
    sortOrder: text("sort_order").notNull(),
    completedAt: ts("completed_at"),
    lastUpdateAt: ts("last_update_at"),
    ...timestamps(),
  },
  (t) => [index("projects_workspace_idx").on(t.workspaceId)],
);

/** Projects can span multiple teams. */
export const projectTeams = pgTable(
  "project_teams",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    ...timestamps(),
  },
  (t) => [uniqueIndex("project_teams_project_team_key").on(t.projectId, t.teamId)],
);

export const projectMilestones = pgTable(
  "project_milestones",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    targetDate: date("target_date"),
    sortOrder: text("sort_order").notNull(),
    completedAt: ts("completed_at"),
    ...timestamps(),
  },
  (t) => [index("project_milestones_project_idx").on(t.projectId)],
);

export const projectSections = pgTable(
  "project_sections",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    sortOrder: text("sort_order").notNull(),
    ...timestamps(),
  },
  (t) => [index("project_sections_project_idx").on(t.projectId)],
);

export const projectMembers = pgTable(
  "project_members",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    contributor: boolean("contributor").notNull().default(false),
    /** Null inherits the default for the lead and contributors. */
    following: boolean("following"),
    ...timestamps(),
  },
  (t) => [uniqueIndex("project_members_project_user_key").on(t.projectId, t.userId)],
);

export const projectUpdates = pgTable(
  "project_updates",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    health: text("health").$type<ProjectHealth>().notNull(),
    body: jsonb("body").$type<DocContent>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("project_updates_project_id_idx").on(t.projectId, t.id)],
);

export const projectUpdateComments = pgTable(
  "project_update_comments",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    updateId: uuid("update_id")
      .notNull()
      .references(() => projectUpdates.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    body: jsonb("body").$type<DocContent>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("project_update_comments_update_id_idx").on(t.updateId, t.id)],
);

// ─── Tasks ──────────────────────────────────────────────────────────────────

export const cycleSettings = pgTable("cycle_settings", {
  id: uuid("team_id")
    .primaryKey()
    .references(() => teams.id, { onDelete: "cascade" }),
  workspaceId: workspaceRef(),
  cadenceDays: integer("cadence_days").notNull(),
  estimateScale: text("estimate_scale").$type<CycleEstimateScale>().notNull(),
});

export const cycles = pgTable(
  "cycles",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    name: text("name").notNull(),
    startsOn: date("starts_on").notNull(),
    /** Exclusive workspace-local date. */
    endsOn: date("ends_on").notNull(),
    estimateScale: text("estimate_scale").$type<CycleEstimateScale>().notNull(),
    activeSlot: boolean("active_slot").notNull().default(false),
    rolledOverAt: ts("rolled_over_at"),
  },
  (t) => [
    uniqueIndex("cycles_team_number_key").on(t.teamId, t.number),
    uniqueIndex("cycles_team_start_key").on(t.teamId, t.startsOn),
    uniqueIndex("cycles_one_active_per_team")
      .on(t.teamId)
      .where(sql`${t.activeSlot}`),
    check("cycles_dates_in_order", sql`${t.endsOn} > ${t.startsOn}`),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    source: text("source").$type<"form" | "email">(),
    reference: text("reference"),
    description: jsonb("description").$type<DocContent>(),
    stateId: uuid("state_id")
      .notNull()
      .references(() => workflowStates.id),
    /** 0 none · 1 urgent · 2 high · 3 medium · 4 low */
    priority: smallint("priority").notNull().default(0),
    /** Time estimate in minutes, compared with the task's logged `time_entries`. */
    estimateMinutes: integer("estimate_minutes"),
    estimatePoints: integer("estimate_points"),
    cycleId: uuid("cycle_id").references(() => cycles.id, { onDelete: "set null" }),
    assigneeId: uuid("assignee_id").references(() => users.id, { onDelete: "set null" }),
    creatorId: uuid("creator_id").references(() => users.id, { onDelete: "set null" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    milestoneId: uuid("milestone_id").references(() => projectMilestones.id, { onDelete: "set null" }),
    sectionId: uuid("section_id").references(() => projectSections.id, { onDelete: "set null" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => tasks.id, { onDelete: "set null" }),
    /** When work is planned to begin (Gantt bars run start → due). Never after `due_date`. */
    startDate: date("start_date"),
    dueDate: date("due_date"),
    sortOrder: text("sort_order").notNull(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
    canceledAt: ts("canceled_at"),
    ...timestamps(),
  },
  (t) => [
    index("tasks_workspace_updated_idx").on(t.workspaceId, t.updatedAt),
    /** Backs the recent-task bootstrap window: open states by state_id, and recent closed tasks by (state_id, updated_at). */
    index("tasks_workspace_state_updated_idx")
      .on(t.workspaceId, t.stateId, t.updatedAt)
      .where(sql`${t.deletedAt} is null`),
    index("tasks_cycle_idx")
      .on(t.cycleId)
      .where(sql`${t.cycleId} is not null`),
    index("tasks_team_state_idx").on(t.teamId, t.stateId),
    index("tasks_assignee_idx").on(t.assigneeId),
    index("tasks_project_idx").on(t.projectId),
    index("tasks_milestone_idx").on(t.milestoneId),
    index("tasks_section_idx").on(t.sectionId),
    index("tasks_parent_idx").on(t.parentId),
    uniqueIndex("tasks_workspace_reference_key").on(t.workspaceId, t.reference),
  ],
);

/** A prefix keeps its sequence even when a team changes its key or another team reuses it. */
export const taskReferenceCounters = pgTable(
  "task_reference_counters",
  {
    workspaceId: workspaceRef(),
    prefix: text("prefix").notNull(),
    lastNumber: integer("last_number").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.prefix] })],
);

export const taskLabels = pgTable(
  "task_labels",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    labelId: uuid("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
    ...timestamps(),
  },
  (t) => [uniqueIndex("task_labels_task_label_key").on(t.taskId, t.labelId)],
);

/** Task transitions used to reconstruct each cycle at a local-day boundary. */
export const cycleTaskEvents = pgTable(
  "cycle_task_events",
  {
    sequence: integer("sequence").primaryKey().generatedAlwaysAsIdentity(),
    cycleId: uuid("cycle_id")
      .notNull()
      .references(() => cycles.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").notNull(),
    happenedAt: ts("happened_at").notNull(),
    present: boolean("present").notNull(),
    estimateMinutes: integer("estimate_minutes"),
    estimatePoints: integer("estimate_points"),
    completedAt: ts("completed_at"),
    canceledAt: ts("canceled_at"),
  },
  (t) => [index("cycle_task_events_history_idx").on(t.cycleId, t.happenedAt, t.sequence)],
);

export const taskEvents = pgTable(
  "task_events",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    source: text("source").$type<TaskActivitySource>().notNull(),
    details: jsonb("details").$type<TaskActivityDetails>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("task_events_workspace_task_id_idx").on(t.workspaceId, t.taskId, t.id)],
);

export const taskViews = pgTable(
  "task_views",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    scope: text("scope").$type<TaskViewScope>().notNull(),
    name: text("name").notNull(),
    icon: text("icon"),
    spec: jsonb("spec").$type<TaskViewSpec>().notNull(),
    ...timestamps(),
  },
  (t) => [
    index("task_views_workspace_idx").on(t.workspaceId),
    check(
      "task_views_scope_check",
      sql`${t.scope} in ('personal', 'team', 'workspace') and (${t.scope} = 'team') = (${t.teamId} is not null)`,
    ),
  ],
);

export const taskFollowers = pgTable(
  "task_followers",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    following: boolean("following").notNull(),
    ...timestamps(),
  },
  (t) => [uniqueIndex("task_followers_task_user_key").on(t.taskId, t.userId)],
);

/**
 * Directed dependencies and duplicates, plus symmetric links stored in ID order.
 * For duplicates, blocking_task_id is the duplicate and blocked_task_id is its original.
 */
export const taskRelations = pgTable(
  "task_relations",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    blockingTaskId: uuid("blocking_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    blockedTaskId: uuid("blocked_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TaskRelationKind>().notNull().default("blocks"),
    creatorId: uuid("creator_id").references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("task_relations_blocking_blocked_key").on(t.blockingTaskId, t.blockedTaskId, t.kind),
    uniqueIndex("task_relations_duplicate_key")
      .on(t.blockingTaskId)
      .where(sql`${t.kind} = 'duplicate_of'`),
    index("task_relations_blocked_idx").on(t.blockedTaskId),
    index("task_relations_workspace_idx").on(t.workspaceId),
    check("task_relations_not_self", sql`${t.blockingTaskId} <> ${t.blockedTaskId}`),
    check("task_relations_kind", sql`${t.kind} in ('blocks', 'related', 'duplicate_of')`),
    check(
      "task_relations_related_order",
      sql`${t.kind} <> 'related' or ${t.blockingTaskId} < ${t.blockedTaskId}`,
    ),
  ],
);

export const customFieldDefinitions = pgTable(
  "custom_field_definitions",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    target: text("target").$type<CustomFieldTarget>().notNull(),
    type: text("type").$type<CustomFieldType>().notNull(),
    name: text("name").notNull(),
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    options: jsonb("options").$type<CustomFieldOption[]>().notNull().default([]),
    sortOrder: text("sort_order").notNull(),
    ...timestamps(),
  },
  (t) => [
    index("custom_field_definitions_workspace_idx").on(t.workspaceId, t.target),
    check("custom_field_definitions_single_scope", sql`num_nonnulls(${t.teamId}, ${t.projectId}) <= 1`),
  ],
);

export const customFieldValues = pgTable(
  "custom_field_values",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    fieldId: uuid("field_id")
      .notNull()
      .references(() => customFieldDefinitions.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    textValue: text("text_value"),
    numberValue: numeric("number_value", { mode: "number" }),
    dateValue: date("date_value"),
    optionIds: jsonb("option_ids").$type<string[]>(),
    personId: uuid("person_id").references(() => users.id, { onDelete: "cascade" }),
    booleanValue: boolean("boolean_value"),
  },
  (t) => [
    uniqueIndex("custom_field_values_task_key").on(t.taskId, t.fieldId),
    uniqueIndex("custom_field_values_project_key").on(t.projectId, t.fieldId),
    index("custom_field_values_field_idx").on(t.fieldId),
    check("custom_field_values_single_target", sql`num_nonnulls(${t.taskId}, ${t.projectId}) = 1`),
    check(
      "custom_field_values_single_value",
      sql`num_nonnulls(${t.textValue}, ${t.numberValue}, ${t.dateValue}, ${t.optionIds}, ${t.personId}, ${t.booleanValue}) = 1`,
    ),
  ],
);

// ─── Comments ────────────────────────────────────────────────────────────────

export const comments = pgTable(
  "comments",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").references(() => documents.id, { onDelete: "cascade" }),
    /** Threaded replies. */
    parentId: uuid("parent_id").references((): AnyPgColumn => comments.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    body: jsonb("body").$type<DocContent>().notNull(),
    editedAt: ts("edited_at"),
    ...timestamps(),
  },
  (t) => [index("comments_task_idx").on(t.taskId), index("comments_document_idx").on(t.documentId)],
);

// ─── Trigger-maintained summary tables ───────────────────────────────────────

/**
 * Sentinel UUID representing a NULL `project_id` or `milestone_id` in `task_summary_buckets`,
 * so all primary-key columns are NOT NULL and `ON CONFLICT` works without nullable key quirks.
 */
export const TASK_SUMMARY_NULL_KEY = "00000000-0000-0000-0000-000000000000";

/**
 * Live task counts and estimate totals grouped by `(workspace, team, state, project, milestone)`.
 * Maintained transactionally by statement-level Postgres triggers on `tasks`, so every write path
 * (API mutations, bulk edits, cascades, scripts, tests) stays exact and `repeatable read` bootstrap
 * snapshots always match `tasks` and the sync cursor. Never written directly by the application.
 *
 * Keying by `team_id` and `state_id` (rather than state category) means archiving/restoring a team
 * or changing a workflow state's category requires no trigger work — reads join live `teams` and
 * current `workflow_states.type`.
 */
export const taskSummaryBuckets = pgTable(
  "task_summary_buckets",
  {
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    stateId: uuid("state_id")
      .notNull()
      .references(() => workflowStates.id, { onDelete: "cascade" }),
    /** `TASK_SUMMARY_NULL_KEY` when `tasks.project_id` is null. */
    projectKey: uuid("project_key").notNull(),
    /** `TASK_SUMMARY_NULL_KEY` when `tasks.milestone_id` is null. */
    milestoneKey: uuid("milestone_key").notNull(),
    taskCount: integer("task_count").notNull(),
    estimateMinutes: bigint("estimate_minutes", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.teamId, t.stateId, t.projectKey, t.milestoneKey] })],
);

/**
 * Live task-label usage counts grouped by `(workspace, team, label)`. Maintained transactionally
 * by Postgres triggers on `task_labels` and `tasks` (team moves, soft/hard deletes). Reads join
 * active `teams` so archived teams are excluded automatically. Never written by the application.
 */
export const taskLabelSummary = pgTable(
  "task_label_summary",
  {
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    labelId: uuid("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
    taskCount: integer("task_count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.teamId, t.labelId] })],
);

/**
 * Total logged minutes on live tasks with a project, grouped by `(workspace, team, project)`.
 * Maintained transactionally by Postgres triggers on `time_entries` and `tasks` (project/team
 * changes, soft/hard deletes). Reads join active `teams`. Never written by the application.
 */
export const taskProjectTimeSummary = pgTable(
  "task_project_time_summary",
  {
    workspaceId: workspaceRef(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    loggedMinutes: bigint("logged_minutes", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.teamId, t.projectId] })],
);
