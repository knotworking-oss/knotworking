import {
  addDaysToIsoDate,
  CONTRACT_ALERT_DAYS,
  CONTRACT_EXPIRING_DAYS,
  contractNoticeDeadline,
  contractStatus,
  hasModuleLevel,
  newId,
  type ContractCreateInput,
  type ContractListQuery,
  type ContractRenewInput,
  type ContractTerminateInput,
  type ContractUpdateInput,
  type ModuleId,
} from "@knotworking/core";
import {
  contracts,
  customers,
  lockWorkspaceLog,
  recordChanges,
  suppliers,
  type Database,
  type Executor,
} from "@knotworking/db";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { executeLedgerCommand } from "./ledger-command";
import { memberAccess } from "./notifications";

/**
 * Contracts: the register of customer, supplier and other contracts. One row is one term; renewing
 * records a successor term (`previousId`) and marks the renewed one `renewed`. `expiring` and
 * `expired` are derived from the dates on the workspace's calendar (`contractStatus` in core, and
 * `statusFilter` below in SQL, which must agree). Customers and Items are soft dependencies: a link
 * to their records needs read access (the route checks it), and is only resolved for readers.
 */

type Row = typeof contracts.$inferSelect;

/** Which soft dependencies the caller can read: decides which links are resolved and searched. */
export interface ContractLinks {
  customers: boolean;
  suppliers: boolean;
}

const conflict = (message: string, code = "contract_conflict") => new ApiError(409, code, message);

function requireRevision(row: Row, expected: number) {
  if (row.revision !== expected)
    throw conflict("This contract changed. Reload and review the latest version", "revision_conflict");
}

const change = (row: Row) => ({
  entity: "contract" as const,
  entityId: row.id,
  action: "upsert" as const,
  data: { id: row.id, revision: row.revision },
});

const live = (workspaceId: string) =>
  and(eq(contracts.workspaceId, workspaceId), isNull(contracts.deletedAt));

async function load(db: Executor, workspaceId: string, id: string, lock = false) {
  const query = db
    .select()
    .from(contracts)
    .where(and(live(workspaceId), eq(contracts.id, id)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw notFound("Contract");
  return row;
}

// ─── Views ──────────────────────────────────────────────────────────────────

async function decorate(db: Executor, workspaceId: string, rows: Row[], today: string, links: ContractLinks) {
  const customerIds = [...new Set(rows.flatMap((r) => (r.customerId ? [r.customerId] : [])))];
  const supplierIds = [...new Set(rows.flatMap((r) => (r.supplierId ? [r.supplierId] : [])))];
  const customerRows =
    links.customers && customerIds.length
      ? await db
          .select({ id: customers.id, code: customers.code, name: customers.name, status: customers.status })
          .from(customers)
          .where(and(eq(customers.workspaceId, workspaceId), inArray(customers.id, customerIds)))
      : [];
  const supplierRows =
    links.suppliers && supplierIds.length
      ? await db
          .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
          .from(suppliers)
          .where(and(eq(suppliers.workspaceId, workspaceId), inArray(suppliers.id, supplierIds)))
      : [];
  const customerById = new Map(customerRows.map((c) => [c.id, c]));
  const supplierById = new Map(supplierRows.map((s) => [s.id, s]));
  return rows.map(({ workspaceId: _ws, deletedAt: _deleted, deletedBy: _deletedBy, status, ...row }) => ({
    ...row,
    /** What the term reads as today: an active term may be expiring or expired. */
    status: contractStatus({ ...row, status }, today),
    /** What is stored: `draft`, `active`, `terminated` or `renewed`. */
    recordStatus: status,
    noticeDeadline: contractNoticeDeadline(row),
    customer: row.customerId ? (customerById.get(row.customerId) ?? null) : null,
    supplier: row.supplierId ? (supplierById.get(row.supplierId) ?? null) : null,
  }));
}
export type ContractView = Awaited<ReturnType<typeof decorate>>[number];

// ─── Checks ─────────────────────────────────────────────────────────────────

/** An owner must be a member who can at least read Contracts. */
async function assertOwner(
  db: Executor,
  workspaceId: string,
  active: readonly ModuleId[],
  ownerId: string | null | undefined,
) {
  if (!ownerId) return;
  const access = await memberAccess(db, workspaceId, active);
  if (!hasModuleLevel(access.get(ownerId)?.contracts, "read"))
    throw badRequest("Choose an owner who is a member with access to Contracts");
}

async function assertCustomer(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select({ status: customers.status })
    .from(customers)
    .where(and(eq(customers.workspaceId, workspaceId), eq(customers.id, id), isNull(customers.deletedAt)));
  if (!row) throw badRequest("Choose a customer of the register");
  if (row.status !== "active") throw conflict("Choose an active customer");
}

async function assertSupplier(db: Executor, workspaceId: string, id: string) {
  const [row] = await db
    .select({ id: suppliers.id })
    .from(suppliers)
    .where(and(eq(suppliers.workspaceId, workspaceId), eq(suppliers.id, id), isNull(suppliers.deletedAt)));
  if (!row) throw badRequest("Choose a supplier");
}

// ─── Queries ────────────────────────────────────────────────────────────────

/** First day an active term reads as expiring, in SQL (`contractExpiringFrom` in core). */
const expiringFrom = sql`(${contracts.endDate} - greatest(${CONTRACT_EXPIRING_DAYS}, coalesce(${contracts.noticePeriodDays}, 0)))`;

/** The derived status as a filter on `today` (agrees with `contractStatus`). */
function statusFilter(status: ContractListQuery["status"], today: string): SQL | undefined {
  const day = sql`${today}::date`;
  const active = eq(contracts.status, "active");
  switch (status) {
    case "all":
      return undefined;
    case "current":
      return inArray(contracts.status, ["draft", "active"]);
    case "expired":
      return and(active, sql`${contracts.endDate} < ${day}`);
    case "expiring":
      return and(active, sql`${contracts.endDate} >= ${day}`, sql`${expiringFrom} <= ${day}`);
    case "active":
      return and(active, sql`(${contracts.endDate} is null or ${expiringFrom} > ${day})`);
    default:
      return eq(contracts.status, status);
  }
}

export async function listContracts(
  db: Database,
  workspaceId: string,
  query: ContractListQuery,
  today: string,
  links: ContractLinks,
) {
  const pattern = `%${(query.q ?? "").replace(/[!%_]/g, (v) => `!${v}`)}%`;
  const like = (column: SQLWrapper) => sql`${column} ilike ${pattern} escape '!'`;
  const search = query.q
    ? or(
        like(contracts.reference),
        like(contracts.title),
        like(sql`coalesce(${contracts.partyName}, '')`),
        like(contracts.notes),
        // Linked names only for readers of the module that owns them.
        links.customers
          ? exists(
              db
                .select({ id: customers.id })
                .from(customers)
                .where(and(eq(customers.id, contracts.customerId), like(customers.name))),
            )
          : undefined,
        links.suppliers
          ? exists(
              db
                .select({ id: suppliers.id })
                .from(suppliers)
                .where(and(eq(suppliers.id, contracts.supplierId), like(suppliers.name))),
            )
          : undefined,
      )
    : undefined;
  const rows = await db
    .select()
    .from(contracts)
    .where(
      and(
        live(workspaceId),
        statusFilter(query.status, today),
        query.type ? eq(contracts.type, query.type) : undefined,
        query.customerId ? eq(contracts.customerId, query.customerId) : undefined,
        query.supplierId ? eq(contracts.supplierId, query.supplierId) : undefined,
        query.ownerId ? eq(contracts.ownerId, query.ownerId) : undefined,
        query.expiringWithinDays !== undefined
          ? and(
              eq(contracts.status, "active"),
              gte(contracts.endDate, today),
              lte(contracts.endDate, addDaysToIsoDate(today, query.expiringWithinDays)),
            )
          : undefined,
        search,
      ),
    )
    // Soonest end first: what needs attention leads. Open-ended terms last.
    .orderBy(sql`${contracts.endDate} asc nulls last`, desc(contracts.id))
    .limit(query.limit + 1)
    .offset(query.offset);
  const page = rows.slice(0, query.limit);
  return {
    contracts: await decorate(db, workspaceId, page, today, links),
    nextOffset: rows.length > query.limit ? query.offset + query.limit : null,
  };
}

/** The chain of terms a contract belongs to, oldest first (deleted terms leave the chain). */
async function termsOf(db: Executor, workspaceId: string, row: Row) {
  const chain: Row[] = [row];
  const seen = new Set([row.id]);
  for (let at = row; at.previousId && chain.length < 200;) {
    const [previous] = await db
      .select()
      .from(contracts)
      .where(and(live(workspaceId), eq(contracts.id, at.previousId)));
    if (!previous || seen.has(previous.id)) break;
    chain.unshift(previous);
    seen.add(previous.id);
    at = previous;
  }
  for (let at = row; chain.length < 200;) {
    const [next] = await db
      .select()
      .from(contracts)
      .where(and(live(workspaceId), eq(contracts.previousId, at.id)));
    if (!next || seen.has(next.id)) break;
    chain.push(next);
    seen.add(next.id);
    at = next;
  }
  return chain;
}

export async function getContract(
  db: Database,
  workspaceId: string,
  id: string,
  today: string,
  links: ContractLinks,
) {
  const row = await load(db, workspaceId, id);
  const terms = await termsOf(db, workspaceId, row);
  const [view] = await decorate(db, workspaceId, [row], today, links);
  const successor = terms[terms.findIndex((t) => t.id === row.id) + 1];
  return {
    ...view!,
    renewedById: successor?.id ?? null,
    /** Every term of this agreement, oldest first: the renewal history. */
    terms: terms.map((t) => ({
      id: t.id,
      reference: t.reference,
      startDate: t.startDate,
      endDate: t.endDate,
      value: t.value,
      currency: t.currency,
      status: contractStatus(t, today),
    })),
  };
}

// ─── Writes ─────────────────────────────────────────────────────────────────

export async function createContract(
  db: Database,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  input: ContractCreateInput,
  today: string,
  links: ContractLinks,
) {
  const created = await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "contracts.create",
    input,
    input,
    async (tx) => {
      const ownerId = input.ownerId === undefined ? actorId : input.ownerId;
      await assertOwner(tx, workspaceId, active, ownerId);
      if (input.customerId) await assertCustomer(tx, workspaceId, input.customerId);
      if (input.supplierId) await assertSupplier(tx, workspaceId, input.supplierId);
      const { commandId: _command, ...fields } = input;
      const id = newId();
      const [row] = await tx
        .insert(contracts)
        .values({
          ...fields,
          ownerId,
          id,
          workspaceId,
          reference: `CT-${id.slice(-12).toUpperCase()}`,
          createdBy: actorId,
          updatedBy: actorId,
        })
        .returning();
      await recordChanges(tx, workspaceId, actorId, [change(row!)]);
      return { id: row!.id };
    },
  );
  return getContract(db, workspaceId, created.id, today, links);
}

export async function updateContract(
  db: Database,
  workspaceId: string,
  actorId: string,
  active: readonly ModuleId[],
  id: string,
  input: ContractUpdateInput,
  today: string,
  links: ContractLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await load(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    if (current.status !== "draft" && current.status !== "active")
      throw conflict(`A ${current.status} contract can't be changed`, "contract_closed");
    const { expectedRevision: _revision, ...fields } = input;
    if (fields.ownerId !== undefined) await assertOwner(tx, workspaceId, active, fields.ownerId);
    if (fields.customerId && fields.customerId !== current.customerId)
      await assertCustomer(tx, workspaceId, fields.customerId);
    if (fields.supplierId && fields.supplierId !== current.supplierId)
      await assertSupplier(tx, workspaceId, fields.supplierId);
    const merged = { ...current, ...fields };
    if (!merged.customerId && !merged.supplierId && !merged.partyName)
      throw badRequest("Choose a customer or supplier, or name the other party");
    if (merged.endDate && merged.endDate < merged.startDate)
      throw badRequest("The end date can't be before the start date");
    // A renewal's start follows its predecessor: it can't move before the term it renews.
    if (fields.startDate && current.previousId) {
      const [previous] = await tx
        .select({ startDate: contracts.startDate })
        .from(contracts)
        .where(eq(contracts.id, current.previousId));
      if (previous && fields.startDate <= previous.startDate)
        throw badRequest("A renewal must start after the term it renews");
    }
    const [row] = await tx
      .update(contracts)
      .set({ ...fields, revision: current.revision + 1, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(contracts.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change(row!)]);
  });
  return getContract(db, workspaceId, id, today, links);
}

/**
 * Records the next term: a successor row that carries the party, owner, type, auto-renew and
 * notice period over (each may be changed for the new term), starting the day after this one ends
 * unless a start date is given. This term becomes `renewed`. Only an active term with an end date
 * (also when it reads as expiring or expired) can be renewed, once.
 */
export async function renewContract(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: ContractRenewInput,
  today: string,
  links: ContractLinks,
) {
  const renewed = await executeLedgerCommand(
    db,
    workspaceId,
    actorId,
    "contracts.renew",
    input,
    { id, ...input },
    async (tx) => {
      const current = await load(tx, workspaceId, id, true);
      requireRevision(current, input.expectedRevision);
      if (current.status !== "active")
        throw conflict(
          `Only an active contract can be renewed (this one is ${current.status})`,
          "contract_closed",
        );
      if (!current.endDate)
        throw conflict("An open-ended contract has no term to renew", "contract_open_ended");
      const startDate = input.startDate ?? addDaysToIsoDate(current.endDate, 1);
      if (startDate <= current.startDate) throw badRequest("The new term must start after the current one");
      if (input.endDate && input.endDate < startDate)
        throw badRequest("The end date can't be before the start date");
      const nextId = newId();
      const [next] = await tx
        .insert(contracts)
        .values({
          id: nextId,
          workspaceId,
          reference: `CT-${nextId.slice(-12).toUpperCase()}`,
          title: current.title,
          type: current.type,
          status: "active",
          customerId: current.customerId,
          supplierId: current.supplierId,
          partyName: current.partyName,
          ownerId: current.ownerId,
          startDate,
          endDate: input.endDate,
          autoRenew: input.autoRenew ?? current.autoRenew,
          noticePeriodDays:
            input.noticePeriodDays === undefined ? current.noticePeriodDays : input.noticePeriodDays,
          value: input.value === undefined ? current.value : input.value,
          currency: input.currency ?? current.currency,
          notes: input.notes ?? current.notes,
          previousId: current.id,
          createdBy: actorId,
          updatedBy: actorId,
        })
        .returning();
      const [old] = await tx
        .update(contracts)
        .set({
          status: "renewed",
          renewedAt: new Date(),
          renewedBy: actorId,
          revision: current.revision + 1,
          updatedBy: actorId,
          updatedAt: new Date(),
        })
        .where(eq(contracts.id, current.id))
        .returning();
      await recordChanges(tx, workspaceId, actorId, [change(old!), change(next!)]);
      return { id: next!.id };
    },
  );
  return getContract(db, workspaceId, renewed.id, today, links);
}

export async function terminateContract(
  db: Database,
  workspaceId: string,
  actorId: string,
  id: string,
  input: ContractTerminateInput,
  today: string,
  links: ContractLinks,
) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await load(tx, workspaceId, id, true);
    requireRevision(current, input.expectedRevision);
    if (current.status !== "draft" && current.status !== "active")
      throw conflict(`A ${current.status} contract can't be terminated`, "contract_closed");
    if (input.terminatedOn < current.startDate)
      throw badRequest("A contract can't be terminated before it starts");
    const [row] = await tx
      .update(contracts)
      .set({
        status: "terminated",
        terminatedOn: input.terminatedOn,
        terminatedAt: new Date(),
        terminatedBy: actorId,
        terminationReason: input.reason,
        revision: current.revision + 1,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(contracts.id, id))
      .returning();
    await recordChanges(tx, workspaceId, actorId, [change(row!)]);
  });
  return getContract(db, workspaceId, id, today, links);
}

/**
 * Removes a term from the register (a soft delete; its files go with it). A term that was renewed
 * can't be deleted while its successor exists: delete the latest term first. Deleting a renewal
 * puts the term it renewed back to active, as if the renewal had never been recorded.
 */
export async function deleteContract(db: Database, workspaceId: string, actorId: string, id: string) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await load(tx, workspaceId, id, true);
    const [successor] = await tx
      .select({ reference: contracts.reference })
      .from(contracts)
      .where(and(live(workspaceId), eq(contracts.previousId, id)));
    if (successor)
      throw conflict(
        `This term was renewed as ${successor.reference}. Delete that term first`,
        "contract_renewed",
      );
    await tx
      .update(contracts)
      .set({ deletedAt: new Date(), deletedBy: actorId, updatedAt: new Date() })
      .where(eq(contracts.id, id));
    const changes: Parameters<typeof recordChanges>[3] = [
      { entity: "contract", entityId: id, action: "delete" },
    ];
    if (current.previousId) {
      const [previous] = await tx
        .update(contracts)
        .set({
          status: "active",
          renewedAt: null,
          renewedBy: null,
          revision: sql`${contracts.revision} + 1`,
          updatedBy: actorId,
          updatedAt: new Date(),
        })
        .where(and(live(workspaceId), eq(contracts.id, current.previousId), eq(contracts.status, "renewed")))
        .returning();
      if (previous) changes.push(change(previous));
    }
    await recordChanges(tx, workspaceId, actorId, changes);
  });
  return { ok: true as const };
}

// ─── Alerts (the due sweep) ─────────────────────────────────────────────────

export type ContractAlertKind = "notice" | "expiring" | "expired";

/** The sweep's dedupe key: one alert of each kind per term. */
export const contractAlertKey = (kind: ContractAlertKind, id: string) => `contracts:${kind}:${id}`;

/**
 * Active terms that need an alert on `today`: the notice deadline within `CONTRACT_ALERT_DAYS`
 * (and not passed), the end date within `CONTRACT_ALERT_DAYS` (and not passed), or the end date
 * passed since `cutoff` (the sweep's look-back). Oldest end first, at most 2,000; the rest come on
 * the next sweep.
 */
export async function contractAlerts(db: Executor, workspaceId: string, today: string, cutoff: string) {
  const horizon = addDaysToIsoDate(today, CONTRACT_ALERT_DAYS);
  const notice = sql`(${contracts.endDate} - ${contracts.noticePeriodDays})`;
  const rows = await db
    .select({
      id: contracts.id,
      reference: contracts.reference,
      title: contracts.title,
      ownerId: contracts.ownerId,
      endDate: contracts.endDate,
      noticePeriodDays: contracts.noticePeriodDays,
    })
    .from(contracts)
    .where(
      and(
        live(workspaceId),
        eq(contracts.status, "active"),
        or(
          and(gte(contracts.endDate, cutoff), lte(contracts.endDate, horizon)),
          sql`(${contracts.noticePeriodDays} is not null and ${notice} between ${today}::date and ${horizon}::date)`,
        ),
      ),
    )
    .orderBy(asc(contracts.endDate), asc(contracts.id))
    .limit(2000);
  const alerts: { kind: ContractAlertKind; dueOn: string; contract: (typeof rows)[number] }[] = [];
  for (const row of rows) {
    if (!row.endDate) continue;
    const deadline = contractNoticeDeadline(row);
    if (deadline && deadline >= today && deadline <= horizon)
      alerts.push({ kind: "notice", dueOn: deadline, contract: row });
    if (row.endDate < today) alerts.push({ kind: "expired", dueOn: row.endDate, contract: row });
    else if (row.endDate <= horizon) alerts.push({ kind: "expiring", dueOn: row.endDate, contract: row });
  }
  return alerts;
}
