import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  activeWorkspaceModules,
  hasModuleLevel,
  newId,
  serviceDeskClocks,
  serviceDeskPublicStatus,
  SERVICE_DESK_INBOUND_PER_HOUR,
  SERVICE_DESK_LINK_DAYS_AFTER_RESOLVED,
  type ModuleId,
  type Priority,
  type ServiceDeskQueueInput,
  type ServiceDeskTargets,
} from "@knotworking/core";
import {
  customers,
  lockWorkspaceLog,
  recordChanges,
  serviceDeskMessages,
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
import { and, asc, count, desc, eq, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Mailer } from "../mailer";
import { ApiError, badRequest, notFound } from "../errors";
import { cleanIntakeText } from "./intake";
import { deliverNotifications, insertNotifications, memberAccess } from "./notifications";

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

// ─── Queues ─────────────────────────────────────────────────────────────────

export async function listServiceDeskQueues(db: Executor, workspaceId: string) {
  return db
    .select({
      id: serviceDeskQueues.id,
      teamId: serviceDeskQueues.teamId,
      name: serviceDeskQueues.name,
      enabled: serviceDeskQueues.enabled,
      targets: serviceDeskQueues.targets,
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

async function requireCustomer(tx: Executor, workspaceId: string, customerId: string | null) {
  if (!customerId) return;
  const [customer] = await tx
    .select({ status: customers.status })
    .from(customers)
    .where(and(eq(customers.workspaceId, workspaceId), eq(customers.id, customerId)));
  if (customer?.status !== "active") throw badRequest("Choose an active customer");
}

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
  await insertTicket(tx, workspaceId, null, queue, task.id, requester, null);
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
    await requireCustomer(tx, workspaceId, input.customerId);
    await insertTicket(
      tx,
      workspaceId,
      actorId,
      queue,
      task.id,
      { email: input.requesterEmail, name: input.requesterName },
      input.customerId,
    );
  });
  return { taskId: input.taskId };
}

export async function updateTicket(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  patch: { requesterEmail?: string | null; requesterName?: string | null; customerId?: string | null },
  canManage: boolean,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const ticket = await liveTicket(tx, workspaceId, taskId);
    if (patch.customerId !== undefined) await requireCustomer(tx, workspaceId, patch.customerId);
    const emailChanges = patch.requesterEmail !== undefined && patch.requesterEmail !== ticket.requesterEmail;
    // Replies (and the status link with the whole conversation) go to this address.
    if (emailChanges && ticket.requesterEmail && !canManage)
      throw new ApiError(403, "module_forbidden", "Changing a ticket's requester needs Manage access");
    await tx
      .update(serviceDeskTickets)
      .set({
        ...(emailChanges
          ? {
              requesterEmail: patch.requesterEmail,
              accessNonce: newNonce(),
              requesterVersion: sql`${serviceDeskTickets.requesterVersion} + 1`,
            }
          : {}),
        ...(patch.requesterName !== undefined ? { requesterName: patch.requesterName || null } : {}),
        ...(patch.customerId !== undefined ? { customerId: patch.customerId } : {}),
      })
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
function ticketRows(db: Executor) {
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
    );
}
type TicketRow = Awaited<ReturnType<ReturnType<typeof ticketRows>["where"]>>[number];

async function liveTicket(tx: Executor, workspaceId: string, taskId: string) {
  const [ticket] = await ticketRows(tx).where(
    and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)),
  );
  if (!ticket) throw unavailable();
  return ticket;
}

const resolvedAt = (row: Pick<TicketRow, "stateType" | "completedAt" | "canceledAt" | "updatedAt">) =>
  resolvedTypes.includes(row.stateType) ? (row.completedAt ?? row.canceledAt ?? row.updatedAt) : null;

const linkLapsed = (row: TicketRow, now: Date) => {
  const doneAt = resolvedAt(row);
  return !!doneAt && now.getTime() - doneAt.getTime() > SERVICE_DESK_LINK_DAYS_AFTER_RESOLVED * DAY_MS;
};

// Due times in SQL, matching core `serviceDeskClocks`: created + the current priority's target.
const priorityKeySql = sql`(case ${tasks.priority} when 1 then 'urgent' when 2 then 'high' when 3 then 'medium' when 4 then 'low' else 'none' end)`;
const dueAtSql = (field: "firstResponseMinutes" | "resolutionMinutes") =>
  sql`(date_trunc('milliseconds', ${serviceDeskTickets.createdAt}) + ((${serviceDeskQueues.targets} -> ${priorityKeySql} ->> ${field})::int * interval '1 minute'))`;
/** An open ticket past a target (a first response that came late counts, like the clocks). */
const breachedSql = (now: Date) =>
  sql`(${dueAtSql("firstResponseMinutes")} < coalesce(date_trunc('milliseconds', ${serviceDeskTickets.firstRespondedAt}), ${now.toISOString()}::timestamptz) or ${dueAtSql("resolutionMinutes")} < ${now.toISOString()}::timestamptz)`;

function present(row: TicketRow, now: Date) {
  const clocks = serviceDeskClocks({
    targets: row.targets as ServiceDeskTargets,
    priority: row.priority as Priority,
    createdAt: row.createdAt,
    firstRespondedAt: row.firstRespondedAt,
    resolvedAt: resolvedAt(row),
    now,
  });
  const {
    accessNonce: _nonce,
    requesterVersion: _version,
    targets: _targets,
    completedAt: _c,
    canceledAt: _x,
    updatedAt: _u,
    ...rest
  } = row;
  return { ...rest, resolvedAt: resolvedAt(row), ...clocks };
}

const resolved = or(eq(workflowStates.type, "completed"), eq(workflowStates.type, "canceled"));
const unresolved = and(ne(workflowStates.type, "completed"), ne(workflowStates.type, "canceled"));

export async function listTickets(
  db: Executor,
  workspaceId: string,
  query: { queueId?: string; status: "open" | "breached" | "resolved"; before?: string },
  now = new Date(),
) {
  // Newest tickets first; the cursor is the last ticket's task id.
  const rows = await ticketRows(db)
    .where(
      and(
        eq(serviceDeskTickets.workspaceId, workspaceId),
        query.queueId ? eq(serviceDeskTickets.queueId, query.queueId) : undefined,
        query.status === "resolved" ? resolved : unresolved,
        query.status === "breached" ? breachedSql(now) : undefined,
        query.before
          ? sql`(${serviceDeskTickets.createdAt}, ${serviceDeskTickets.taskId}) < (select c.created_at, c.task_id from service_desk_tickets c where c.workspace_id = ${workspaceId} and c.task_id = ${query.before})`
          : undefined,
      ),
    )
    .orderBy(desc(serviceDeskTickets.createdAt), desc(serviceDeskTickets.taskId))
    .limit(51);
  const items = rows.slice(0, 50).map((row) => present(row, now));
  return { items, nextCursor: rows.length > 50 ? rows[49]!.taskId : null };
}

const messageFields = {
  id: serviceDeskMessages.id,
  direction: serviceDeskMessages.direction,
  authorId: serviceDeskMessages.authorId,
  body: serviceDeskMessages.body,
  createdAt: serviceDeskMessages.createdAt,
  emailState: serviceDeskMessages.emailState,
};

export async function getTicket(db: Executor, workspaceId: string, taskId: string, now = new Date()) {
  const ticket = await liveTicket(db, workspaceId, taskId);
  const messages = await db
    .select(messageFields)
    .from(serviceDeskMessages)
    .where(and(eq(serviceDeskMessages.workspaceId, workspaceId), eq(serviceDeskMessages.taskId, taskId)))
    .orderBy(desc(serviceDeskMessages.createdAt), desc(serviceDeskMessages.id))
    .limit(500);
  return { ticket: present(ticket, now), messages: messages.reverse() };
}

/** A staff reply: shown on the status page and, with a requester email, queued for email. */
export async function replyToTicket(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  text: string,
  expectedRequesterEmail?: string | null,
) {
  const body = cleanIntakeText(text);
  if (!body) throw badRequest("Write a reply");
  const message = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const ticket = await liveTicket(tx, workspaceId, taskId);
    if (expectedRequesterEmail !== undefined && expectedRequesterEmail !== ticket.requesterEmail)
      throw new ApiError(
        409,
        "requester_changed",
        "The ticket's requester changed. Check who the reply goes to.",
      );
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
    if (!ticket.firstRespondedAt) {
      await tx
        .update(serviceDeskTickets)
        .set({ firstRespondedAt: saved!.createdAt })
        .where(and(eq(serviceDeskTickets.workspaceId, workspaceId), eq(serviceDeskTickets.taskId, taskId)));
    }
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
    ]);
    return saved!;
  });
  if (message.emailState === "pending") void sendServiceDeskEmails(db, [message.id]);
  return { id: message.id, emailState: message.emailState };
}

// ─── Public status page ─────────────────────────────────────────────────────

async function publicTicket(
  db: Executor,
  key: Buffer,
  slug: string,
  taskId: string,
  token: string,
  available: readonly ModuleId[],
  now: Date,
) {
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
  if (!ticket || !tokenMatches(key, ticket, token) || linkLapsed(ticket, now)) throw unavailable();
  return { workspace, ticket, active };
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
    .where(and(eq(serviceDeskMessages.workspaceId, workspace.id), eq(serviceDeskMessages.taskId, taskId)))
    .orderBy(desc(serviceDeskMessages.createdAt), desc(serviceDeskMessages.id))
    .limit(500);
  messages.reverse();
  // Only what the requester may see: no assignee, comments, queue, internal state names or edit times.
  const lastActivity = [ticket.createdAt, resolvedAt(ticket), messages.at(-1)?.createdAt]
    .filter((d): d is Date => !!d)
    .reduce((a, b) => (b > a ? b : a));
  return {
    workspaceName: workspace.name,
    reference: ticket.reference,
    title: ticket.title,
    status: serviceDeskPublicStatus(ticket.stateType),
    openedAt: ticket.createdAt,
    updatedAt: lastActivity,
    messages,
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
) {
  const body = cleanIntakeText(text);
  if (!body) throw badRequest("Write a reply");
  // Check the credential before taking the workspace lock, so anonymous requests can't contend with
  // writers, then again under the lock, so a rotation can't race a reply on the old link.
  const target = (await publicTicket(db, key, slug, taskId, token, available, now)).workspace;
  const result = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, target.id);
    const found = await publicTicket(tx, key, slug, taskId, token, available, now);
    if (found.workspace.id !== target.id) throw unavailable();
    const workspaceId = found.workspace.id;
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
    await tx.insert(serviceDeskMessages).values({ workspaceId, taskId, direction: "inbound", body });
    await recordChanges(tx, workspaceId, null, [
      { entity: "service_desk_ticket", entityId: taskId, action: "upsert" },
    ]);
    const access = await memberAccess(tx, workspaceId, found.active);
    const handles = (id: string) =>
      hasModuleLevel(access.get(id)?.service_desk, "read") && hasModuleLevel(access.get(id)?.tasks, "read");
    const recipients =
      found.ticket.assigneeId && handles(found.ticket.assigneeId)
        ? [found.ticket.assigneeId]
        : [...access]
            .filter(([id, levels]) => hasModuleLevel(levels.service_desk, "manage") && handles(id))
            .map(([id]) => id);
    const notices = await insertNotifications(
      tx,
      workspaceId,
      null,
      recipients.map((userId) => ({
        userId,
        type: "service_desk_reply_received",
        module: "service_desk",
        data: { taskTitle: found.ticket.title, subjectId: taskId },
      })),
    );
    return { workspaceId, notices };
  });
  void deliverNotifications(db, result.notices);
  return { workspaceId: result.workspaceId };
}

// ─── Breaches (notification sweep) ──────────────────────────────────────────

/**
 * Open tickets in enabled queues that are past a target now, with who should hear about it: the
 * assignee, or the queue's managers when it has none. The caller dedupes per ticket, target and due
 * time, so a priority change or a reopened ticket that breaches again is news again.
 */
export async function serviceDeskBreaches(db: Executor, workspaceId: string, now: Date) {
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  // Every candidate, in pages: a cap would let long-overdue tickets crowd out older ones for good.
  const rows: TicketRow[] = [];
  let after: { createdAt: Date; taskId: string } | null = null;
  for (;;) {
    const page: TicketRow[] = await ticketRows(db)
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
  for (const row of rows) {
    const ticket = present(row, now);
    if (!row.firstRespondedAt && ticket.firstResponse.state === "breached" && ticket.firstResponse.dueAt)
      breaches.push({ ...pick(row), target: "first_response", dueAt: ticket.firstResponse.dueAt });
    if (ticket.resolution.state === "breached" && ticket.resolution.dueAt)
      breaches.push({ ...pick(row), target: "resolution", dueAt: ticket.resolution.dueAt });
  }
  return breaches;
}
const pick = (row: TicketRow) => ({ taskId: row.taskId, title: row.title, assigneeId: row.assigneeId });

// ─── Email outbox ───────────────────────────────────────────────────────────

type Delivery = { mailer: Mailer; appUrl: string; key: Buffer; activeModules: readonly ModuleId[] };
const delivery = new WeakMap<Database, Delivery>();

export function registerServiceDeskDelivery(
  db: Database,
  deps: { mailer: Mailer; appUrl: string; secret: string; activeModules: readonly ModuleId[] },
) {
  delivery.set(db, {
    mailer: deps.mailer,
    appUrl: deps.appUrl,
    key: deriveServiceDeskLinkKey(deps.secret),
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
    const link = statusLinkUrl(
      deps.appUrl,
      found.slug,
      m.taskId,
      ticketToken(deps.key, m.taskId, ticket.accessNonce),
    );
    const label = ticket.reference ? `[${ticket.reference}] ${ticket.title}` : ticket.title;
    await deps.mailer.send({
      to: m.emailTo!,
      subject: `Re: ${label}`,
      text: [
        "Hello,",
        "",
        m.body,
        "",
        "—",
        `${found.workspaceName}`,
        `See the request and reply: ${link}`,
      ].join("\n"),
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
