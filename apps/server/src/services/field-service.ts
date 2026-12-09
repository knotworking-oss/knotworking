import {
  addDaysToIsoDate,
  canMoveFieldJob,
  dueFieldOccurrences,
  fieldDoubleBookings,
  fieldJobCancellableStatuses,
  fieldJobLiveStatuses,
  hasModuleLevel,
  isFieldJobOpen,
  newId,
  startOfDayInZone,
  todayInZone,
  type FieldDispatchQuery,
  type FieldJobCancelInput,
  type FieldJobChecklistInput,
  type FieldJobCreateInput,
  type FieldJobListQuery,
  type FieldJobPartInput,
  type FieldJobScheduleInput,
  type FieldJobSignOffInput,
  type FieldJobStatus,
  type FieldJobStepInput,
  type FieldJobTimeInput,
  type FieldJobTypeCreateInput,
  type FieldJobTypeUpdateInput,
  type FieldJobUpdateInput,
  type FieldScheduleCreateInput,
  type FieldScheduleListQuery,
  type FieldScheduleUpdateInput,
  type ModuleId,
  type TaskCreateInput,
  type WorkspaceRole,
} from "@knotworking/core";
import {
  assets,
  contracts,
  customerDeliverySites,
  customerDocumentClaims,
  customerDocuments,
  customers,
  fieldJobAssets,
  fieldJobParts,
  fieldJobSchedules,
  fieldJobTechnicians,
  fieldJobTypes,
  fieldJobs,
  items,
  lockWorkspaceLog,
  recordChanges,
  serviceDeskTickets,
  siteChecklistCheckItems,
  siteChecklistChecks,
  siteChecklistItems,
  siteChecklistTemplates,
  tasks,
  timeEntries,
  users,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { recordChecklistCheck } from "./checklists";
import { executeLedgerCommand } from "./ledger-command";
import {
  audience,
  deliverNotifications,
  insertNotifications,
  memberAccess,
  type NotificationDraft,
  type NotificationRow,
} from "./notifications";
import { createTask } from "./tasks";
import { createTimeEntry } from "./time-entries";
import { workspaceTimeZone } from "./time-zone";
import { getActiveWorkspaceModules } from "./workspace-modules";

/**
 * Field service: jobs at customer sites. A job's site, address and contact are copied in when it is
 * created (or its site changes). Scheduling sets a window and technicians; arrival, departure and
 * the customer's sign-off are recorded by people. Once signed off a job is immutable (the service
 * refuses with `409 job_signed_off`, and the migration's triggers refuse any update). Soft
 * dependencies resolve only for callers who can read them (`FieldLinks`, decided by the route).
 */

type Job = typeof fieldJobs.$inferSelect;
type JobType = typeof fieldJobTypes.$inferSelect;
type Schedule = typeof fieldJobSchedules.$inferSelect;

/** The soft dependencies the caller can read. */
export interface FieldLinks {
  items: boolean;
  assets: boolean;
  checklists: boolean;
  time: boolean;
  invoicing: boolean;
  serviceDesk: boolean;
  contracts: boolean;
}

export interface FieldActor {
  id: string;
  role: WorkspaceRole;
}

const conflict = (message: string, code = "job_conflict") => new ApiError(409, code, message);

const jobChange = (row: Pick<Job, "id" | "revision">) => ({
  entity: "field_job" as const,
  entityId: row.id,
  action: "upsert" as const,
  data: { id: row.id, revision: row.revision },
});
const typeChange = (row: Pick<JobType, "id" | "revision">) => ({
  entity: "field_job_type" as const,
  entityId: row.id,
  action: "upsert" as const,
  data: { id: row.id, revision: row.revision },
});
const scheduleChange = (row: Pick<Schedule, "id" | "revision">) => ({
  entity: "field_job_schedule" as const,
  entityId: row.id,
  action: "upsert" as const,
  data: { id: row.id, revision: row.revision },
});

const referenceOf = (id: string) => `FJ-${id.slice(-12).toUpperCase()}`;

function requireRevision(row: { revision: number }, expected: number, what = "job") {
  if (row.revision !== expected)
    throw conflict(`This ${what} changed. Reload and review the latest version`, "revision_conflict");
}

/** Every write to a job goes through here: a signed-off or cancelled job is final. */
function requireOpen(job: Job) {
  if (job.status === "signed_off")
    throw conflict("This job was signed off by the customer and can't be changed", "job_signed_off");
  if (job.status === "cancelled") throw conflict("This job was cancelled", "job_cancelled");
}

function requireMove(job: Job, to: FieldJobStatus) {
  requireOpen(job);
  if (!canMoveFieldJob(job.status, to))
    throw conflict(
      `A ${job.status.replace("_", " ")} job can't move to ${to.replace("_", " ")}`,
      "job_status",
    );
}

async function loadJob(db: Executor, workspaceId: string, id: string, lock = false) {
  const query = db
    .select()
    .from(fieldJobs)
    .where(and(eq(fieldJobs.workspaceId, workspaceId), eq(fieldJobs.id, id)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw notFound("Job");
  return row;
}

async function loadType(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(fieldJobTypes)
    .where(and(eq(fieldJobTypes.workspaceId, workspaceId), eq(fieldJobTypes.id, id)));
  if (!row) throw badRequest("Choose a job type");
  return row;
}

async function activeType(db: Executor, workspaceId: string, id: string) {
  const row = await loadType(db, workspaceId, id);
  if (row.status !== "active") throw conflict(`${row.name} is archived`, "type_archived");
  return row;
}

/** Formats a window for notifications, in the workspace's time zone. */
function windowText(start: Date | null, end: Date | null, zone: string) {
  if (!start || !end) return undefined;
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
  return `${day.format(start)} ${time.format(start)}–${time.format(end)}`;
}

// ─── Job types ───────────────────────────────────────────────────────────────

async function assertChecklistTemplate(db: Executor, workspaceId: string, id: string | null | undefined) {
  if (!id) return;
  const [row] = await db
    .select({ kind: siteChecklistTemplates.kind, status: siteChecklistTemplates.status })
    .from(siteChecklistTemplates)
    .where(
      and(
        eq(siteChecklistTemplates.workspaceId, workspaceId),
        eq(siteChecklistTemplates.id, id),
        isNull(siteChecklistTemplates.deletedAt),
      ),
    );
  if (!row || row.kind !== "general") throw badRequest("Choose a general checklist template");
  if (row.status !== "active") throw conflict("That checklist is archived", "checklist_archived");
}

export async function listJobTypes(db: Executor, workspaceId: string, links: FieldLinks) {
  const rows = await db
    .select({
      type: fieldJobTypes,
      checklistName: siteChecklistTemplates.name,
    })
    .from(fieldJobTypes)
    .leftJoin(siteChecklistTemplates, eq(siteChecklistTemplates.id, fieldJobTypes.checklistTemplateId))
    .where(eq(fieldJobTypes.workspaceId, workspaceId))
    .orderBy(asc(fieldJobTypes.status), asc(fieldJobTypes.name));
  return {
    types: rows.map(({ type: { workspaceId: _ws, ...type }, checklistName }) => ({
      ...type,
      checklist:
        links.checklists && type.checklistTemplateId && checklistName
          ? { id: type.checklistTemplateId, name: checklistName }
          : null,
    })),
  };
}

const duplicateName = (e: unknown) =>
  e instanceof Error &&
  /field_job_types_workspace_name_key/.test(`${e.message} ${String((e as { cause?: unknown }).cause)}`);

export async function createJobType(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: FieldJobTypeCreateInput,
  links: FieldLinks,
) {
  try {
    await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      await assertChecklistTemplate(tx, workspaceId, input.checklistTemplateId);
      const [row] = await tx
        .insert(fieldJobTypes)
        .values({ ...input, workspaceId, createdBy: actorId, updatedBy: actorId })
        .returning();
      await recordChanges(tx, workspaceId, actorId, [typeChange(row!)]);
    });
  } catch (e) {
    if (duplicateName(e)) throw conflict("A job type with that name exists", "type_exists");
    throw e;
  }
  return listJobTypes(db, workspaceId, links);
}

export async function updateJobType(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobTypeUpdateInput,
  links: FieldLinks,
) {
  try {
    await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const current = await loadType(tx, workspaceId, id);
      requireRevision(current, input.expectedRevision, "job type");
      const { expectedRevision: _r, ...fields } = input;
      if (fields.checklistTemplateId)
        await assertChecklistTemplate(tx, workspaceId, fields.checklistTemplateId);
      const [row] = await tx
        .update(fieldJobTypes)
        .set({ ...fields, revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
        .where(eq(fieldJobTypes.id, id))
        .returning();
      await recordChanges(tx, workspaceId, actorId, [typeChange(row!)]);
    });
  } catch (e) {
    if (duplicateName(e)) throw conflict("A job type with that name exists", "type_exists");
    throw e;
  }
  return listJobTypes(db, workspaceId, links);
}

// ─── Checks ─────────────────────────────────────────────────────────────────

async function activeCustomer(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select()
    .from(customers)
    .where(and(eq(customers.workspaceId, workspaceId), eq(customers.id, id), isNull(customers.deletedAt)));
  if (!row) throw badRequest("Choose a customer of the register");
  if (row.status !== "active") throw conflict("Choose an active customer", "customer_archived");
  return row;
}

interface SiteOverrides {
  siteId?: string | null | undefined;
  siteName?: string | null | undefined;
  siteAddress?: string | null | undefined;
  contactName?: string | null | undefined;
  contactPhone?: string | null | undefined;
  contactEmail?: string | null | undefined;
}

/**
 * Where the technician goes: a delivery site of the customer, else the customer's own details,
 * with any field the caller typed in taking precedence.
 */
async function resolveSite(
  db: Executor,
  workspaceId: string,
  customer: typeof customers.$inferSelect,
  input: SiteOverrides,
) {
  let base = {
    siteId: null as string | null,
    siteName: customer.name,
    siteAddress: customer.address,
    contactName: customer.contactName,
    contactPhone: customer.phone,
    contactEmail: customer.email,
  };
  if (input.siteId) {
    const [site] = await db
      .select()
      .from(customerDeliverySites)
      .where(
        and(
          eq(customerDeliverySites.workspaceId, workspaceId),
          eq(customerDeliverySites.id, input.siteId),
          eq(customerDeliverySites.customerId, customer.id),
          isNull(customerDeliverySites.deletedAt),
        ),
      );
    if (!site) throw badRequest("Choose one of the customer's sites");
    if (site.status !== "active") throw conflict("That site is archived", "site_archived");
    base = {
      siteId: site.id,
      siteName: site.name,
      siteAddress: site.address,
      contactName: site.contactName ?? customer.contactName,
      contactPhone: site.phone ?? customer.phone,
      contactEmail: site.email ?? customer.email,
    };
  }
  const pick = <K extends keyof typeof base>(key: K) =>
    input[key as keyof SiteOverrides] !== undefined && input[key as keyof SiteOverrides] !== null
      ? (input[key as keyof SiteOverrides] as (typeof base)[K])
      : base[key];
  const site = {
    siteId: base.siteId,
    siteName: pick("siteName") || customer.name,
    siteAddress: pick("siteAddress") ?? "",
    contactName: pick("contactName"),
    contactPhone: pick("contactPhone"),
    contactEmail: pick("contactEmail"),
  };
  if (!site.siteAddress.trim()) throw badRequest("Give the site's address");
  return site;
}

async function assertAssets(db: Executor, workspaceId: string, ids: readonly string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return unique;
  const rows = await db
    .select({ id: assets.id })
    .from(assets)
    .where(and(eq(assets.workspaceId, workspaceId), inArray(assets.id, unique), isNull(assets.deletedAt)));
  if (rows.length !== unique.length) throw badRequest("Choose assets of the register");
  return unique;
}

async function assertContract(db: Executor, workspaceId: string, id: string | null | undefined) {
  if (!id) return;
  const [row] = await db
    .select({ id: contracts.id })
    .from(contracts)
    .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.id, id), isNull(contracts.deletedAt)));
  if (!row) throw badRequest("Choose a contract of the register");
}

async function assertTicket(db: Executor, workspaceId: string, taskId: string) {
  const [row] = await db
    .select({ taskId: serviceDeskTickets.taskId })
    .from(serviceDeskTickets)
    .innerJoin(tasks, eq(tasks.id, serviceDeskTickets.taskId))
    .where(
      and(
        eq(serviceDeskTickets.workspaceId, workspaceId),
        eq(serviceDeskTickets.taskId, taskId),
        isNull(tasks.deletedAt),
      ),
    );
  if (!row) throw badRequest("Choose a service desk ticket");
}

/** Technicians are members who can write Field service. */
async function assertTechnicians(
  db: Executor,
  workspaceId: string,
  active: readonly ModuleId[],
  ids: readonly string[],
) {
  const unique = [...new Set(ids)];
  if (!unique.length) return unique;
  const access = await memberAccess(db, workspaceId, active);
  for (const id of unique)
    if (!hasModuleLevel(access.get(id)?.field_service, "write"))
      throw badRequest("Assign members who can work on Field service jobs");
  return unique;
}

async function replaceAssets(tx: Transaction, workspaceId: string, jobId: string, ids: readonly string[]) {
  await tx
    .delete(fieldJobAssets)
    .where(and(eq(fieldJobAssets.workspaceId, workspaceId), eq(fieldJobAssets.jobId, jobId)));
  if (ids.length)
    await tx.insert(fieldJobAssets).values(ids.map((assetId) => ({ workspaceId, jobId, assetId })));
}

// ─── Views ──────────────────────────────────────────────────────────────────

async function techniciansOf(db: Executor, workspaceId: string, jobIds: readonly string[]) {
  if (!jobIds.length) return new Map<string, string[]>();
  const rows = await db
    .select({ jobId: fieldJobTechnicians.jobId, userId: fieldJobTechnicians.userId })
    .from(fieldJobTechnicians)
    .where(
      and(eq(fieldJobTechnicians.workspaceId, workspaceId), inArray(fieldJobTechnicians.jobId, [...jobIds])),
    )
    .orderBy(asc(fieldJobTechnicians.assignedAt), asc(fieldJobTechnicians.userId));
  const byJob = new Map<string, string[]>();
  for (const row of rows) byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), row.userId]);
  return byJob;
}

/** List rows: the job without its signature image, with customer, type and technicians. */
async function summarize(db: Executor, workspaceId: string, rows: Job[]) {
  const ids = rows.map((r) => r.id);
  const customerIds = [...new Set(rows.map((r) => r.customerId))];
  const typeIds = [...new Set(rows.map((r) => r.typeId))];
  const [techs, customerRows, typeRows] = await Promise.all([
    techniciansOf(db, workspaceId, ids),
    customerIds.length
      ? db
          .select({ id: customers.id, code: customers.code, name: customers.name })
          .from(customers)
          .where(and(eq(customers.workspaceId, workspaceId), inArray(customers.id, customerIds)))
      : [],
    typeIds.length
      ? db
          .select({ id: fieldJobTypes.id, name: fieldJobTypes.name })
          .from(fieldJobTypes)
          .where(and(eq(fieldJobTypes.workspaceId, workspaceId), inArray(fieldJobTypes.id, typeIds)))
      : [],
  ]);
  const customerById = new Map(customerRows.map((c) => [c.id, c]));
  const typeById = new Map(typeRows.map((t) => [t.id, t]));
  return rows.map(({ workspaceId: _ws, signature: _signature, ...row }) => ({
    ...row,
    customer: customerById.get(row.customerId) ?? null,
    type: typeById.get(row.typeId) ?? null,
    technicianIds: techs.get(row.id) ?? [],
  }));
}
export type FieldJobSummary = Awaited<ReturnType<typeof summarize>>[number];

/** The other live jobs of these technicians that overlap this window. */
async function overlapping(
  db: Executor,
  workspaceId: string,
  job: { id: string; scheduledStart: Date | null; scheduledEnd: Date | null },
  technicianIds: readonly string[],
) {
  if (!job.scheduledStart || !job.scheduledEnd || !technicianIds.length) return [];
  const rows = await db
    .select({
      technicianId: fieldJobTechnicians.userId,
      id: fieldJobs.id,
      reference: fieldJobs.reference,
      title: fieldJobs.title,
      scheduledStart: fieldJobs.scheduledStart,
      scheduledEnd: fieldJobs.scheduledEnd,
    })
    .from(fieldJobTechnicians)
    .innerJoin(fieldJobs, eq(fieldJobs.id, fieldJobTechnicians.jobId))
    .where(
      and(
        eq(fieldJobTechnicians.workspaceId, workspaceId),
        inArray(fieldJobTechnicians.userId, [...technicianIds]),
        ne(fieldJobs.id, job.id),
        inArray(fieldJobs.status, [...fieldJobLiveStatuses]),
        lt(fieldJobs.scheduledStart, job.scheduledEnd),
        gt(fieldJobs.scheduledEnd, job.scheduledStart),
      ),
    )
    .orderBy(asc(fieldJobs.scheduledStart));
  return rows;
}

export async function getJob(db: Executor, workspaceId: string, id: string, links: FieldLinks) {
  const job = await loadJob(db, workspaceId, id);
  const [summary] = await summarize(db, workspaceId, [job]);
  const technicianIds = summary!.technicianIds;
  const live = (fieldJobLiveStatuses as readonly string[]).includes(job.status);

  const [partRows, assetRows, contractRow, ticketRow, checklist, time, invoice, clashes, site] =
    await Promise.all([
      db
        .select()
        .from(fieldJobParts)
        .where(and(eq(fieldJobParts.workspaceId, workspaceId), eq(fieldJobParts.jobId, id)))
        .orderBy(asc(fieldJobParts.createdAt), asc(fieldJobParts.id)),
      links.assets
        ? db
            .select({ id: assets.id, code: assets.code, name: assets.name, kind: assets.kind })
            .from(fieldJobAssets)
            .innerJoin(assets, eq(assets.id, fieldJobAssets.assetId))
            .where(and(eq(fieldJobAssets.workspaceId, workspaceId), eq(fieldJobAssets.jobId, id)))
            .orderBy(asc(assets.name))
        : [],
      links.contracts && job.contractId
        ? db
            .select({
              id: contracts.id,
              reference: contracts.reference,
              title: contracts.title,
              status: contracts.status,
            })
            .from(contracts)
            .where(eq(contracts.id, job.contractId))
            .then((r) => r[0] ?? null)
        : null,
      links.serviceDesk && job.ticketTaskId
        ? db
            .select({ taskId: tasks.id, title: tasks.title, reference: tasks.reference })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, job.ticketTaskId)))
            .then((r) => r[0] ?? null)
        : null,
      links.checklists ? checklistOf(db, workspaceId, job) : null,
      links.time && job.taskId ? timeOf(db, workspaceId, job.taskId, jobTimeSince(job)) : null,
      links.invoicing ? invoiceOf(db, workspaceId, job.id) : null,
      live ? overlapping(db, workspaceId, job, technicianIds) : [],
      job.siteId
        ? db
            .select({
              id: customerDeliverySites.id,
              code: customerDeliverySites.code,
              name: customerDeliverySites.name,
            })
            .from(customerDeliverySites)
            .where(eq(customerDeliverySites.id, job.siteId))
            .then((r) => r[0] ?? null)
        : null,
    ]);
  const itemReadable = links.items;
  return {
    ...summary!,
    signature: job.signature,
    site,
    parts: partRows.map(({ workspaceId: _ws, itemId, ...part }) => ({
      ...part,
      // The item link is Items data; the copied description stays.
      itemId: itemReadable ? itemId : null,
    })),
    assetIds: links.assets ? assetRows.map((a) => a.id) : [],
    assets: assetRows,
    contract: contractRow,
    ticket: ticketRow,
    checklist,
    time,
    invoice,
    /** Other live jobs of this job's technicians whose windows overlap this one. */
    doubleBookings: clashes,
  };
}
export type FieldJobView = Awaited<ReturnType<typeof getJob>>;

async function checklistOf(db: Executor, workspaceId: string, job: Job) {
  const [type] = await db
    .select({ templateId: fieldJobTypes.checklistTemplateId, name: siteChecklistTemplates.name })
    .from(fieldJobTypes)
    .leftJoin(siteChecklistTemplates, eq(siteChecklistTemplates.id, fieldJobTypes.checklistTemplateId))
    .where(eq(fieldJobTypes.id, job.typeId));
  if (!job.checklistCheckId && !type?.templateId) return null;
  if (job.checklistCheckId) {
    const [check] = await db
      .select()
      .from(siteChecklistChecks)
      .where(
        and(
          eq(siteChecklistChecks.workspaceId, workspaceId),
          eq(siteChecklistChecks.id, job.checklistCheckId),
        ),
      );
    const results = await db
      .select({
        itemId: siteChecklistCheckItems.itemId,
        prompt: siteChecklistCheckItems.prompt,
        result: siteChecklistCheckItems.result,
        note: siteChecklistCheckItems.note,
      })
      .from(siteChecklistCheckItems)
      .where(eq(siteChecklistCheckItems.checkId, job.checklistCheckId))
      .orderBy(asc(siteChecklistCheckItems.sortOrder));
    return {
      templateId: check?.templateId ?? type?.templateId ?? null,
      name: check?.templateName ?? type?.name ?? "Checklist",
      checkId: job.checklistCheckId,
      outcome: check?.outcome ?? null,
      performedAt: check?.performedAt ?? null,
      performedBy: check?.performedBy ?? null,
      items: results,
    };
  }
  const itemRows = await db
    .select({
      itemId: siteChecklistItems.id,
      prompt: siteChecklistItems.prompt,
      guidance: siteChecklistItems.guidance,
    })
    .from(siteChecklistItems)
    .where(and(eq(siteChecklistItems.templateId, type!.templateId!), isNull(siteChecklistItems.deletedAt)))
    .orderBy(asc(siteChecklistItems.sortOrder));
  return {
    templateId: type!.templateId,
    name: type!.name ?? "Checklist",
    checkId: null,
    outcome: null,
    performedAt: null,
    performedBy: null,
    items: itemRows.map((i) => ({ ...i, result: null, note: null })),
  };
}

/**
 * A job raised from a ticket logs time on the ticket's own task, which may already carry time
 * from before the job existed. Only time logged from the job's creation counts towards the job.
 */
function jobTimeSince(job: { taskId: string | null; ticketTaskId: string | null; createdAt: Date }) {
  return job.taskId && job.taskId === job.ticketTaskId ? job.createdAt : null;
}

async function timeOf(db: Executor, workspaceId: string, taskId: string, since: Date | null) {
  const rows = await db
    .select({
      userId: timeEntries.userId,
      minutes: sql<number>`coalesce(sum(${timeEntries.minutes}), 0)::int`,
    })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        eq(timeEntries.taskId, taskId),
        isNull(timeEntries.deletedAt),
        sql`${timeEntries.minutes} is not null`,
        since ? gte(timeEntries.createdAt, since) : undefined,
      ),
    )
    .groupBy(timeEntries.userId);
  return {
    taskId,
    totalMinutes: rows.reduce((sum, r) => sum + r.minutes, 0),
    byUser: rows.map((r) => ({ userId: r.userId, minutes: r.minutes })),
  };
}

async function invoiceOf(db: Executor, workspaceId: string, jobId: string) {
  const [row] = await db
    .select({ id: customerDocuments.id, number: customerDocuments.number, status: customerDocuments.status })
    .from(customerDocumentClaims)
    .innerJoin(customerDocuments, eq(customerDocuments.id, customerDocumentClaims.documentId))
    .where(
      and(
        eq(customerDocumentClaims.workspaceId, workspaceId),
        eq(customerDocumentClaims.kind, "field_job"),
        eq(customerDocumentClaims.sourceId, jobId),
        isNull(customerDocumentClaims.releasedAt),
      ),
    );
  return row ?? null;
}

// ─── Lists ──────────────────────────────────────────────────────────────────

export async function listJobs(
  db: Executor,
  workspaceId: string,
  query: FieldJobListQuery,
  links: FieldLinks,
) {
  const zone = await workspaceTimeZone(db, workspaceId);
  const pattern = `%${(query.q ?? "").replace(/[!%_]/g, (v) => `!${v}`)}%`;
  const like = (column: SQLWrapper) => sql`${column} ilike ${pattern} escape '!'`;
  const status =
    query.status === "all"
      ? undefined
      : query.status === "open"
        ? notInArray(fieldJobs.status, ["signed_off", "cancelled"])
        : eq(fieldJobs.status, query.status);
  const rows = await db
    .select()
    .from(fieldJobs)
    .where(
      and(
        eq(fieldJobs.workspaceId, workspaceId),
        status,
        query.customerId ? eq(fieldJobs.customerId, query.customerId) : undefined,
        query.typeId ? eq(fieldJobs.typeId, query.typeId) : undefined,
        query.scheduleId ? eq(fieldJobs.scheduleId, query.scheduleId) : undefined,
        query.ticketTaskId && links.serviceDesk ? eq(fieldJobs.ticketTaskId, query.ticketTaskId) : undefined,
        query.contractId && links.contracts ? eq(fieldJobs.contractId, query.contractId) : undefined,
        query.technicianId
          ? exists(
              db
                .select({ one: sql`1` })
                .from(fieldJobTechnicians)
                .where(
                  and(
                    eq(fieldJobTechnicians.jobId, fieldJobs.id),
                    eq(fieldJobTechnicians.userId, query.technicianId),
                  ),
                ),
            )
          : undefined,
        query.to ? lt(fieldJobs.scheduledStart, startOfDayInZone(query.to, zone)) : undefined,
        query.from ? gt(fieldJobs.scheduledEnd, startOfDayInZone(query.from, zone)) : undefined,
        query.q
          ? or(
              like(fieldJobs.reference),
              like(fieldJobs.title),
              like(fieldJobs.description),
              like(fieldJobs.workNotes),
              like(fieldJobs.siteName),
              like(fieldJobs.siteAddress),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(customers)
                  .where(and(eq(customers.id, fieldJobs.customerId), like(customers.name))),
              ),
            )
          : undefined,
      ),
    )
    // Scheduled work first, soonest first; then the backlog by target date.
    .orderBy(
      sql`${fieldJobs.scheduledStart} asc nulls last`,
      sql`${fieldJobs.dueOn} asc nulls last`,
      desc(fieldJobs.createdAt),
      desc(fieldJobs.id),
    )
    .limit(query.limit + 1)
    .offset(query.offset);
  const page = rows.slice(0, query.limit);
  return {
    jobs: await summarize(db, workspaceId, page),
    nextOffset: rows.length > query.limit ? query.offset + query.limit : null,
  };
}

/** The caller's jobs still to do or finish, soonest first (the technician's phone view). */
export async function myJobs(db: Executor, workspaceId: string, userId: string) {
  const rows = await db
    .select({ job: fieldJobs })
    .from(fieldJobs)
    .innerJoin(
      fieldJobTechnicians,
      and(eq(fieldJobTechnicians.jobId, fieldJobs.id), eq(fieldJobTechnicians.userId, userId)),
    )
    .where(
      and(
        eq(fieldJobs.workspaceId, workspaceId),
        inArray(fieldJobs.status, ["scheduled", "en_route", "on_site", "completed"]),
      ),
    )
    .orderBy(asc(fieldJobs.scheduledStart), asc(fieldJobs.id))
    .limit(200);
  return {
    jobs: await summarize(
      db,
      workspaceId,
      rows.map((r) => r.job),
    ),
  };
}

/**
 * The dispatch board: every member who can work on jobs, the jobs scheduled in the period (from
 * `from` for `days` days, in the workspace's time zone), double bookings, and the unscheduled
 * backlog.
 */
export async function dispatchBoard(
  db: Executor,
  workspaceId: string,
  active: readonly ModuleId[],
  query: FieldDispatchQuery,
) {
  const zone = await workspaceTimeZone(db, workspaceId);
  const start = startOfDayInZone(query.from, zone);
  const to = addDaysToIsoDate(query.from, query.days);
  const end = startOfDayInZone(to, zone);
  const access = await memberAccess(db, workspaceId, active);
  const technicianIds = [...access]
    .filter(([, levels]) => hasModuleLevel(levels.field_service, "write"))
    .map(([id]) => id);
  const people = technicianIds.length
    ? await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, technicianIds))
        .orderBy(asc(users.name))
    : [];
  const scheduled = await db
    .select()
    .from(fieldJobs)
    .where(
      and(
        eq(fieldJobs.workspaceId, workspaceId),
        ne(fieldJobs.status, "cancelled"),
        lt(fieldJobs.scheduledStart, end),
        gt(fieldJobs.scheduledEnd, start),
      ),
    )
    .orderBy(asc(fieldJobs.scheduledStart), asc(fieldJobs.id))
    .limit(1000);
  const backlog = await db
    .select()
    .from(fieldJobs)
    .where(and(eq(fieldJobs.workspaceId, workspaceId), eq(fieldJobs.status, "unscheduled")))
    .orderBy(sql`${fieldJobs.dueOn} asc nulls last`, asc(fieldJobs.createdAt))
    .limit(100);
  const jobs = await summarize(db, workspaceId, scheduled);
  return {
    from: query.from,
    to,
    timeZone: zone,
    technicians: people,
    jobs,
    doubleBookings: fieldDoubleBookings(jobs),
    unscheduled: await summarize(db, workspaceId, backlog),
  };
}

// ─── Writes ─────────────────────────────────────────────────────────────────

export async function createJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: FieldJobCreateInput,
  links: FieldLinks,
) {
  const created = await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "field_service.create_job",
    input,
    input,
    async (tx) => {
      const customer = await activeCustomer(tx, workspaceId, input.customerId);
      const site = await resolveSite(tx, workspaceId, customer, input);
      await activeType(tx, workspaceId, input.typeId);
      const assetIds = await assertAssets(tx, workspaceId, input.assetIds);
      await assertContract(tx, workspaceId, input.contractId);
      if (input.ticketTaskId) await assertTicket(tx, workspaceId, input.ticketTaskId);
      const id = newId();
      const [row] = await tx
        .insert(fieldJobs)
        .values({
          id,
          workspaceId,
          reference: referenceOf(id),
          customerId: customer.id,
          ...site,
          typeId: input.typeId,
          title: input.title,
          description: input.description,
          priority: input.priority,
          dueOn: input.dueOn,
          contractId: input.contractId,
          ticketTaskId: input.ticketTaskId,
          // A ticket's task carries the job's time too.
          taskId: input.ticketTaskId,
          createdBy: actorId,
          updatedBy: actorId,
        })
        .returning();
      await replaceAssets(tx, workspaceId, id, assetIds);
      await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
      return { id };
    },
  );
  return getJob(db, workspaceId, created.id, links);
}

export async function updateJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobUpdateInput,
  links: FieldLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    requireOpen(current);
    const {
      expectedRevision: _r,
      assetIds,
      siteId,
      siteName,
      siteAddress,
      contactName,
      contactPhone,
      contactEmail,
      ...fields
    } = input;
    if (fields.typeId && fields.typeId !== current.typeId) await activeType(tx, workspaceId, fields.typeId);
    if (fields.contractId && fields.contractId !== current.contractId)
      await assertContract(tx, workspaceId, fields.contractId);
    let site: Partial<Awaited<ReturnType<typeof resolveSite>>> = {};
    if (siteId !== undefined) {
      // A new site brings its own address and contact (anything typed alongside still wins).
      const customer = await activeCustomer(tx, workspaceId, current.customerId);
      site = await resolveSite(tx, workspaceId, customer, {
        siteId,
        siteName,
        siteAddress,
        contactName,
        contactPhone,
        contactEmail,
      });
    } else {
      const typed = { siteName, siteAddress, contactName, contactPhone, contactEmail };
      for (const [key, value] of Object.entries(typed))
        if (value !== undefined) Object.assign(site, { [key]: value });
      if (site.siteAddress === null || site.siteAddress === "") throw badRequest("Give the site's address");
      if (site.siteName === null) site.siteName = current.siteName;
    }
    const [row] = await tx
      .update(fieldJobs)
      .set({
        ...fields,
        ...site,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(fieldJobs.id, id))
      .returning();
    if (assetIds !== undefined)
      await replaceAssets(tx, workspaceId, id, await assertAssets(tx, workspaceId, assetIds));
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
  });
  return getJob(db, workspaceId, id, links);
}

/**
 * Sets the window and technicians (`scheduled`), or clears them (`unscheduled`). Only a job that
 * hasn't left yet can be rescheduled. Newly assigned technicians hear `field_job_assigned`; those
 * who stay hear `field_job_rescheduled` when the window moved; those taken off hear it too.
 */
export async function scheduleJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  id: string,
  input: FieldJobScheduleInput,
  links: FieldLinks,
) {
  let notified: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    requireOpen(current);
    const unschedule = input.scheduledStart === null;
    if (current.status !== "unscheduled" && current.status !== "scheduled")
      throw conflict("Only a job that hasn't started can be rescheduled", "job_status");
    const technicianIds = unschedule
      ? []
      : await assertTechnicians(tx, workspaceId, active, input.technicianIds);
    const start = unschedule ? null : new Date(input.scheduledStart!);
    const end = unschedule ? null : new Date(input.scheduledEnd!);
    const before = (await techniciansOf(tx, workspaceId, [id])).get(id) ?? [];
    const [row] = await tx
      .update(fieldJobs)
      .set({
        status: unschedule ? "unscheduled" : "scheduled",
        scheduledStart: start,
        scheduledEnd: end,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(fieldJobs.id, id))
      .returning();
    const added = technicianIds.filter((t) => !before.includes(t));
    const removed = before.filter((t) => !technicianIds.includes(t));
    if (removed.length)
      await tx
        .delete(fieldJobTechnicians)
        .where(and(eq(fieldJobTechnicians.jobId, id), inArray(fieldJobTechnicians.userId, removed)));
    if (added.length)
      await tx
        .insert(fieldJobTechnicians)
        .values(added.map((userId) => ({ workspaceId, jobId: id, userId, assignedBy: actorId })));
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);

    const zone = await workspaceTimeZone(tx, workspaceId);
    const title = `${row!.reference} ${row!.title}`;
    const snippet = windowText(start, end, zone);
    const moved =
      (current.scheduledStart?.getTime() ?? null) !== (start?.getTime() ?? null) ||
      (current.scheduledEnd?.getTime() ?? null) !== (end?.getTime() ?? null);
    const drafts: NotificationDraft[] = [
      ...added.map((userId) => ({
        userId,
        type: "field_job_assigned" as const,
        module: "field_service" as const,
        data: { title, subjectId: id, ...(snippet ? { snippet } : {}) },
      })),
      ...(moved
        ? technicianIds
            .filter((t) => before.includes(t))
            .map((userId) => ({
              userId,
              type: "field_job_rescheduled" as const,
              module: "field_service" as const,
              data: { title, subjectId: id, ...(snippet ? { snippet } : {}) },
            }))
        : []),
      ...removed.map((userId) => ({
        userId,
        type: "field_job_rescheduled" as const,
        module: "field_service" as const,
        data: { title, subjectId: id, stateName: "unassigned" },
      })),
    ].filter((d) => d.userId !== actorId);
    notified = await insertNotifications(tx, workspaceId, actorId, drafts);
  });
  void deliverNotifications(db, notified);
  return getJob(db, workspaceId, id, links);
}

const notFuture = (at: Date) => {
  // Allow for clock drift between a phone and the server.
  if (at.getTime() > Date.now() + 5 * 60_000) throw badRequest("That time is in the future");
  return at;
};

type Step = "en_route" | "on_site" | "completed" | "reopen";

/**
 * En route, arrival (`on_site`), departure (`completed`) and reopening a completed job. Arrival and
 * departure record who and when; departure can't be before arrival.
 */
export async function stepJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  step: Step,
  input: FieldJobStepInput,
  links: FieldLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    const at = notFuture(input.at ? new Date(input.at) : new Date());
    const to: FieldJobStatus = step === "reopen" ? "on_site" : step;
    requireMove(current, to);
    if (step === "reopen" && current.status !== "completed")
      throw conflict("Only a completed job can be reopened", "job_status");
    const fields: Partial<typeof fieldJobs.$inferInsert> = { status: to };
    if (step === "en_route") fields.enRouteAt = at;
    if (step === "on_site") Object.assign(fields, { arrivedAt: at, arrivedBy: actorId });
    if (step === "completed") {
      if (current.arrivedAt && at < current.arrivedAt) throw badRequest("Departure can't be before arrival");
      Object.assign(fields, { departedAt: at, departedBy: actorId });
    }
    if (step === "reopen") Object.assign(fields, { departedAt: null, departedBy: null });
    const [row] = await tx
      .update(fieldJobs)
      .set({ ...fields, revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
  });
  return getJob(db, workspaceId, id, links);
}

export async function cancelJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobCancelInput,
  links: FieldLinks,
) {
  let notified: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    requireOpen(current);
    if (!(fieldJobCancellableStatuses as readonly string[]).includes(current.status))
      throw conflict("A completed job can't be cancelled", "job_status");
    const [row] = await tx
      .update(fieldJobs)
      .set({
        status: "cancelled",
        cancelledAt: new Date(),
        cancelledBy: actorId,
        cancelReason: input.reason,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
    const technicians = (await techniciansOf(tx, workspaceId, [id])).get(id) ?? [];
    if (current.status !== "unscheduled")
      notified = await insertNotifications(
        tx,
        workspaceId,
        actorId,
        technicians
          .filter((userId) => userId !== actorId)
          .map((userId) => ({
            userId,
            type: "field_job_rescheduled" as const,
            module: "field_service" as const,
            data: { title: `${row!.reference} ${row!.title}`, subjectId: id, stateName: "cancelled" },
          })),
      );
  });
  void deliverNotifications(db, notified);
  return getJob(db, workspaceId, id, links);
}

export async function addPart(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobPartInput,
  links: FieldLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    requireOpen(current);
    let item: typeof items.$inferSelect | undefined;
    if (input.itemId) {
      [item] = await tx
        .select()
        .from(items)
        .where(and(eq(items.workspaceId, workspaceId), eq(items.id, input.itemId), isNull(items.deletedAt)));
      if (!item) throw badRequest("Choose an item of the catalogue");
    }
    await tx.insert(fieldJobParts).values({
      workspaceId,
      jobId: id,
      itemId: item?.id ?? null,
      itemCode: item?.code ?? null,
      description: input.description ?? item!.name,
      quantity: input.quantity,
      unit: input.unit || item?.unit || "",
      createdBy: actorId,
    });
    const [row] = await tx
      .update(fieldJobs)
      .set({ revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
  });
  return getJob(db, workspaceId, id, links);
}

/** Takes a part off the job before sign-off; the row stays, struck through. */
export async function removePart(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  partId: string,
  links: FieldLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireOpen(current);
    const [part] = await tx
      .update(fieldJobParts)
      .set({ removedAt: new Date(), removedBy: actorId })
      .where(
        and(
          eq(fieldJobParts.workspaceId, workspaceId),
          eq(fieldJobParts.jobId, id),
          eq(fieldJobParts.id, partId),
          isNull(fieldJobParts.removedAt),
        ),
      )
      .returning();
    if (!part) throw notFound("Part");
    const [row] = await tx
      .update(fieldJobs)
      .set({ revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
  });
  return getJob(db, workspaceId, id, links);
}

/**
 * The customer's sign-off of a completed job: their typed name and drawn signature. A person's act
 * (the route refuses tokens). After it the job is immutable. Field service managers and whoever
 * created the job hear `field_job_signed_off`.
 */
export async function signOffJob(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobSignOffInput,
  links: FieldLinks,
) {
  let notified: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    requireMove(current, "signed_off");
    const [row] = await tx
      .update(fieldJobs)
      .set({
        status: "signed_off",
        signedName: input.signedName,
        signature: input.signature,
        signedOffAt: new Date(),
        signedOffBy: actorId,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
    const access = await memberAccess(tx, workspaceId);
    const readers = new Set(audience(access, "field_service", "read"));
    const recipients = new Set(audience(access, "field_service", "manage"));
    if (current.createdBy && readers.has(current.createdBy)) recipients.add(current.createdBy);
    recipients.delete(actorId);
    notified = await insertNotifications(
      tx,
      workspaceId,
      actorId,
      [...recipients].map((userId) => ({
        userId,
        type: "field_job_signed_off" as const,
        module: "field_service" as const,
        data: { title: `${row!.reference} ${row!.title}`, subjectId: id, snippet: input.signedName },
      })),
    );
  });
  void deliverNotifications(db, notified);
  return getJob(db, workspaceId, id, links);
}

/**
 * Records the job type's checklist through the Checklists module (its own check, with results per
 * item) and links it to the job. Once per job; a correction is made in Checklists.
 */
export async function recordJobChecklist(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldJobChecklistInput,
  links: FieldLinks,
) {
  const job = await loadJob(db, workspaceId, id);
  requireRevision(job, input.expectedRevision);
  requireOpen(job);
  if (job.status !== "on_site" && job.status !== "completed")
    throw conflict("Record the checklist on site", "job_status");
  if (job.checklistCheckId)
    throw conflict("This job's checklist is recorded. Correct it in Checklists", "checklist_recorded");
  const type = await loadType(db, workspaceId, job.typeId);
  if (!type.checklistTemplateId) throw conflict("This job type has no checklist", "no_checklist");
  const check = await recordChecklistCheck(
    db,
    workspaceId,
    actorId,
    {
      templateId: type.checklistTemplateId,
      results: input.results,
      note: input.note ?? `${job.reference} ${job.title}`,
    } as Parameters<typeof recordChecklistCheck>[3],
    "general",
  );
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadJob(tx, workspaceId, id, true);
    requireOpen(current);
    if (current.checklistCheckId) throw conflict("This job's checklist is recorded", "checklist_recorded");
    const [row] = await tx
      .update(fieldJobs)
      .set({
        checklistCheckId: check.id,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(fieldJobs.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [jobChange(row!)]);
  });
  return getJob(db, workspaceId, id, links);
}

/**
 * Logs technician time (Time) on the job's task: the ticket's when the job came from one, else a
 * task created in `teamId` the first time. Not on a signed-off or cancelled job.
 */
export async function logJobTime(
  db: Database,
  workspaceId: string,
  actor: FieldActor,
  id: string,
  input: FieldJobTimeInput,
  links: FieldLinks,
) {
  const job = await loadJob(db, workspaceId, id);
  requireOpen(job);
  let taskId = job.taskId ?? job.ticketTaskId;
  if (!taskId) {
    if (!input.teamId)
      throw badRequest("Choose the team whose task carries this job's time", { field: "teamId" });
    const task = await createTask(db, workspaceId, actor.id, {
      teamId: input.teamId,
      title: `${job.reference} ${job.title}`,
    } as TaskCreateInput);
    taskId = task.id;
  }
  if (taskId !== job.taskId) {
    await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const current = await loadJob(tx, workspaceId, id, true);
      requireOpen(current);
      if (current.taskId && current.taskId !== taskId) {
        taskId = current.taskId;
        return;
      }
      const [row] = await tx
        .update(fieldJobs)
        .set({ taskId, revision: current.revision + 1, updatedBy: actor.id, updatedAt: new Date() })
        .where(eq(fieldJobs.id, id))
        .returning();
      await recordChanges(tx, workspaceId, actor.id, [jobChange(row!)]);
    });
  }
  await createTimeEntry(db, workspaceId, actor, taskId!, {
    minutes: input.minutes,
    note: input.note ?? "",
    ...(input.entryDate ? { entryDate: input.entryDate } : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  } as Parameters<typeof createTimeEntry>[4]);
  return getJob(db, workspaceId, id, links);
}

// ─── Recurring schedules ────────────────────────────────────────────────────

export async function listSchedules(
  db: Executor,
  workspaceId: string,
  query: FieldScheduleListQuery,
  links: FieldLinks,
) {
  const rows = await db
    .select({
      schedule: fieldJobSchedules,
      customer: { id: customers.id, code: customers.code, name: customers.name },
      type: { id: fieldJobTypes.id, name: fieldJobTypes.name },
    })
    .from(fieldJobSchedules)
    .innerJoin(customers, eq(customers.id, fieldJobSchedules.customerId))
    .innerJoin(fieldJobTypes, eq(fieldJobTypes.id, fieldJobSchedules.typeId))
    .where(
      and(
        eq(fieldJobSchedules.workspaceId, workspaceId),
        query.status === "all" ? undefined : eq(fieldJobSchedules.status, query.status),
        query.customerId ? eq(fieldJobSchedules.customerId, query.customerId) : undefined,
        query.contractId && links.contracts ? eq(fieldJobSchedules.contractId, query.contractId) : undefined,
      ),
    )
    .orderBy(asc(fieldJobSchedules.nextDueOn), asc(fieldJobSchedules.id))
    .limit(500);
  const contractIds = [
    ...new Set(rows.flatMap((r) => (r.schedule.contractId ? [r.schedule.contractId] : []))),
  ];
  const contractRows =
    links.contracts && contractIds.length
      ? await db
          .select({
            id: contracts.id,
            reference: contracts.reference,
            title: contracts.title,
            status: contracts.status,
          })
          .from(contracts)
          .where(and(eq(contracts.workspaceId, workspaceId), inArray(contracts.id, contractIds)))
      : [];
  const contractById = new Map(contractRows.map((c) => [c.id, c]));
  return {
    schedules: rows.map(({ schedule: { workspaceId: _ws, ...s }, customer, type }) => ({
      ...s,
      customer,
      type,
      contractId: links.contracts ? s.contractId : null,
      contract: s.contractId ? (contractById.get(s.contractId) ?? null) : null,
    })),
  };
}

async function loadSchedule(db: Executor, workspaceId: string, id: string, lock = false) {
  const query = db
    .select()
    .from(fieldJobSchedules)
    .where(and(eq(fieldJobSchedules.workspaceId, workspaceId), eq(fieldJobSchedules.id, id)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw notFound("Recurring job");
  return row;
}

export async function createSchedule(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: FieldScheduleCreateInput,
  links: FieldLinks,
) {
  await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "field_service.create_schedule",
    input,
    input,
    async (tx) => {
      const customer = await activeCustomer(tx, workspaceId, input.customerId);
      if (input.siteId) await resolveSite(tx, workspaceId, customer, { siteId: input.siteId });
      await activeType(tx, workspaceId, input.typeId);
      await assertContract(tx, workspaceId, input.contractId);
      const { commandId: _c, ...fields } = input;
      const [row] = await tx
        .insert(fieldJobSchedules)
        .values({ ...fields, workspaceId, nextDueOn: input.startsOn, createdBy: actorId, updatedBy: actorId })
        .returning();
      await recordChanges(tx, workspaceId, actorId, [scheduleChange(row!)]);
      return { id: row!.id };
    },
  );
  return listSchedules(db, workspaceId, { status: "all" }, links);
}

export async function updateSchedule(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: FieldScheduleUpdateInput,
  links: FieldLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await loadSchedule(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision, "recurring job");
    const { expectedRevision: _r, ...fields } = input;
    if (fields.siteId) {
      const customer = await activeCustomer(tx, workspaceId, current.customerId);
      await resolveSite(tx, workspaceId, customer, { siteId: fields.siteId });
    }
    if (fields.typeId && fields.typeId !== current.typeId) await activeType(tx, workspaceId, fields.typeId);
    if (fields.contractId && fields.contractId !== current.contractId)
      await assertContract(tx, workspaceId, fields.contractId);
    const endsOn = fields.endsOn === undefined ? current.endsOn : fields.endsOn;
    if (endsOn && endsOn < current.startsOn) throw badRequest("The end can't be before the start");
    const [row] = await tx
      .update(fieldJobSchedules)
      .set({ ...fields, revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(fieldJobSchedules.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [scheduleChange(row!)]);
  });
  return listSchedules(db, workspaceId, { status: "all" }, links);
}

/**
 * The term of a contract in force now: follows renewals forward from the linked term. Null when the
 * linked contract is gone.
 */
async function contractInForce(db: Executor, workspaceId: string, id: string) {
  let [row] = await db
    .select()
    .from(contracts)
    .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.id, id), isNull(contracts.deletedAt)));
  for (let i = 0; row && row.status === "renewed" && i < 50; i++) {
    const [next] = await db
      .select()
      .from(contracts)
      .where(
        and(
          eq(contracts.workspaceId, workspaceId),
          eq(contracts.previousId, row.id),
          isNull(contracts.deletedAt),
        ),
      );
    if (!next) break;
    row = next;
  }
  return row ?? null;
}

/**
 * Creates the schedule's due jobs (unscheduled, with the occurrence as their target date) and moves
 * `next_due_on` on. A linked contract must be active on each occurrence (renewals followed); the
 * schedule stops at its own end date or the contract's. Idempotent: an occurrence makes one job.
 */
async function generateFor(
  tx: Transaction,
  workspaceId: string,
  schedule: Schedule,
  today: string,
  actorId: string | null,
) {
  if (schedule.status !== "active") return [] as Job[];
  let endsOn = schedule.endsOn;
  let contractId = schedule.contractId;
  if (schedule.contractId) {
    const term = await contractInForce(tx, workspaceId, schedule.contractId);
    if (!term || term.status !== "active") return [];
    contractId = term.id;
    if (term.endDate && (!endsOn || term.endDate < endsOn)) endsOn = term.endDate;
  }
  const { occurrences, next } = dueFieldOccurrences({ ...schedule, endsOn }, today);
  if (!occurrences.length && !(schedule.endsOn && next > schedule.endsOn)) return [];
  const customer = await activeCustomer(tx, workspaceId, schedule.customerId).catch(() => null);
  const type = await loadType(tx, workspaceId, schedule.typeId);
  if (!customer || type.status !== "active") return [];
  const site = await resolveSite(tx, workspaceId, customer, { siteId: schedule.siteId }).catch(() => null);
  if (!site) return [];
  const created: Job[] = [];
  for (const occurrenceOn of occurrences) {
    const id = newId();
    const [row] = await tx
      .insert(fieldJobs)
      .values({
        id,
        workspaceId,
        reference: referenceOf(id),
        customerId: customer.id,
        ...site,
        typeId: schedule.typeId,
        title: schedule.title,
        description: schedule.description,
        priority: schedule.priority,
        dueOn: occurrenceOn,
        contractId,
        scheduleId: schedule.id,
        occurrenceOn,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .onConflictDoNothing()
      .returning();
    if (row) created.push(row);
  }
  const ended = schedule.endsOn !== null && next > schedule.endsOn;
  const [updated] = await tx
    .update(fieldJobSchedules)
    .set({
      nextDueOn: next,
      lastGeneratedAt: new Date(),
      ...(ended ? { status: "ended" as const } : {}),
      revision: schedule.revision + 1,
      updatedAt: new Date(),
    })
    .where(eq(fieldJobSchedules.id, schedule.id))
    .returning();
  await recordChanges(tx, workspaceId, actorId, [...created.map(jobChange), scheduleChange(updated!)]);
  return created;
}

/** Generates one schedule's due jobs now (a manager's "Generate due jobs"). */
export async function generateSchedule(db: Database, workspaceId: string, actorId: string, id: string) {
  const jobs = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const schedule = await loadSchedule(tx, workspaceId, id, true);
    if (schedule.status !== "active") throw conflict("This recurring job is not active", "schedule_inactive");
    const zone = await workspaceTimeZone(tx, workspaceId);
    return generateFor(tx, workspaceId, schedule, todayInZone(zone), actorId);
  });
  return { created: await summarize(db, workspaceId, jobs) };
}

/** Every workspace's due schedules (the sweep). */
export async function sweepFieldSchedules(db: Database, isActive: (workspaceId: string) => Promise<boolean>) {
  const due = await db
    .selectDistinct({ workspaceId: fieldJobSchedules.workspaceId })
    .from(fieldJobSchedules)
    .where(eq(fieldJobSchedules.status, "active"));
  for (const { workspaceId } of due) {
    if (!(await isActive(workspaceId))) continue;
    await db.transaction(async (tx) => {
      await lockWorkspaceLog(tx, workspaceId);
      const zone = await workspaceTimeZone(tx, workspaceId);
      const today = todayInZone(zone);
      const schedules = await tx
        .select()
        .from(fieldJobSchedules)
        .where(eq(fieldJobSchedules.workspaceId, workspaceId))
        .for("update");
      for (const schedule of schedules) {
        if (schedule.status !== "active") continue;
        if (
          schedule.nextDueOn > addDaysToIsoDate(today, schedule.leadDays) &&
          !(schedule.endsOn && schedule.nextDueOn > schedule.endsOn)
        )
          continue;
        await generateFor(tx, workspaceId, schedule, today, null);
      }
    });
  }
}

/** Generates due recurring jobs every 15 minutes (and shortly after start). */
export function startFieldServiceSweep(db: Database, available: readonly ModuleId[]) {
  let running: Promise<void> | undefined;
  const isActive = async (workspaceId: string) =>
    (await getActiveWorkspaceModules(db, workspaceId, available)).includes("field_service");
  function tick() {
    running ??= sweepFieldSchedules(db, isActive)
      .catch((error) => console.error("[field-service] sweep failed", error))
      .finally(() => {
        running = undefined;
      });
  }
  const first = setTimeout(tick, 20_000);
  const timer = setInterval(tick, 15 * 60_000);
  return async () => {
    clearTimeout(first);
    clearInterval(timer);
    await running;
  };
}
