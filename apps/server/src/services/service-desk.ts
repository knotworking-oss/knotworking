import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  activeWorkspaceModules,
  hasModuleLevel,
  newId,
  priorityKeys,
  SERVICE_DESK_STATUS_PLACEHOLDER,
  type ServiceDeskRating,
  serviceDeskClocks,
  serviceDeskPublicTicketStatus,
  SERVICE_DESK_INBOUND_PER_HOUR,
  SERVICE_DESK_LINK_DAYS_AFTER_RESOLVED,
  SERVICE_DESK_REPLY_MARKER,
  stripQuotedReply,
  type IntakeEmailInput,
  type ModuleId,
  type Priority,
  type ServiceDeskPause,
  type ServiceDeskQueueInput,
  type ServiceDeskSchedule,
  type TaskActivitySource,
} from "@knotworking/core";
import {
  attachments,
  customers,
  serviceDeskCustomerTargets,
  serviceDeskSurveys,
  lockWorkspaceLog,
  recordChanges,
  serviceDeskMessages,
  serviceDeskPauses,
  serviceDeskQueues,
  serviceDeskTickets,
  tasks,
  teams,
  workflowStates,
  workspaces,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gte, inArray, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Mailer } from "../mailer";
import { ApiError, badRequest, notFound } from "../errors";
import { insertAttachment } from "./attachments";
import type { ParsedUpload } from "../upload";
import {
  matchServiceDeskCustomer,
  renderCannedReply,
  requireServiceDeskCustomer,
} from "./service-desk-settings";
import { cleanIntakeText } from "./intake";
import {
  deliverNotifications,
  insertNotifications,
  memberAccess,
  type NotificationRow,
} from "./notifications";
import { updateTask } from "./tasks";

type Queue = typeof serviceDeskQueues.$inferSelect;
type Ticket = typeof serviceDeskTickets.$inferSelect;
type Requester = { email: string | null; name: string | null };

const DAY_MS = 86_400_000;
const BREACH_PAGE = 1000;
const unavailable = () => notFound("Ticket");
const resolvedTypes = ["completed", "canceled"];

// ─── Status link credentials ────────────────────────────────────────────────

/** The key status-link tokens are signed with, derived from the installation secret. */
export const deriveServiceDeskLinkKey = (secret: string) =>
  createHmac("sha256", secret).update("knotworking-service-desk-link/v1").digest();

/** Never stored: recomputed for every email, revoked by rotating the ticket's nonce. */
export const ticketToken = (key: Buffer, taskId: string, nonce: string) =>
  createHmac("sha256", key).update(`${taskId}:${nonce}`).digest("base64url");

function tokenMatches(key: Buffer, ticket: Pick<Ticket, "taskId" | "accessNonce">, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const expected = Buffer.from(ticketToken(key, ticket.taskId, ticket.accessNonce));
  const given = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const newNonce = () => randomBytes(16).toString("base64url");

export const statusLinkUrl = (appUrl: string, slug: string, taskId: string, token: string) =>
  `${appUrl}/public/service-desk/${encodeURIComponent(slug)}/${taskId}#${token}`;

// ─── Email thread references ────────────────────────────────────────────────

/** The key thread references are signed with, derived from the installation secret. */
export const deriveServiceDeskThreadKey = (secret: string) =>
  createHmac("sha256", secret).update("knotworking-service-desk-thread/v1").digest();

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes: Buffer) {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}
function fromBase32(text: string, length: number) {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    value = ((value << 5) | BASE32.indexOf(char)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes.slice(0, length));
}

const threadMac = (key: Buffer, taskId: string) =>
  createHmac("sha256", key).update(`ticket:${taskId}`).digest().subarray(0, 10);

/**
 * A ticket's email thread reference: `sd`, the task ID and an HMAC of it, 44 lowercase base32
 * characters. It goes in reply emails' Message-ID and References headers and plus-addressed
 * Reply-To; only the server can make one, and it is never stored.
 */
export function ticketThreadReference(key: Buffer, taskId: string) {
  return `sd${base32(Buffer.from(taskId.replace(/-/g, ""), "hex"))}${base32(threadMac(key, taskId))}`;
}

/** The task a thread reference names, or null when it wasn't made with this key. */
export function threadReferenceTask(key: Buffer, reference: string) {
  const ref = reference.toLowerCase();
  if (!/^sd[a-z2-7]{42}$/.test(ref)) return null;
  const hex = fromBase32(ref.slice(2, 28), 16).toString("hex");
  const taskId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const expected = Buffer.from(ticketThreadReference(key, taskId));
  const given = Buffer.from(ref);
  return given.length === expected.length && timingSafeEqual(given, expected) ? taskId : null;
}

const threadHost = (appUrl: string) => {
  try {
    return new URL(appUrl).hostname || "knotworking.invalid";
  } catch {
    return "knotworking.invalid";
  }
};
/** The ticket's thread root: every reply email is "in reply to" it. */
const threadRootId = (reference: string, host: string) => `<${reference}@${host}>`;
const replyMessageId = (reference: string, messageId: string, host: string) =>
  `<${reference}.${messageId.replace(/-/g, "")}@${host}>`;
/** A plus address for the queue's reply address: `support+{reference}@example.com`. */
const plusAddress = (address: string, reference: string) => {
  const at = address.lastIndexOf("@");
  return `${address.slice(0, at)}+${reference}${address.slice(at)}`;
};

/**
 * Thread references in an inbound email, most specific first: In-Reply-To, References from the
 * newest, then plus-addressed recipients.
 */
function emailThreadReferences(input: Pick<IntakeEmailInput, "inReplyTo" | "references" | "to">) {
  const found: string[] = [];
  for (const id of [input.inReplyTo, ...(input.references ?? []).toReversed()]) {
    const match = id && /^<?(sd[a-z2-7]{42})(?:\.[0-9a-f]{32})?@[^<>@\s]+>?$/i.exec(id.trim());
    if (match) found.push(match[1]!.toLowerCase());
  }
  for (const address of input.to ?? []) {
    const match = /\+(sd[a-z2-7]{42})@/i.exec(address);
    if (match) found.push(match[1]!.toLowerCase());
  }
  return [...new Set(found)];
}

// ─── Queues ─────────────────────────────────────────────────────────────────

export async function listServiceDeskQueues(db: Executor, workspaceId: string) {
  return db
    .select({
      id: serviceDeskQueues.id,
      teamId: serviceDeskQueues.teamId,
      name: serviceDeskQueues.name,
      enabled: serviceDeskQueues.enabled,
      targets: serviceDeskQueues.targets,
      schedule: serviceDeskQueues.schedule,
      replyAddress: serviceDeskQueues.replyAddress,
      satisfactionSurvey: serviceDeskQueues.satisfactionSurvey,
      revision: serviceDeskQueues.revision,
    })
    .from(serviceDeskQueues)
    .where(and(eq(serviceDeskQueues.workspaceId, workspaceId), isNull(serviceDeskQueues.deletedAt)))
    .orderBy(asc(serviceDeskQueues.name), asc(serviceDeskQueues.id));
}

export async function saveServiceDeskQueue(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: ServiceDeskQueueInput,
  edit?: { id: string; revision: string },
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [team] = await tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.workspaceId, workspaceId), eq(teams.id, input.teamId), isNull(teams.deletedAt)));
    if (!team) throw badRequest("Choose an active team");
    const [taken] = await tx
      .select({ id: serviceDeskQueues.id })
      .from(serviceDeskQueues)
      .where(
        and(
          eq(serviceDeskQueues.workspaceId, workspaceId),
          eq(serviceDeskQueues.teamId, input.teamId),
          isNull(serviceDeskQueues.deletedAt),
          edit ? ne(serviceDeskQueues.id, edit.id) : undefined,
        ),
      );
    if (taken) throw new ApiError(409, "queue_exists", "This team already has a service desk queue");
    if (edit) {
      const [current] = await tx
        .select({ teamId: serviceDeskQueues.teamId })
        .from(serviceDeskQueues)
        .where(
          and(
            eq(serviceDeskQueues.workspaceId, workspaceId),
            eq(serviceDeskQueues.id, edit.id),
            isNull(serviceDeskQueues.deletedAt),
          ),
        );
      if (!current) throw notFound("Queue");
      // Tickets keep their queue; moving a queue to another team would strand them.
      if (current.teamId !== input.teamId) throw badRequest("A queue stays with its team");
    }
    const values = { ...input, revision: newId() };
    const [queue] = edit
      ? await tx
          .update(serviceDeskQueues)
          .set(values)
          .where(
            and(
              eq(serviceDeskQueues.workspaceId, workspaceId),
              eq(serviceDeskQueues.id, edit.id),
              eq(serviceDeskQueues.revision, edit.revision),
              isNull(serviceDeskQueues.deletedAt),
            ),
          )
          .returning()
      : await tx
          .insert(serviceDeskQueues)
          .values({ ...values, workspaceId })
          .returning();
    if (!queue) throw new ApiError(409, "queue_changed", "Reload the queue before making another change");
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_queue", entityId: queue.id, action: "upsert" },
    ]);
    return { id: queue.id, revision: queue.revision };
  });
}

async function enabledQueueForTeam(tx: Executor, workspaceId: string, teamId: string) {
  const [queue] = await tx
    .select()
    .from(serviceDeskQueues)
    .where(
      and(
        eq(serviceDeskQueues.workspaceId, workspaceId),
        eq(serviceDeskQueues.teamId, teamId),
        eq(serviceDeskQueues.enabled, true),
        isNull(serviceDeskQueues.deletedAt),
      ),
    );
  return queue ?? null;
}

// ─── Tickets ────────────────────────────────────────────────────────────────

async function insertTicket(
  tx: Transaction,
  workspaceId: string,
  actorId: string | null,
  queue: Queue,
  taskId: string,
  requester: Requester,
  customerId: string | null,
) {
  await tx.insert(serviceDeskTickets).values({
    taskId,
    workspaceId,
    queueId: queue.id,
    requesterEmail: requester.email,
    requesterName: requester.name || null,
    customerId,
    accessNonce: newNonce(),
    openedBy: actorId,
  });
  await recordChanges(tx, workspaceId, actorId, [
    { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
  ]);
}

/**
 * Called inside an intake submission's transaction: a request that lands in a team with an
 * enabled queue becomes a ticket. Returns whether it did.
 */
export async function openTicketForSubmission(
  tx: Transaction,
  workspaceId: string,
  active: readonly ModuleId[],
  task: { id: string; teamId: string },
  requester: Requester,
) {
  if (!active.includes("service_desk")) return false;
  const queue = await enabledQueueForTeam(tx, workspaceId, task.teamId);
  if (!queue) return false;
  const customerId = active.includes("customers")
    ? await matchServiceDeskCustomer(tx, workspaceId, requester.email)
    : null;
  await insertTicket(tx, workspaceId, null, queue, task.id, requester, customerId);
  return true;
}

export async function openTicket(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: {
    taskId: string;
    requesterEmail: string | null;
    requesterName: string | null;
    customerId: string | null;
  },
  customersActive = false,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [task] = await tx
      .select({ id: tasks.id, teamId: tasks.teamId })
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, input.taskId), isNull(tasks.deletedAt)));
    if (!task) throw notFound("Task");
    const [existing] = await tx
      .select({ taskId: serviceDeskTickets.taskId })
      .from(serviceDeskTickets)
      .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, task.id)));
    if (existing) throw new ApiError(409, "ticket_exists", "This task is already a ticket");
    const queue = await enabledQueueForTeam(tx, workspaceId, task.teamId);
    if (!queue) throw badRequest("The task's team has no enabled service desk queue");
    if (input.customerId) await requireServiceDeskCustomer(tx, workspaceId, input.customerId);
    const customerId =
      input.customerId ??
      (customersActive ? await matchServiceDeskCustomer(tx, workspaceId, input.requesterEmail) : null);
    await insertTicket(
      tx,
      workspaceId,
      actorId,
      queue,
      task.id,
      { email: input.requesterEmail, name: input.requesterName },
      customerId,
    );
  });
  return { taskId: input.taskId };
}

export async function updateTicket(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  patch: {
    requesterEmail?: string | null;
    requesterName?: string | null;
    customerId?: string | null;
    waitingOnRequester?: boolean;
  },
  canManage: boolean,
  customersActive = false,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const ticket = await liveTicket(tx, workspaceId, taskId);
    if (patch.customerId) await requireServiceDeskCustomer(tx, workspaceId, patch.customerId);
    const emailChanges = patch.requesterEmail !== undefined && patch.requesterEmail !== ticket.requesterEmail;
    // Replies (and the status link with the whole conversation) go to this address.
    if (emailChanges && ticket.requesterEmail && !canManage)
      throw new ApiError(403, "module_forbidden", "Changing a ticket's requester needs Manage access");
    if (patch.waitingOnRequester === true && resolvedAt(ticket))
      throw badRequest("A resolved ticket isn't waiting on anyone");
    if (patch.waitingOnRequester !== undefined)
      await setWaiting(tx, workspaceId, taskId, actorId, patch.waitingOnRequester);
    const matchedCustomer =
      customersActive &&
      patch.customerId === undefined &&
      !ticket.customerId &&
      emailChanges &&
      patch.requesterEmail
        ? await matchServiceDeskCustomer(tx, workspaceId, patch.requesterEmail)
        : null;
    const changes = {
      ...(emailChanges
        ? {
            requesterEmail: patch.requesterEmail,
            accessNonce: newNonce(),
            requesterVersion: sql`${serviceDeskTickets.requesterVersion} + 1`,
          }
        : {}),
      ...(patch.requesterName !== undefined ? { requesterName: patch.requesterName || null } : {}),
      ...(patch.customerId !== undefined
        ? { customerId: patch.customerId }
        : matchedCustomer
          ? { customerId: matchedCustomer }
          : {}),
    };
    if (Object.keys(changes).length)
      await tx
        .update(serviceDeskTickets)
        .set(changes)
        .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)));
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
    ]);
  });
}

/** The requester's current status link, for staff to copy. */
export async function ticketStatusLink(
  db: Executor,
  key: Buffer,
  appUrl: string,
  workspace: { id: string; slug: string },
  taskId: string,
) {
  const ticket = await liveTicket(db, workspace.id, taskId);
  if (linkLapsed(ticket, new Date()))
    throw new ApiError(409, "link_lapsed", "The status link lapsed after the ticket was resolved");
  return statusLinkUrl(appUrl, workspace.slug, taskId, ticketToken(key, taskId, ticket.accessNonce));
}

/** Rotates the nonce: every status link sent so far stops working. */
export async function rotateTicketLink(db: Database, workspaceId: string, actorId: string, taskId: string) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await liveTicket(tx, workspaceId, taskId);
    await tx
      .update(serviceDeskTickets)
      .set({ accessNonce: newNonce() })
      .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)));
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
    ]);
  });
}

/** A ticket with its live task, its state type and its queue's targets. */
function ticketRows(db: Executor, customersActive = false) {
  return db
    .select({
      taskId: serviceDeskTickets.taskId,
      queueId: serviceDeskTickets.queueId,
      requesterEmail: serviceDeskTickets.requesterEmail,
      requesterName: serviceDeskTickets.requesterName,
      customerId: serviceDeskTickets.customerId,
      accessNonce: serviceDeskTickets.accessNonce,
      requesterVersion: serviceDeskTickets.requesterVersion,
      firstRespondedAt: serviceDeskTickets.firstRespondedAt,
      createdAt: serviceDeskTickets.createdAt,
      title: tasks.title,
      reference: tasks.reference,
      priority: tasks.priority,
      assigneeId: tasks.assigneeId,
      teamId: tasks.teamId,
      stateType: workflowStates.type,
      stateName: workflowStates.name,
      completedAt: tasks.completedAt,
      canceledAt: tasks.canceledAt,
      updatedAt: tasks.updatedAt,
      targets: serviceDeskQueues.targets,
      customerTargets: serviceDeskCustomerTargets.targets,
      schedule: serviceDeskQueues.schedule,
      replyAddress: serviceDeskQueues.replyAddress,
      satisfactionSurvey: serviceDeskQueues.satisfactionSurvey,
      queueName: serviceDeskQueues.name,
    })
    .from(serviceDeskTickets)
    .innerJoin(
      tasks,
      and(
        eq(tasks.id, serviceDeskTickets.taskId),
        eq(tasks.workspaceId, serviceDeskTickets.workspaceId),
        isNull(tasks.deletedAt),
      ),
    )
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .innerJoin(
      serviceDeskQueues,
      and(
        eq(serviceDeskQueues.id, serviceDeskTickets.queueId),
        eq(serviceDeskQueues.workspaceId, serviceDeskTickets.workspaceId),
      ),
    )
    .leftJoin(
      customers,
      and(
        sql`${customersActive}`,
        eq(customers.id, serviceDeskTickets.customerId),
        eq(customers.workspaceId, serviceDeskTickets.workspaceId),
        eq(customers.status, "active"),
        isNull(customers.deletedAt),
      ),
    )
    .leftJoin(
      serviceDeskCustomerTargets,
      and(
        eq(serviceDeskCustomerTargets.customerId, customers.id),
        eq(serviceDeskCustomerTargets.workspaceId, serviceDeskTickets.workspaceId),
      ),
    );
}
type TicketRow = Awaited<ReturnType<ReturnType<typeof ticketRows>["where"]>>[number];

async function liveTicket(tx: Executor, workspaceId: string, taskId: string, customersActive = false) {
  const [ticket] = await ticketRows(tx, customersActive).where(
    and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)),
  );
  if (!ticket) throw unavailable();
  return ticket;
}

export async function applyCannedReply(
  db: Executor,
  workspaceId: string,
  actorId: string,
  taskId: string,
  cannedId: string,
) {
  return renderCannedReply(db, workspaceId, actorId, cannedId, await liveTicket(db, workspaceId, taskId));
}

const resolvedAt = (row: Pick<TicketRow, "stateType" | "completedAt" | "canceledAt" | "updatedAt">) =>
  resolvedTypes.includes(row.stateType) ? (row.completedAt ?? row.canceledAt ?? row.updatedAt) : null;

const linkLapsed = (row: TicketRow, now: Date) => {
  const doneAt = resolvedAt(row);
  return !!doneAt && now.getTime() - doneAt.getTime() > SERVICE_DESK_LINK_DAYS_AFTER_RESOLVED * DAY_MS;
};

// Calendar due times in SQL: created + the current priority's target. Business hours and pauses
// only delay a due time, so this is a lower bound of core `serviceDeskClocks`: queries use it to
// narrow candidates and check each with the clocks.
const priorityKeySql = sql`(case ${tasks.priority} when 1 then 'urgent' when 2 then 'high' when 3 then 'medium' when 4 then 'low' else 'none' end)`;
const dueAtSql = (field: "firstResponseMinutes" | "resolutionMinutes") =>
  sql`(date_trunc('milliseconds', ${serviceDeskTickets.createdAt}) +
    ((coalesce(${serviceDeskCustomerTargets.targets} -> ${priorityKeySql} -> ${field},
      ${serviceDeskQueues.targets} -> ${priorityKeySql} -> ${field}) #>> '{}')::int * interval '1 minute'))`;
/** An open ticket past a target (a first response that came late counts, like the clocks). */
const breachedSql = (now: Date) =>
  sql`(${dueAtSql("firstResponseMinutes")} < coalesce(date_trunc('milliseconds', ${serviceDeskTickets.firstRespondedAt}), ${now.toISOString()}::timestamptz) or ${dueAtSql("resolutionMinutes")} < ${now.toISOString()}::timestamptz)`;

/** Each ticket's recorded time waiting on the requester, oldest first. */
async function pausesFor(db: Executor, workspaceId: string, taskIds: string[]) {
  const byTask = new Map<string, ServiceDeskPause[]>();
  if (!taskIds.length) return byTask;
  const rows = await db
    .select({
      taskId: serviceDeskPauses.taskId,
      startedAt: serviceDeskPauses.startedAt,
      endedAt: serviceDeskPauses.endedAt,
    })
    .from(serviceDeskPauses)
    .where(and(eq(serviceDeskPauses.workspaceId, workspaceId), inArray(serviceDeskPauses.taskId, taskIds)))
    .orderBy(asc(serviceDeskPauses.startedAt));
  for (const { taskId, ...pause } of rows) byTask.set(taskId, [...(byTask.get(taskId) ?? []), pause]);
  return byTask;
}

const openPause = (pauses: readonly ServiceDeskPause[] | undefined) =>
  pauses?.find((p) => !p.endedAt) ?? null;

function present(row: TicketRow, now: Date, pauses: readonly ServiceDeskPause[] = []) {
  const priority = priorityKeys[row.priority as Priority];
  const targets = {
    ...row.targets,
    [priority]: { ...row.targets[priority], ...row.customerTargets?.[priority] },
  };
  const clocks = serviceDeskClocks({
    targets,
    priority: row.priority as Priority,
    createdAt: row.createdAt,
    firstRespondedAt: row.firstRespondedAt,
    resolvedAt: resolvedAt(row),
    now,
    schedule: row.schedule as ServiceDeskSchedule | null,
    pauses,
  });
  const {
    accessNonce: _nonce,
    requesterVersion: _version,
    targets: _targets,
    customerTargets: _customerTargets,
    satisfactionSurvey: _satisfactionSurvey,
    schedule,
    replyAddress: _reply,
    completedAt: _c,
    canceledAt: _x,
    updatedAt: _u,
    ...rest
  } = row;
  const waiting = openPause(pauses);
  return {
    ...rest,
    resolvedAt: resolvedAt(row),
    businessHours: !!schedule,
    waitingOnRequester: !!waiting,
    waitingSince: waiting?.startedAt ?? null,
    ...clocks,
  };
}

async function presentAll(db: Executor, workspaceId: string, rows: TicketRow[], now: Date) {
  const pauses = await pausesFor(
    db,
    workspaceId,
    rows.map((r) => r.taskId),
  );
  return rows.map((row) => present(row, now, pauses.get(row.taskId)));
}
const isBreached = (ticket: ReturnType<typeof present>) =>
  ticket.firstResponse.state === "breached" || ticket.resolution.state === "breached";

const resolved = or(eq(workflowStates.type, "completed"), eq(workflowStates.type, "canceled"));
const unresolved = and(ne(workflowStates.type, "completed"), ne(workflowStates.type, "canceled"));

export async function listTickets(
  db: Executor,
  workspaceId: string,
  query: { queueId?: string; status: "open" | "breached" | "resolved"; before?: string },
  now = new Date(),
  customersActive = false,
) {
  // Newest tickets first; the cursor is the last ticket's task id. The breached list narrows with
  // calendar due times in SQL, then checks business hours and pauses page by page.
  const items: ReturnType<typeof present>[] = [];
  let before = query.before;
  for (;;) {
    const rows = await ticketRows(db, customersActive)
      .where(
        and(
          eq(serviceDeskTickets.workspaceId, workspaceId),
          query.queueId ? eq(serviceDeskTickets.queueId, query.queueId) : undefined,
          query.status === "resolved" ? resolved : unresolved,
          query.status === "breached" ? breachedSql(now) : undefined,
          before
            ? sql`(${serviceDeskTickets.createdAt}, ${serviceDeskTickets.taskId}) < (select c.created_at, c.task_id from service_desk_tickets c where c.workspace_id = ${workspaceId} and c.task_id = ${before})`
            : undefined,
        ),
      )
      .orderBy(desc(serviceDeskTickets.createdAt), desc(serviceDeskTickets.taskId))
      .limit(query.status === "breached" ? 200 : 51);
    const page = await presentAll(db, workspaceId, rows, now);
    items.push(...(query.status === "breached" ? page.filter(isBreached) : page));
    if (query.status !== "breached" || items.length > 50 || rows.length < 200) break;
    before = rows.at(-1)!.taskId;
  }
  return { items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49]!.taskId : null };
}

const messageFields = {
  id: serviceDeskMessages.id,
  direction: serviceDeskMessages.direction,
  authorId: serviceDeskMessages.authorId,
  body: serviceDeskMessages.body,
  createdAt: serviceDeskMessages.createdAt,
  emailState: serviceDeskMessages.emailState,
  /** An inbound message that arrived as an email reply (not from the status page). */
  viaEmail: sql<boolean>`${serviceDeskMessages.emailDeliveryKey} is not null`,
};

type MessageFile = { id: string; filename: string; size: number };
type StagedFile = ParsedUpload["file"];

async function withMessageFiles<T extends { id: string }>(db: Executor, workspaceId: string, messages: T[]) {
  if (!messages.length) return [];
  const files = await db
    .select({
      id: attachments.id,
      messageId: attachments.entityId,
      filename: attachments.filename,
      size: attachments.size,
    })
    .from(attachments)
    .where(
      and(
        eq(attachments.workspaceId, workspaceId),
        eq(attachments.entityType, "service_desk_message"),
        isNull(attachments.deletedAt),
        inArray(
          attachments.entityId,
          messages.map((message) => message.id),
        ),
      ),
    )
    .orderBy(asc(attachments.createdAt), asc(attachments.id));
  const byMessage = new Map<string, MessageFile[]>();
  for (const { messageId, ...file } of files) {
    const group = byMessage.get(messageId!) ?? [];
    group.push(file);
    byMessage.set(messageId!, group);
  }
  return messages.map((message) => ({ ...message, attachments: byMessage.get(message.id) ?? [] }));
}

async function attachMessageFiles(
  tx: Transaction,
  workspaceId: string,
  actorId: string | null,
  messageId: string,
  files: readonly StagedFile[],
) {
  for (const file of files) {
    await insertAttachment(tx, workspaceId, actorId, file, {
      entityType: "service_desk_message",
      entityId: messageId,
    });
  }
}

export async function getTicket(
  db: Executor,
  workspaceId: string,
  taskId: string,
  now = new Date(),
  customersActive = false,
) {
  const ticket = await liveTicket(db, workspaceId, taskId, customersActive);
  const messages = await db
    .select(messageFields)
    .from(serviceDeskMessages)
    .where(
      and(
        eq(serviceDeskMessages.workspaceId, workspaceId),
        eq(serviceDeskMessages.taskId, taskId),
        isNull(serviceDeskMessages.surveyId),
      ),
    )
    .orderBy(desc(serviceDeskMessages.createdAt), desc(serviceDeskMessages.id))
    .limit(500);
  const pauses = (await pausesFor(db, workspaceId, [taskId])).get(taskId);
  const satisfaction = await db
    .select({
      id: serviceDeskSurveys.id,
      rating: serviceDeskSurveys.rating,
      comment: serviceDeskSurveys.comment,
      respondedAt: serviceDeskSurveys.respondedAt,
    })
    .from(serviceDeskSurveys)
    .where(
      and(
        eq(serviceDeskSurveys.workspaceId, workspaceId),
        eq(serviceDeskSurveys.taskId, taskId),
        sql`${serviceDeskSurveys.rating} is not null`,
      ),
    )
    .orderBy(desc(serviceDeskSurveys.respondedAt));
  return {
    ticket: present(ticket, now, pauses),
    messages: await withMessageFiles(db, workspaceId, messages.reverse()),
    satisfaction,
  };
}

/**
 * Opens (waiting) or closes a pause on the ticket's resolution clock. Idempotent: returns whether
 * anything changed. Call under the workspace lock.
 */
async function setWaiting(
  tx: Executor,
  workspaceId: string,
  taskId: string,
  actorId: string | null,
  waiting: boolean,
  at = new Date(),
) {
  const [open] = await tx
    .select({ id: serviceDeskPauses.id, startedAt: serviceDeskPauses.startedAt })
    .from(serviceDeskPauses)
    .where(
      and(
        eq(serviceDeskPauses.workspaceId, workspaceId),
        eq(serviceDeskPauses.taskId, taskId),
        isNull(serviceDeskPauses.endedAt),
      ),
    );
  if (waiting === !!open) return false;
  if (waiting) {
    await tx.insert(serviceDeskPauses).values({ workspaceId, taskId, startedAt: at, startedBy: actorId });
  } else {
    await tx
      .update(serviceDeskPauses)
      .set({ endedAt: at < open!.startedAt ? open!.startedAt : at, endedBy: actorId })
      .where(eq(serviceDeskPauses.id, open!.id));
  }
  return true;
}

/** A staff reply: shown on the status page and, with a requester email, queued for email. */
export async function replyToTicket(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  text: string,
  expectedRequesterEmail?: string | null,
  waitOnRequester?: boolean,
  files: readonly StagedFile[] = [],
) {
  const body = cleanIntakeText(text);
  if (!body && !files.length) throw badRequest("Write a reply or attach a file");
  const message = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const ticket = await liveTicket(tx, workspaceId, taskId);
    if (expectedRequesterEmail !== undefined && expectedRequesterEmail !== ticket.requesterEmail)
      throw new ApiError(
        409,
        "requester_changed",
        "The ticket's requester changed. Check who the reply goes to.",
      );
    if (waitOnRequester && resolvedAt(ticket)) throw badRequest("A resolved ticket isn't waiting on anyone");
    const [saved] = await tx
      .insert(serviceDeskMessages)
      .values({
        workspaceId,
        taskId,
        direction: "outbound",
        authorId: actorId,
        body,
        emailTo: ticket.requesterEmail,
        emailRequesterVersion: ticket.requesterEmail ? ticket.requesterVersion : null,
        emailState: ticket.requesterEmail ? "pending" : "none",
      })
      .returning();
    await attachMessageFiles(tx, workspaceId, actorId, saved!.id, files);
    if (!ticket.firstRespondedAt) {
      await tx
        .update(serviceDeskTickets)
        .set({ firstRespondedAt: saved!.createdAt })
        .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)));
    }
    if (waitOnRequester) await setWaiting(tx, workspaceId, taskId, actorId, true, saved!.createdAt);
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_message", entityId: saved!.id, action: "upsert" },
      { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
    ]);
    return saved!;
  });
  if (message.emailState === "pending") void sendServiceDeskEmails(db, [message.id]);
  return { id: message.id, emailState: message.emailState };
}

// ─── Public status page ─────────────────────────────────────────────────────

async function findPublicTicket(db: Executor, slug: string, taskId: string, available: readonly ModuleId[]) {
  const [workspace] = await db
    .select({ id: workspaces.id, name: workspaces.name, enabled: workspaces.enabledModules })
    .from(workspaces)
    .where(and(eq(workspaces.slug, slug), isNull(workspaces.deletedAt)));
  if (!workspace) throw unavailable();
  const active = activeWorkspaceModules(available, workspace.enabled);
  if (!active.includes("service_desk")) throw unavailable();
  const [ticket] = await ticketRows(db).where(
    and(eq(serviceDeskTickets.workspaceId, workspace.id), eq(serviceDeskTickets.taskId, taskId)),
  );
  if (!ticket) throw unavailable();
  return { workspace, ticket, active };
}

async function publicTicket(
  db: Executor,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  now: Date,
) {
  const found = await findPublicTicket(db, slug, taskId, available);
  if (!tokenMatches(key, found.ticket, token) || linkLapsed(found.ticket, now)) throw unavailable();
  return found;
}

export async function publicTicketWorkspace(
  db: Executor,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
) {
  return (await publicTicket(db, key, slug, taskId, token, available, new Date())).workspace.id;
}

export async function requesterAttachment(
  db: Database,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  attachmentId: string,
) {
  return db.transaction(
    async (tx) => {
      const { workspace } = await publicTicket(tx, key, slug, taskId, token, available, new Date());
      const [attachment] = await tx
        .select({ file: attachments })
        .from(attachments)
        .innerJoin(serviceDeskMessages, eq(serviceDeskMessages.id, attachments.entityId))
        .where(
          and(
            eq(attachments.workspaceId, workspace.id),
            eq(attachments.id, attachmentId),
            eq(attachments.entityType, "service_desk_message"),
            isNull(attachments.deletedAt),
            eq(serviceDeskMessages.workspaceId, workspace.id),
            eq(serviceDeskMessages.taskId, taskId),
            isNull(serviceDeskMessages.surveyId),
          ),
        );
      if (!attachment) throw notFound("Attachment");
      return attachment.file;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function readPublicTicket(
  db: Database,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  now = new Date(),
) {
  // One snapshot: a reply posted after the link is revoked must not reach an in-flight read.
  return db.transaction((tx) => readPublicTicketIn(tx, key, slug, taskId, token, available, now), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

async function readPublicTicketIn(
  db: Executor,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  now: Date,
) {
  const { workspace, ticket } = await publicTicket(db, key, slug, taskId, token, available, now);
  const messages = await db
    .select({
      id: serviceDeskMessages.id,
      direction: serviceDeskMessages.direction,
      body: serviceDeskMessages.body,
      createdAt: serviceDeskMessages.createdAt,
    })
    .from(serviceDeskMessages)
    .where(
      and(
        eq(serviceDeskMessages.workspaceId, workspace.id),
        eq(serviceDeskMessages.taskId, taskId),
        isNull(serviceDeskMessages.surveyId),
      ),
    )
    .orderBy(desc(serviceDeskMessages.createdAt), desc(serviceDeskMessages.id))
    .limit(500);
  messages.reverse();
  const waiting = openPause((await pausesFor(db, workspace.id, [taskId])).get(taskId));
  // Only what the requester may see: no assignee, comments, queue, internal state names or edit times.
  const survey = await currentSurvey(db, workspace.id, ticket, now);
  const lastActivity = [ticket.createdAt, resolvedAt(ticket), messages.at(-1)?.createdAt]
    .filter((d): d is Date => !!d)
    .reduce((a, b) => (b > a ? b : a));
  return {
    workspaceName: workspace.name,
    reference: ticket.reference,
    title: ticket.title,
    status: serviceDeskPublicTicketStatus(ticket.stateType, !!waiting),
    openedAt: ticket.createdAt,
    updatedAt: lastActivity,
    messages: await withMessageFiles(db, workspace.id, messages),
    surveyLink:
      survey && !survey.rating ? surveyUrl("", slug, taskId, surveyToken(key, ticket, survey.id)) : null,
  };
}

export async function replyAsRequester(
  db: Database,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  text: string,
  available: readonly ModuleId[],
  now = new Date(),
  files: readonly StagedFile[] = [],
) {
  const body = cleanIntakeText(text);
  if (!body && !files.length) throw badRequest("Write a reply or attach a file");
  // Check the credential before taking the workspace lock, so anonymous requests can't contend with
  // writers, then again under the lock, so a rotation can't race a reply on the old link.
  const target = (await publicTicket(db, key, slug, taskId, token, available, now)).workspace;
  const result = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, target.id);
    const found = await publicTicket(tx, key, slug, taskId, token, available, now);
    if (found.workspace.id !== target.id) throw unavailable();
    const workspaceId = found.workspace.id;
    const notices = await recordRequesterReply(
      tx,
      workspaceId,
      found.active,
      found.ticket,
      body,
      "form",
      now,
      files,
    );
    return { workspaceId, notices };
  });
  void deliverNotifications(db, result.notices);
  return { workspaceId: result.workspaceId };
}

/**
 * A requester's reply, from the status page or by email, under the workspace lock: an inbound
 * message (rate limited per ticket), the end of any wait on the requester, a completed ticket
 * reopened, and a notice for the assignee or the queue's managers.
 */
async function recordRequesterReply(
  tx: Transaction,
  workspaceId: string,
  active: readonly ModuleId[],
  ticket: TicketRow,
  body: string,
  source: TaskActivitySource,
  now: Date,
  files: readonly StagedFile[] | (() => Promise<readonly StagedFile[]>),
  email?: { key: string; payloadHash: string | null },
) {
  const taskId = ticket.taskId;
  const [recent] = await tx
    .select({ total: count() })
    .from(serviceDeskMessages)
    .where(
      and(
        eq(serviceDeskMessages.workspaceId, workspaceId),
        eq(serviceDeskMessages.taskId, taskId),
        eq(serviceDeskMessages.direction, "inbound"),
        gte(serviceDeskMessages.createdAt, new Date(now.getTime() - 3_600_000)),
      ),
    );
  if (recent!.total >= SERVICE_DESK_INBOUND_PER_HOUR)
    throw new ApiError(429, "reply_quota", "Too many replies on this ticket. Try again later.");
  const [message] = await tx
    .insert(serviceDeskMessages)
    .values({
      workspaceId,
      taskId,
      direction: "inbound",
      body,
      emailDeliveryKey: email?.key,
      emailPayloadHash: email?.payloadHash,
    })
    .returning({ id: serviceDeskMessages.id });
  await attachMessageFiles(
    tx,
    workspaceId,
    null,
    message!.id,
    typeof files === "function" ? await files() : files,
  );
  await setWaiting(tx, workspaceId, taskId, null, false, now);
  const notices: NotificationRow[] = [];
  // A completed ticket reopens like a staff state change would; a declined or closed one stays closed.
  if (ticket.stateType === "completed") {
    const [state] = await tx
      .select({ id: workflowStates.id })
      .from(workflowStates)
      .where(
        and(
          eq(workflowStates.teamId, ticket.teamId),
          isNull(workflowStates.deletedAt),
          inArray(workflowStates.type, ["unstarted", "started", "backlog"]),
        ),
      )
      .orderBy(
        sql`case ${workflowStates.type} when 'unstarted' then 0 when 'started' then 1 else 2 end`,
        asc(workflowStates.sortOrder),
      )
      .limit(1);
    if (state)
      await updateTask(
        tx,
        workspaceId,
        null,
        taskId,
        { stateId: state.id },
        (rows) => notices.push(...rows),
        source,
      );
  }
  await recordChanges(tx, workspaceId, null, [
    { entity: "service_desk_message", entityId: message!.id, action: "upsert" },
    { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
  ]);
  const access = await memberAccess(tx, workspaceId, active);
  const handles = (id: string) =>
    hasModuleLevel(access.get(id)?.service_desk, "read") && hasModuleLevel(access.get(id)?.tasks, "read");
  const recipients =
    ticket.assigneeId && handles(ticket.assigneeId)
      ? [ticket.assigneeId]
      : [...access]
          .filter(([id, levels]) => hasModuleLevel(levels.service_desk, "manage") && handles(id))
          .map(([id]) => id);
  notices.push(
    ...(await insertNotifications(
      tx,
      workspaceId,
      null,
      recipients.map((userId) => ({
        userId,
        type: "service_desk_reply_received",
        module: "service_desk",
        data: { taskTitle: ticket.title, subjectId: taskId },
      })),
    )),
  );
  return notices;
}

// ─── Email replies (intake relay) ───────────────────────────────────────────

const replyDeliveryKey = (formId: string, messageId: string) =>
  createHash("sha256")
    .update(JSON.stringify(["service-desk-reply", formId, messageId]))
    .digest("hex");

/**
 * Called inside an email relay delivery's transaction, before it becomes a new submission. When the
 * email answers a ticket (a verified thread reference in In-Reply-To, References or a plus-addressed
 * recipient), comes from the ticket's requester and the ticket's status link hasn't lapsed, it
 * joins the ticket as a requester reply instead. Returns null to fall back to a new submission.
 */
export async function threadEmailReply(
  tx: Transaction,
  workspaceId: string,
  active: readonly ModuleId[],
  formId: string,
  input: IntakeEmailInput,
  key: Buffer,
  now = new Date(),
  receiveFiles?: () => Promise<readonly StagedFile[]>,
): Promise<{ taskId: string; notices: NotificationRow[] } | null> {
  const deliveryKey = replyDeliveryKey(formId, input.messageId);
  const body =
    cleanIntakeText(stripQuotedReply(input.text)).slice(0, 10_000) ||
    cleanIntakeText(input.subject).slice(0, 10_000);
  const payloadHash = input.attachments?.length
    ? createHash("sha256")
        .update(
          JSON.stringify(
            input.attachments.map(({ filename, contentType, data }) => [filename, contentType, data]),
          ),
        )
        .digest("hex")
    : null;
  const [delivered] = await tx
    .select({
      taskId: serviceDeskMessages.taskId,
      body: serviceDeskMessages.body,
      payloadHash: serviceDeskMessages.emailPayloadHash,
    })
    .from(serviceDeskMessages)
    .where(
      and(
        eq(serviceDeskMessages.workspaceId, workspaceId),
        eq(serviceDeskMessages.emailDeliveryKey, deliveryKey),
      ),
    );
  if (delivered) {
    if (delivered.body !== body || delivered.payloadHash !== payloadHash)
      throw new ApiError(409, "delivery_conflict", "The delivery key was already used");
    return { taskId: delivered.taskId, notices: [] };
  }
  if (!active.includes("service_desk") || !input.from || (!body && !input.attachments?.length)) return null;
  for (const reference of emailThreadReferences(input)) {
    const taskId = threadReferenceTask(key, reference);
    if (!taskId) continue;
    const [ticket] = await ticketRows(tx).where(
      and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)),
    );
    if (!ticket) continue;
    // Only the requester threads; anyone else (or a lapsed ticket) starts a new request.
    if (ticket.requesterEmail !== input.from.address || linkLapsed(ticket, now)) return null;
    const notices = await recordRequesterReply(
      tx,
      workspaceId,
      active,
      ticket,
      body,
      "email",
      now,
      receiveFiles ?? [],
      { key: deliveryKey, payloadHash },
    );
    return { taskId, notices };
  }
  return null;
}

// ─── Satisfaction ──────────────────────────────────────────────────────────

const surveyToken = (key: Buffer, ticket: Pick<Ticket, "taskId" | "accessNonce">, surveyId: string) =>
  createHmac("sha256", key)
    .update(`survey:${ticket.taskId}:${ticket.accessNonce}:${surveyId}`)
    .digest("base64url");

const surveyUrl = (appUrl: string, slug: string, taskId: string, token: string) =>
  `${appUrl}/public/service-desk/${encodeURIComponent(slug)}/${taskId}/survey#${token}`;

/** Snapshot the invitation and queue its email in the same transaction as completion. */
export async function queueSatisfactionSurvey(
  tx: Transaction,
  workspaceId: string,
  taskId: string,
  completedAt: Date,
) {
  const [ticket] = await tx
    .select({
      requesterVersion: serviceDeskTickets.requesterVersion,
      requesterEmail: serviceDeskTickets.requesterEmail,
      modules: workspaces.enabledModules,
    })
    .from(serviceDeskTickets)
    .innerJoin(
      serviceDeskQueues,
      and(
        eq(serviceDeskQueues.id, serviceDeskTickets.queueId),
        eq(serviceDeskQueues.workspaceId, workspaceId),
        isNull(serviceDeskQueues.deletedAt),
        eq(serviceDeskQueues.satisfactionSurvey, true),
      ),
    )
    .innerJoin(
      workspaces,
      and(eq(workspaces.id, serviceDeskTickets.workspaceId), isNull(workspaces.deletedAt)),
    )
    .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)));
  if (!ticket || (ticket.modules && !ticket.modules.includes("service_desk"))) return;
  const [survey] = await tx
    .insert(serviceDeskSurveys)
    .values({
      workspaceId,
      taskId,
      completedAt,
      requesterVersion: ticket.requesterVersion,
    })
    .onConflictDoNothing()
    .returning({ id: serviceDeskSurveys.id });
  if (survey && ticket.requesterEmail) {
    await tx.insert(serviceDeskMessages).values({
      workspaceId,
      taskId,
      surveyId: survey.id,
      direction: "outbound",
      body: "",
      emailTo: ticket.requesterEmail,
      emailRequesterVersion: ticket.requesterVersion,
      emailState: "pending",
    });
  }
}

async function currentSurvey(db: Executor, workspaceId: string, ticket: TicketRow, now = new Date()) {
  if (
    !ticket.satisfactionSurvey ||
    ticket.stateType !== "completed" ||
    !ticket.completedAt ||
    linkLapsed(ticket, now)
  )
    return null;
  const [survey] = await db
    .select()
    .from(serviceDeskSurveys)
    .where(
      and(
        eq(serviceDeskSurveys.workspaceId, workspaceId),
        eq(serviceDeskSurveys.taskId, ticket.taskId),
        eq(serviceDeskSurveys.completedAt, ticket.completedAt),
        eq(serviceDeskSurveys.requesterVersion, ticket.requesterVersion),
      ),
    );
  return survey ?? null;
}

async function authenticatedSurvey(
  db: Executor,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw unavailable();
  const { workspace, ticket } = await findPublicTicket(db, slug, taskId, available);
  const survey = await currentSurvey(db, workspace.id, ticket);
  if (!survey || !timingSafeEqual(Buffer.from(token), Buffer.from(surveyToken(key, ticket, survey.id))))
    throw unavailable();
  return { workspace, ticket, survey };
}

export async function readSatisfactionSurvey(
  db: Database,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
) {
  return db.transaction(
    async (tx) => {
      const { workspace, ticket, survey } = await authenticatedSurvey(
        tx,
        key,
        slug,
        taskId,
        token,
        available,
      );
      return {
        workspaceName: workspace.name,
        reference: ticket.reference,
        title: ticket.title,
        answered: !!survey.rating,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function recordSatisfaction(
  db: Database,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  input: { rating: ServiceDeskRating; comment?: string },
) {
  const { workspace } = await authenticatedSurvey(db, key, slug, taskId, token, available);
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspace.id);
    const current = await authenticatedSurvey(tx, key, slug, taskId, token, available);
    if (current.workspace.id !== workspace.id) throw unavailable();
    const { survey } = current;
    if (!survey.rating) {
      await tx
        .update(serviceDeskSurveys)
        .set({
          rating: input.rating,
          comment: cleanIntakeText(input.comment ?? "") || null,
          respondedAt: new Date(),
        })
        .where(eq(serviceDeskSurveys.id, survey.id));
      await recordChanges(tx, workspace.id, null, [
        { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
      ]);
    }
    return workspace.id;
  });
}

export async function satisfactionReport(db: Executor, workspaceId: string) {
  return db
    .select({
      queueId: serviceDeskQueues.id,
      name: serviceDeskQueues.name,
      invitations: count(serviceDeskSurveys.id),
      good: sql<number>`count(*) filter (where ${serviceDeskSurveys.rating} = 'good')`.mapWith(Number),
      okay: sql<number>`count(*) filter (where ${serviceDeskSurveys.rating} = 'okay')`.mapWith(Number),
      bad: sql<number>`count(*) filter (where ${serviceDeskSurveys.rating} = 'bad')`.mapWith(Number),
    })
    .from(serviceDeskQueues)
    .leftJoin(
      serviceDeskTickets,
      and(
        eq(serviceDeskTickets.queueId, serviceDeskQueues.id),
        eq(serviceDeskTickets.workspaceId, workspaceId),
      ),
    )
    .leftJoin(tasks, and(eq(tasks.id, serviceDeskTickets.taskId), isNull(tasks.deletedAt)))
    .leftJoin(
      serviceDeskSurveys,
      and(eq(serviceDeskSurveys.taskId, tasks.id), eq(serviceDeskSurveys.workspaceId, workspaceId)),
    )
    .where(and(eq(serviceDeskQueues.workspaceId, workspaceId), isNull(serviceDeskQueues.deletedAt)))
    .groupBy(serviceDeskQueues.id)
    .orderBy(asc(serviceDeskQueues.name), asc(serviceDeskQueues.id));
}

// ─── Breaches (notification sweep) ──────────────────────────────────────────

/**
 * Open tickets in enabled queues that are past a target now, with who should hear about it: the
 * assignee, or the queue's managers when it has none. The caller dedupes per ticket, target and due
 * time, so a priority change or a reopened ticket that breaches again is news again.
 */
export async function serviceDeskBreaches(
  db: Executor,
  workspaceId: string,
  now: Date,
  customersActive = false,
) {
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  // Every candidate, in pages: a cap would let long-overdue tickets crowd out older ones for good.
  const rows: TicketRow[] = [];
  let after: { createdAt: Date; taskId: string } | null = null;
  for (;;) {
    const page: TicketRow[] = await ticketRows(db, customersActive)
      .where(
        and(
          eq(serviceDeskTickets.workspaceId, workspaceId),
          eq(serviceDeskQueues.enabled, true),
          isNull(serviceDeskQueues.deletedAt),
          unresolved,
          sql`((${serviceDeskTickets.firstRespondedAt} is null and ${dueAtSql("firstResponseMinutes")} < ${nowSql}) or ${dueAtSql("resolutionMinutes")} < ${nowSql})`,
          after
            ? sql`(${serviceDeskTickets.createdAt}, ${serviceDeskTickets.taskId}) > (${after.createdAt.toISOString()}::timestamptz, ${after.taskId}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(serviceDeskTickets.createdAt), asc(serviceDeskTickets.taskId))
      .limit(BREACH_PAGE);
    rows.push(...page);
    if (page.length < BREACH_PAGE) break;
    after = page.at(-1)!;
  }
  const breaches: {
    taskId: string;
    title: string;
    assigneeId: string | null;
    target: "first_response" | "resolution";
    dueAt: string;
  }[] = [];
  const pauses = await pausesFor(
    db,
    workspaceId,
    rows.map((r) => r.taskId),
  );
  for (const row of rows) {
    const ticket = present(row, now, pauses.get(row.taskId));
    if (!row.firstRespondedAt && ticket.firstResponse.state === "breached" && ticket.firstResponse.dueAt)
      breaches.push({ ...pick(row), target: "first_response", dueAt: ticket.firstResponse.dueAt });
    if (ticket.resolution.state === "breached" && ticket.resolution.dueAt)
      breaches.push({ ...pick(row), target: "resolution", dueAt: ticket.resolution.dueAt });
  }
  return breaches;
}
const pick = (row: TicketRow) => ({ taskId: row.taskId, title: row.title, assigneeId: row.assigneeId });

// ─── Email outbox ───────────────────────────────────────────────────────────

type Delivery = {
  mailer: Mailer;
  appUrl: string;
  key: Buffer;
  threadKey: Buffer;
  activeModules: readonly ModuleId[];
};
const delivery = new WeakMap<Database, Delivery>();

export function registerServiceDeskDelivery(
  db: Database,
  deps: { mailer: Mailer; appUrl: string; secret: string; activeModules: readonly ModuleId[] },
) {
  delivery.set(db, {
    mailer: deps.mailer,
    appUrl: deps.appUrl,
    key: deriveServiceDeskLinkKey(deps.secret),
    threadKey: deriveServiceDeskThreadKey(deps.secret),
    activeModules: deps.activeModules,
  });
}

/**
 * Sends pending requester copies. At-least-once: an expiring fenced lease coordinates API
 * instances, and a crash after sending but before recording success can send a duplicate.
 * Without SMTP, messages are marked skipped (they still show on the status page).
 */
export async function sendServiceDeskEmails(db: Database, ids?: string[]) {
  const deps = delivery.get(db);
  if (!deps) return;
  try {
    const now = new Date();
    const candidates = ids
      ? ids
      : (
          await db
            .select({ id: serviceDeskMessages.id })
            .from(serviceDeskMessages)
            .where(
              and(
                eq(serviceDeskMessages.emailState, "pending"),
                lte(serviceDeskMessages.emailNextAttemptAt, now),
                or(isNull(serviceDeskMessages.emailLeaseUntil), lt(serviceDeskMessages.emailLeaseUntil, now)),
              ),
            )
            .orderBy(asc(serviceDeskMessages.emailNextAttemptAt))
            .limit(100)
        ).map((r) => r.id);
    for (const id of candidates) await sendOne(db, deps, id);
  } catch (err) {
    console.error("[service-desk] email delivery failed", err);
  }
}

async function sendOne(db: Database, deps: Delivery, id: string) {
  const now = new Date();
  const leaseToken = newId();
  const [m] = await db
    .update(serviceDeskMessages)
    .set({
      emailLeaseToken: leaseToken,
      emailLeaseUntil: new Date(now.getTime() + 120_000),
      emailAttempts: sql`${serviceDeskMessages.emailAttempts} + 1`,
    })
    .where(
      and(
        eq(serviceDeskMessages.id, id),
        eq(serviceDeskMessages.emailState, "pending"),
        lte(serviceDeskMessages.emailNextAttemptAt, now),
        or(isNull(serviceDeskMessages.emailLeaseUntil), lt(serviceDeskMessages.emailLeaseUntil, now)),
      ),
    )
    .returning();
  if (!m) return;
  const owned = and(eq(serviceDeskMessages.id, m.id), eq(serviceDeskMessages.emailLeaseToken, leaseToken));
  const finish = (values: Partial<typeof serviceDeskMessages.$inferInsert>) =>
    db
      .update(serviceDeskMessages)
      .set({ ...values, emailLeaseUntil: null, emailLeaseToken: null })
      .where(owned);
  try {
    const [found] = await db
      .select({ slug: workspaces.slug, workspaceName: workspaces.name, enabled: workspaces.enabledModules })
      .from(workspaces)
      .where(and(eq(workspaces.id, m.workspaceId), isNull(workspaces.deletedAt)));
    const [ticket] = found
      ? await ticketRows(db).where(
          and(eq(serviceDeskTickets.workspaceId, m.workspaceId), eq(serviceDeskTickets.taskId, m.taskId)),
        )
      : [];
    // The ticket, its task or the module went away, or the requester changed (even back again): don't send.
    if (
      !found ||
      !ticket ||
      !activeWorkspaceModules(deps.activeModules, found.enabled).includes("service_desk") ||
      ticket.requesterEmail !== m.emailTo ||
      ticket.requesterVersion !== m.emailRequesterVersion
    ) {
      await finish({ emailState: "skipped" });
      return;
    }
    if (!deps.mailer.configured) {
      await finish({ emailState: "skipped" });
      return;
    }
    if (m.surveyId) {
      const survey = await currentSurvey(db, m.workspaceId, ticket, now);
      if (!survey || survey.id !== m.surveyId || survey.rating) {
        await finish({ emailState: "skipped" });
        return;
      }
      const link = surveyUrl(deps.appUrl, found.slug, m.taskId, surveyToken(deps.key, ticket, survey.id));
      await deps.mailer.send({
        to: m.emailTo!,
        subject: ticket.reference ? `How did we do? [${ticket.reference}]` : "How did we do?",
        text: `How was the support you received for “${ticket.title}”? Share an optional rating: ${link}`,
        messageId: replyMessageId(
          ticketThreadReference(deps.threadKey, m.taskId),
          m.id,
          threadHost(deps.appUrl),
        ),
      });
      await finish({ emailState: "sent", emailSentAt: new Date(), emailLastError: null });
      return;
    }
    const [withFiles] = await withMessageFiles(db, m.workspaceId, [m]);
    const fileNames = withFiles!.attachments.map((file) => file.filename);
    const link = statusLinkUrl(
      deps.appUrl,
      found.slug,
      m.taskId,
      ticketToken(deps.key, m.taskId, ticket.accessNonce),
    );
    const label = ticket.reference ? `[${ticket.reference}] ${ticket.title}` : ticket.title;
    // Threading: clients group the replies under the ticket's root, and answers carry the reference back.
    const reference = ticketThreadReference(deps.threadKey, m.taskId);
    const host = threadHost(deps.appUrl);
    await deps.mailer.send({
      to: m.emailTo!,
      subject: `Re: ${label}`,
      text: [
        "Hello,",
        "",
        m.body.replaceAll(SERVICE_DESK_STATUS_PLACEHOLDER, () => link),
        "",
        SERVICE_DESK_REPLY_MARKER,
        `${found.workspaceName}`,
        `See the request and reply: ${link}`,
        ...(fileNames.length ? [`Download from the status page: ${fileNames.join(", ")}`] : []),
      ].join("\n"),
      messageId: replyMessageId(reference, m.id, host),
      inReplyTo: threadRootId(reference, host),
      references: [threadRootId(reference, host)],
      ...(ticket.replyAddress ? { replyTo: plusAddress(ticket.replyAddress, reference) } : {}),
    });
    await finish({ emailState: "sent", emailSentAt: new Date(), emailLastError: null });
  } catch (err) {
    const failed = m.emailAttempts >= 10;
    await finish({
      emailState: failed ? "failed" : "pending",
      emailNextAttemptAt: new Date(
        Date.now() + Math.min(3_600_000, 1000 * 2 ** Math.min(m.emailAttempts, 12)),
      ),
      emailLastError: "Email delivery failed",
    });
    console.error("[service-desk] email delivery failed", err);
  }
}

export function startServiceDeskEmailWorker(db: Database, intervalMs = 15_000) {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= sendServiceDeskEmails(db).finally(() => {
      running = undefined;
    });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
