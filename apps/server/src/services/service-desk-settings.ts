import {
  newId,
  SERVICE_DESK_STATUS_PLACEHOLDER,
  type ServiceDeskCannedReplyInput,
  type ServiceDeskTargetOverrides,
} from "@knotworking/core";
import {
  customerDeliverySites,
  customers,
  lockWorkspaceLog,
  recordChanges,
  serviceDeskCannedReplies,
  serviceDeskCustomerTargets,
  serviceDeskQueues,
  users,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, eq, isNull, or, sql } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";

const cannedFields = {
  id: serviceDeskCannedReplies.id,
  queueId: serviceDeskCannedReplies.queueId,
  title: serviceDeskCannedReplies.title,
  body: serviceDeskCannedReplies.body,
  revision: serviceDeskCannedReplies.revision,
};

const liveCanned = (workspaceId: string) =>
  and(eq(serviceDeskCannedReplies.workspaceId, workspaceId), isNull(serviceDeskCannedReplies.deletedAt));
const inQueue = (queueId: string) =>
  or(isNull(serviceDeskCannedReplies.queueId), eq(serviceDeskCannedReplies.queueId, queueId));

export async function listCannedReplies(db: Executor, workspaceId: string, queueId?: string) {
  return db
    .select(cannedFields)
    .from(serviceDeskCannedReplies)
    .where(and(liveCanned(workspaceId), queueId ? inQueue(queueId) : undefined))
    .orderBy(asc(serviceDeskCannedReplies.title), asc(serviceDeskCannedReplies.id));
}

export async function saveCannedReply(
  db: Database,
  workspaceId: string,
  actorId: string,
  change:
    | { kind: "create"; input: ServiceDeskCannedReplyInput }
    | { kind: "edit"; id: string; revision: string; input: ServiceDeskCannedReplyInput }
    | { kind: "delete"; id: string; revision: string },
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    if (change.kind !== "delete" && change.input.queueId) {
      const [queue] = await tx
        .select({ id: serviceDeskQueues.id })
        .from(serviceDeskQueues)
        .where(
          and(
            eq(serviceDeskQueues.id, change.input.queueId),
            eq(serviceDeskQueues.workspaceId, workspaceId),
            isNull(serviceDeskQueues.deletedAt),
          ),
        );
      if (!queue) throw badRequest("Choose a queue in this workspace");
    }
    const revision = newId();
    const [row] =
      change.kind === "create"
        ? await tx
            .insert(serviceDeskCannedReplies)
            .values({ ...change.input, workspaceId, revision })
            .returning(cannedFields)
        : await tx
            .update(serviceDeskCannedReplies)
            .set(change.kind === "delete" ? { deletedAt: new Date() } : { ...change.input, revision })
            .where(
              and(
                liveCanned(workspaceId),
                eq(serviceDeskCannedReplies.id, change.id),
                eq(serviceDeskCannedReplies.revision, change.revision),
              ),
            )
            .returning(cannedFields);
    if (!row)
      throw new ApiError(409, "canned_reply_changed", "Reload the saved reply before making another change");
    await recordChanges(tx, workspaceId, actorId, [
      {
        entity: "service_desk_canned_reply",
        entityId: row.id,
        action: change.kind === "delete" ? "delete" : "upsert",
      },
    ]);
    return row;
  });
}

export async function renderCannedReply(
  db: Executor,
  workspaceId: string,
  actorId: string,
  id: string,
  ticket: { queueId: string; requesterName: string | null; reference: string | null; taskId: string },
) {
  const [canned] = await db
    .select(cannedFields)
    .from(serviceDeskCannedReplies)
    .where(and(liveCanned(workspaceId), inQueue(ticket.queueId), eq(serviceDeskCannedReplies.id, id)));
  if (!canned) throw notFound("Saved reply");
  const [agent] = await db.select({ name: users.name }).from(users).where(eq(users.id, actorId));
  const values = {
    requester_name: ticket.requesterName ?? "there",
    ticket_number: ticket.reference ?? ticket.taskId,
    status_link: SERVICE_DESK_STATUS_PLACEHOLDER,
    agent_name: agent?.name ?? "",
  };
  type Placeholder = keyof typeof values;
  return {
    body: canned.body.replace(
      /{{(requester_name|ticket_number|status_link|agent_name)}}/g,
      (_, key: Placeholder) => values[key],
    ),
  };
}

export async function requireServiceDeskCustomer(tx: Executor, workspaceId: string, customerId: string) {
  const [customer] = await tx
    .select({ status: customers.status })
    .from(customers)
    .where(
      and(eq(customers.workspaceId, workspaceId), eq(customers.id, customerId), isNull(customers.deletedAt)),
    );
  if (customer?.status !== "active") throw badRequest("Choose an active customer");
}

export async function matchServiceDeskCustomer(tx: Executor, workspaceId: string, address: string | null) {
  const email = address?.trim().toLowerCase();
  if (!email?.includes("@")) return null;
  const domain = email.split("@").at(-1)!;
  const active = and(
    eq(customers.workspaceId, workspaceId),
    eq(customers.status, "active"),
    isNull(customers.deletedAt),
  );
  const contacts = tx
    .select({ customerId: customers.id, address: sql<string>`lower(${customers.email})`.as("address") })
    .from(customers)
    .where(active)
    .unionAll(
      tx
        .select({
          customerId: customers.id,
          address: sql<string>`lower(${customerDeliverySites.email})`.as("address"),
        })
        .from(customerDeliverySites)
        .innerJoin(customers, eq(customers.id, customerDeliverySites.customerId))
        .where(
          and(
            active,
            eq(customerDeliverySites.workspaceId, workspaceId),
            eq(customerDeliverySites.status, "active"),
            isNull(customerDeliverySites.deletedAt),
          ),
        ),
    )
    .as("customer_contacts");
  const rows = await tx
    .select({
      customerId: contacts.customerId,
      exact: sql<boolean>`bool_or(${contacts.address} = ${email})`.as("exact"),
    })
    .from(contacts)
    .where(sql`split_part(${contacts.address}, '@', 2) = ${domain}`)
    .groupBy(contacts.customerId)
    .orderBy(sql`exact desc`)
    .limit(2);
  if (!rows.length || (rows.length > 1 && rows[0]!.exact === rows[1]!.exact)) return null;
  return rows[0]!.customerId;
}

export async function getCustomerTargets(db: Executor, workspaceId: string, customerId: string) {
  await requireServiceDeskCustomer(db, workspaceId, customerId);
  const [row] = await db
    .select({ targets: serviceDeskCustomerTargets.targets })
    .from(serviceDeskCustomerTargets)
    .where(
      and(
        eq(serviceDeskCustomerTargets.workspaceId, workspaceId),
        eq(serviceDeskCustomerTargets.customerId, customerId),
      ),
    );
  return { targets: row?.targets ?? {} };
}

export async function saveCustomerTargets(
  db: Database,
  workspaceId: string,
  actorId: string,
  customerId: string,
  targets: ServiceDeskTargetOverrides,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    await requireServiceDeskCustomer(tx, workspaceId, customerId);
    const [saved] = await tx
      .insert(serviceDeskCustomerTargets)
      .values({ customerId, workspaceId, targets })
      .onConflictDoUpdate({ target: serviceDeskCustomerTargets.customerId, set: { targets } })
      .returning({ id: serviceDeskCustomerTargets.id });
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "service_desk_customer_target", entityId: saved!.id, action: "upsert" },
    ]);
    return { targets };
  });
}
