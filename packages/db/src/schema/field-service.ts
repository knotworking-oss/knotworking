/**
 * Field service (`field_service`): jobs at customer sites, their technicians, parts and equipment,
 * job types and recurring schedules. A signed-off job is immutable: the triggers in its migration
 * refuse any change to it or to its technicians, parts and equipment. See docs/field-service.md.
 */
import type {
  FieldJobPriority,
  FieldJobStatus,
  FieldScheduleStatus,
  FieldScheduleUnit,
} from "@knotworking/core";
import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../schema";
import { assets } from "./assets";
import { siteChecklistChecks, siteChecklistTemplates } from "./checklists";
import { contracts } from "./contracts";
import { customerDeliverySites, customers } from "./customers";
import { pk, ts, workspaceRef } from "./helpers";
import { items } from "./items";
import { tasks } from "./tasks";

const userRef = (name: string) => uuid(name).references(() => users.id, { onDelete: "set null" });

/** What kind of visit a job is: its default length and the checklist it records. */
export const fieldJobTypes = pgTable(
  "field_job_types",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    defaultDurationMinutes: integer("default_duration_minutes").notNull().default(60),
    /** A general checklist template (Checklists). */
    checklistTemplateId: uuid("checklist_template_id").references(() => siteChecklistTemplates.id),
    status: text("status").$type<"active" | "archived">().notNull().default("active"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    updatedBy: userRef("updated_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("field_job_types_workspace_id_key").on(t.workspaceId, t.id),
    uniqueIndex("field_job_types_workspace_name_key").on(t.workspaceId, sql`lower(${t.name})`),
    check("field_job_types_status_check", sql`${t.status} in ('active', 'archived')`),
    check("field_job_types_duration_check", sql`${t.defaultDurationMinutes} between 5 and 1440`),
  ],
);

/**
 * A recurring visit: every N days, weeks or months from `starts_on`, generating an unscheduled job
 * for each occurrence `lead_days` ahead. `next_due_on` is the next occurrence to generate.
 */
export const fieldJobSchedules = pgTable(
  "field_job_schedules",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    title: text("title").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    siteId: uuid("site_id").references(() => customerDeliverySites.id),
    typeId: uuid("type_id").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority").$type<FieldJobPriority>().notNull().default("normal"),
    /** The maintenance contract the visits are made under (Contracts). */
    contractId: uuid("contract_id").references(() => contracts.id),
    every: integer("every").notNull(),
    unit: text("unit").$type<FieldScheduleUnit>().notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on"),
    leadDays: integer("lead_days").notNull().default(14),
    nextDueOn: date("next_due_on").notNull(),
    lastGeneratedAt: ts("last_generated_at"),
    status: text("status").$type<FieldScheduleStatus>().notNull().default("active"),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    updatedBy: userRef("updated_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("field_job_schedules_workspace_id_key").on(t.workspaceId, t.id),
    index("field_job_schedules_due_idx").on(t.workspaceId, t.status, t.nextDueOn),
    foreignKey({
      name: "field_job_schedules_type_fk",
      columns: [t.workspaceId, t.typeId],
      foreignColumns: [fieldJobTypes.workspaceId, fieldJobTypes.id],
    }),
    check("field_job_schedules_status_check", sql`${t.status} in ('active', 'paused', 'ended')`),
    check("field_job_schedules_unit_check", sql`${t.unit} in ('day', 'week', 'month')`),
    check("field_job_schedules_every_check", sql`${t.every} between 1 and 365`),
    check("field_job_schedules_lead_check", sql`${t.leadDays} between 0 and 365`),
    check("field_job_schedules_dates_check", sql`${t.endsOn} is null or ${t.endsOn} >= ${t.startsOn}`),
    check("field_job_schedules_priority_check", sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`),
  ],
);

/**
 * A job at a customer site. The site's name, address and contact are copied in (from a delivery
 * site of the customer, the customer's own details, or typed), so the job keeps what the
 * technician was sent to. Never deleted: a job is cancelled, with a reason.
 */
export const fieldJobs = pgTable(
  "field_jobs",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    reference: text("reference").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id),
    siteId: uuid("site_id").references(() => customerDeliverySites.id),
    siteName: text("site_name").notNull(),
    siteAddress: text("site_address").notNull(),
    contactName: text("contact_name"),
    contactPhone: text("contact_phone"),
    contactEmail: text("contact_email"),
    typeId: uuid("type_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority").$type<FieldJobPriority>().notNull().default("normal"),
    status: text("status").$type<FieldJobStatus>().notNull().default("unscheduled"),
    dueOn: date("due_on"),
    scheduledStart: ts("scheduled_start"),
    scheduledEnd: ts("scheduled_end"),
    enRouteAt: ts("en_route_at"),
    arrivedAt: ts("arrived_at"),
    arrivedBy: userRef("arrived_by"),
    departedAt: ts("departed_at"),
    departedBy: userRef("departed_by"),
    workNotes: text("work_notes").notNull().default(""),
    /** Customer sign-off: the name they typed and their drawn signature (a PNG data URL). */
    signedName: text("signed_name"),
    signature: text("signature"),
    signedOffAt: ts("signed_off_at"),
    signedOffBy: userRef("signed_off_by"),
    cancelledAt: ts("cancelled_at"),
    cancelledBy: userRef("cancelled_by"),
    cancelReason: text("cancel_reason"),
    /** Soft links. */
    contractId: uuid("contract_id").references(() => contracts.id),
    scheduleId: uuid("schedule_id"),
    occurrenceOn: date("occurrence_on"),
    /** The service desk ticket (a task) the job was raised from. */
    ticketTaskId: uuid("ticket_task_id").references(() => tasks.id),
    /** The task carrying the job's logged time (Time): the ticket's, or one created for it. */
    taskId: uuid("task_id").references(() => tasks.id),
    /** The checklist results recorded on the job (Checklists). */
    checklistCheckId: uuid("checklist_check_id").references(() => siteChecklistChecks.id),
    revision: integer("revision").notNull().default(1),
    createdBy: userRef("created_by"),
    updatedBy: userRef("updated_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    unique("field_jobs_workspace_id_key").on(t.workspaceId, t.id),
    uniqueIndex("field_jobs_workspace_reference_key").on(t.workspaceId, t.reference),
    uniqueIndex("field_jobs_occurrence_key")
      .on(t.scheduleId, t.occurrenceOn)
      .where(sql`${t.scheduleId} is not null`),
    index("field_jobs_workspace_status_idx").on(t.workspaceId, t.status, t.scheduledStart),
    index("field_jobs_workspace_window_idx").on(t.workspaceId, t.scheduledStart, t.scheduledEnd),
    index("field_jobs_workspace_customer_idx").on(t.workspaceId, t.customerId),
    index("field_jobs_workspace_ticket_idx").on(t.workspaceId, t.ticketTaskId),
    foreignKey({
      name: "field_jobs_type_fk",
      columns: [t.workspaceId, t.typeId],
      foreignColumns: [fieldJobTypes.workspaceId, fieldJobTypes.id],
    }),
    foreignKey({
      name: "field_jobs_schedule_fk",
      columns: [t.workspaceId, t.scheduleId],
      foreignColumns: [fieldJobSchedules.workspaceId, fieldJobSchedules.id],
    }),
    check(
      "field_jobs_status_check",
      sql`${t.status} in ('unscheduled', 'scheduled', 'en_route', 'on_site', 'completed', 'signed_off', 'cancelled')`,
    ),
    check("field_jobs_priority_check", sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`),
    check(
      "field_jobs_window_check",
      sql`(${t.scheduledStart} is null) = (${t.scheduledEnd} is null) and (${t.scheduledEnd} is null or ${t.scheduledEnd} > ${t.scheduledStart})`,
    ),
    check(
      "field_jobs_scheduled_check",
      sql`${t.status} in ('unscheduled', 'cancelled') or ${t.scheduledStart} is not null`,
    ),
    check(
      "field_jobs_arrived_check",
      sql`${t.status} not in ('on_site', 'completed', 'signed_off') or ${t.arrivedAt} is not null`,
    ),
    check(
      "field_jobs_departed_check",
      sql`(${t.status} in ('completed', 'signed_off')) = (${t.departedAt} is not null) or ${t.status} = 'cancelled'`,
    ),
    check(
      "field_jobs_signed_off_check",
      sql`(${t.status} = 'signed_off') = (${t.signedOffAt} is not null and ${t.signedName} is not null and ${t.signature} is not null)`,
    ),
    check(
      "field_jobs_cancelled_check",
      sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null and ${t.cancelReason} is not null)`,
    ),
    check("field_jobs_occurrence_check", sql`(${t.scheduleId} is null) = (${t.occurrenceOn} is null)`),
  ],
);

/** The technicians on a job (members with Field service `write`). */
export const fieldJobTechnicians = pgTable(
  "field_job_technicians",
  {
    workspaceId: workspaceRef(),
    jobId: uuid("job_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    assignedBy: userRef("assigned_by"),
    assignedAt: ts("assigned_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.userId] }),
    index("field_job_technicians_user_idx").on(t.workspaceId, t.userId),
    foreignKey({
      name: "field_job_technicians_job_fk",
      columns: [t.workspaceId, t.jobId],
      foreignColumns: [fieldJobs.workspaceId, fieldJobs.id],
    }),
  ],
);

/** Equipment serviced on a job (Assets). */
export const fieldJobAssets = pgTable(
  "field_job_assets",
  {
    workspaceId: workspaceRef(),
    jobId: uuid("job_id").notNull(),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.jobId, t.assetId] }),
    index("field_job_assets_asset_idx").on(t.workspaceId, t.assetId),
    foreignKey({
      name: "field_job_assets_job_fk",
      columns: [t.workspaceId, t.jobId],
      foreignColumns: [fieldJobs.workspaceId, fieldJobs.id],
    }),
  ],
);

/**
 * A part used on a job: an item of the catalogue (Items) or a described part. The item's code,
 * name and unit are copied. Removing one before sign-off keeps the row (`removed_at`).
 */
export const fieldJobParts = pgTable(
  "field_job_parts",
  {
    id: pk(),
    workspaceId: workspaceRef(),
    jobId: uuid("job_id").notNull(),
    itemId: uuid("item_id"),
    itemCode: text("item_code"),
    description: text("description").notNull(),
    quantity: numeric("quantity", { precision: 14, scale: 4, mode: "number" }).notNull(),
    unit: text("unit").notNull().default(""),
    createdBy: userRef("created_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    removedAt: ts("removed_at"),
    removedBy: userRef("removed_by"),
  },
  (t) => [
    unique("field_job_parts_workspace_id_key").on(t.workspaceId, t.id),
    index("field_job_parts_job_idx").on(t.workspaceId, t.jobId),
    foreignKey({
      name: "field_job_parts_job_fk",
      columns: [t.workspaceId, t.jobId],
      foreignColumns: [fieldJobs.workspaceId, fieldJobs.id],
    }),
    foreignKey({
      name: "field_job_parts_item_fk",
      columns: [t.workspaceId, t.itemId],
      foreignColumns: [items.workspaceId, items.id],
    }),
    check("field_job_parts_quantity_check", sql`${t.quantity} > 0`),
  ],
);
