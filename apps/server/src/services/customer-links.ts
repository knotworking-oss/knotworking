import { createHash, randomBytes } from "node:crypto";
import { activeWorkspaceModules, serviceQuoteAmount, type ModuleId } from "@knotworking/core";
import {
  customerDocuments,
  customerLinks,
  customers,
  lockWorkspaceLog,
  recordChanges,
  serviceQuotes,
  workspaces,
  type CustomerLinkKind,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { ApiError, notFound } from "../errors";
import { fulfilmentTotals, salesSnapshot } from "./sales";
import { workspaceToday } from "./time-zone";

export const linkModules = {
  "service-quote": "client_services",
  "sales-quote": "sales",
  invoice: "invoicing",
  "order-status": "sales",
  "service-status": "client_services",
} as const satisfies Record<CustomerLinkKind, ModuleId>;

type Target = { workspaceId: string; kind: CustomerLinkKind; recordId: string };
type Link = typeof customerLinks.$inferSelect;
const unavailable = () => notFound("Customer link");
const stale = () =>
  new ApiError(409, "stale_record", "Reload and review the current record before sharing it");
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const quoteKind = (kind: CustomerLinkKind) => kind === "sales-quote" || kind === "service-quote";
const statement = "I accept this quote on behalf of the named customer.";
const scope = (target: Target) =>
  and(
    eq(customerLinks.workspaceId, target.workspaceId),
    eq(customerLinks.kind, target.kind),
    eq(customerLinks.recordId, target.recordId),
  );

async function loadSource(db: Executor, target: Target, includeDespatch: boolean) {
  const { workspaceId, kind, recordId } = target;
  if (kind === "invoice") {
    const [doc] = await db
      .select()
      .from(customerDocuments)
      .where(and(eq(customerDocuments.workspaceId, workspaceId), eq(customerDocuments.id, recordId)));
    if (doc?.kind !== "invoice" || doc.status !== "issued" || !doc.number) throw unavailable();
    return {
      customerId: doc.customerId,
      revision: doc.revision,
      invoice: doc,
      view: {
        kind,
        reference: doc.number,
        customer: doc.customer.name,
        date: doc.date,
        dueDate: doc.dueDate,
      },
    };
  }

  if (kind === "service-quote" || kind === "service-status") {
    const [quote] = await db
      .select()
      .from(serviceQuotes)
      .where(and(eq(serviceQuotes.workspaceId, workspaceId), eq(serviceQuotes.id, recordId)));
    if (!quote) throw unavailable();
    const base = {
      reference: quote.reference,
      customer: quote.recipient.name,
      title: quote.title,
      deliveryDate: quote.deliveryDate,
    };
    if (kind === "service-status") {
      if (!quote.projectId || quote.status === "draft" || quote.status === "issued") throw unavailable();
      return {
        customerId: quote.customerId,
        revision: quote.revision,
        view: { kind, ...base, status: quote.status === "accepted" ? "in progress" : quote.status },
      };
    }
    if (quote.status !== "issued") throw unavailable();
    return {
      customerId: quote.customerId,
      revision: quote.revision,
      view: {
        kind,
        ...base,
        scope: quote.scope,
        revision: quote.revision,
        statement,
        currency: quote.currency,
        unitPrice: quote.unitPrice,
        quotedMinutes: quote.quotedMinutes,
        total: serviceQuoteAmount(quote.unitPrice, quote.quotedMinutes, quote.currency),
      },
    };
  }

  const doc = await salesSnapshot(db, workspaceId, recordId);
  const base = { reference: doc.reference, customer: doc.recipient.name };
  if (kind === "order-status") {
    if (doc.kind !== "order" || !doc.confirmedAt || !["confirmed", "cancelled"].includes(doc.status))
      throw unavailable();
    let delivery = null;
    const stock = doc.lines.filter((line) => !line.nonStock);
    if (includeDespatch && stock.length) {
      const { totals } = await fulfilmentTotals(db, workspaceId, [recordId]);
      const anyShipped = stock.some((line) => (totals.get(line.id)?.shipped ?? 0) > 0);
      const allShipped = stock.every((line) => (totals.get(line.id)?.shipped ?? 0) >= line.baseQuantity);
      delivery = {
        status: allShipped ? "despatched" : anyShipped ? "partially despatched" : "awaiting despatch",
        hasReturns: stock.some((line) => (totals.get(line.id)?.returned ?? 0) > 0),
      };
    }
    return {
      customerId: doc.customerId,
      revision: doc.revision,
      view: { kind, ...base, status: doc.status, delivery },
    };
  }
  if (
    doc.kind !== "quote" ||
    doc.status !== "issued" ||
    doc.convertedOrderId ||
    (doc.validUntil && doc.validUntil < (await workspaceToday(db, workspaceId)))
  )
    throw unavailable();
  return {
    customerId: doc.customerId,
    revision: doc.revision,
    view: {
      kind,
      ...base,
      revision: doc.revision,
      statement,
      currency: doc.currency,
      validUntil: doc.validUntil,
      terms: doc.terms,
      total: doc.total,
      lines: doc.lines.map(({ itemName, quantity, unit, unitPrice, value, dueOn }) => ({
        itemName,
        quantity,
        unit,
        unitPrice,
        value,
        dueOn,
      })),
    },
  };
}

async function requireActiveCustomer(db: Executor, workspaceId: string, customerId: string) {
  const [customer] = await db
    .select({ status: customers.status })
    .from(customers)
    .where(and(eq(customers.workspaceId, workspaceId), eq(customers.id, customerId)));
  if (customer?.status !== "active") throw unavailable();
}

export async function issueCustomerLink(
  db: Database,
  target: Target,
  actor: string,
  expectedRevision: number,
  expiresInHours: number,
  includeDelivery: boolean,
) {
  const token = randomBytes(32).toString("base64url");
  const link = await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, target.workspaceId);
    const source = await loadSource(tx, target, false);
    if (source.revision !== expectedRevision) throw stale();
    await requireActiveCustomer(tx, target.workspaceId, source.customerId);
    const createdAt = new Date();
    const [saved] = await tx
      .insert(customerLinks)
      .values({
        ...target,
        customerId: source.customerId,
        revision: source.revision,
        issuedBy: actor,
        includeDelivery,
        tokenHash: tokenHash(token),
        createdAt,
        expiresAt: new Date(createdAt.getTime() + expiresInHours * 3_600_000),
      })
      .returning({ id: customerLinks.id, expiresAt: customerLinks.expiresAt });
    return saved!;
  });
  return { ...link, token };
}

export async function listCustomerLinks(db: Database, target: Target, page: number) {
  const fields = {
    id: customerLinks.id,
    revision: customerLinks.revision,
    createdAt: customerLinks.createdAt,
    expiresAt: customerLinks.expiresAt,
    issuedBy: customerLinks.issuedBy,
    revokedAt: customerLinks.revokedAt,
    revokedBy: customerLinks.revokedBy,
    acceptedAt: customerLinks.acceptedAt,
    acceptedByName: customerLinks.acceptedByName,
  };
  const links = await db
    .select(fields)
    .from(customerLinks)
    .where(scope(target))
    .orderBy(desc(customerLinks.createdAt), desc(customerLinks.id))
    .limit(51)
    .offset(page * 50);
  const acceptances = quoteKind(target.kind)
    ? await db
        .select({ ...fields, evidence: customerLinks.acceptedEvidence })
        .from(customerLinks)
        .where(and(scope(target), isNotNull(customerLinks.acceptedAt)))
        .orderBy(desc(customerLinks.revision))
        .limit(50)
    : [];
  return { links: links.slice(0, 50), acceptances, hasMore: links.length > 50 };
}

export async function revokeCustomerLink(db: Database, target: Target, id: string, actor: string) {
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, target.workspaceId);
    const [link] = await tx
      .select({ revokedAt: customerLinks.revokedAt })
      .from(customerLinks)
      .where(and(scope(target), eq(customerLinks.id, id)));
    if (!link) throw unavailable();
    if (!link.revokedAt)
      await tx
        .update(customerLinks)
        .set({ revokedAt: new Date(), revokedBy: actor })
        .where(eq(customerLinks.id, id));
  });
}

async function lookup(db: Executor, token: string, activeModules: readonly ModuleId[]) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw unavailable();
  const [link] = await db
    .select()
    .from(customerLinks)
    .where(eq(customerLinks.tokenHash, tokenHash(token)));
  if (!link || link.revokedAt || link.expiresAt.getTime() <= Date.now()) throw unavailable();
  const [workspace] = await db
    .select({ enabledModules: workspaces.enabledModules })
    .from(workspaces)
    .where(and(eq(workspaces.id, link.workspaceId), isNull(workspaces.deletedAt)));
  if (!workspace) throw unavailable();
  const enabledModules = activeWorkspaceModules(activeModules, workspace.enabledModules);
  if (!enabledModules.includes(linkModules[link.kind])) throw unavailable();
  return { link, enabledModules };
}

async function boundSource(db: Executor, link: Link, includeDespatch: boolean) {
  await requireActiveCustomer(db, link.workspaceId, link.customerId);
  const source = await loadSource(db, link, includeDespatch);
  if (
    source.customerId !== link.customerId ||
    ((quoteKind(link.kind) || link.kind === "invoice") && source.revision !== link.revision)
  )
    throw unavailable();
  return source;
}

async function acceptance(db: Executor, link: Link) {
  const [accepted] = await db
    .select({ id: customerLinks.id, acceptedAt: customerLinks.acceptedAt })
    .from(customerLinks)
    .where(and(scope(link), eq(customerLinks.revision, link.revision), isNotNull(customerLinks.acceptedAt)));
  return accepted;
}

export async function readCustomerLink(db: Database, token: string, modules: readonly ModuleId[]) {
  return db.transaction(
    async (tx) => {
      const { link, enabledModules } = await lookup(tx, token, modules);
      const source = await boundSource(tx, link, link.includeDelivery && enabledModules.includes("despatch"));
      const accepted = quoteKind(link.kind) && Boolean(await acceptance(tx, link));
      return { ...source, accepted };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function acceptCustomerQuote(
  db: Database,
  token: string,
  modules: readonly ModuleId[],
  name: string,
  revision: number,
) {
  const { link: initial } = await lookup(db, token, modules);
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, initial.workspaceId);
    const { link } = await lookup(tx, token, modules);
    if (!quoteKind(link.kind) || link.revision !== revision) throw unavailable();
    const source = await boundSource(tx, link, false);
    const previous = await acceptance(tx, link);
    if (previous) {
      if (previous.id === link.id && link.acceptedByName === name) return;
      throw new ApiError(
        409,
        "quote_already_accepted",
        "Acceptance has already been recorded for this quote",
      );
    }
    await tx
      .update(customerLinks)
      .set({
        acceptedAt: new Date(),
        acceptedByName: name,
        acceptedEvidence: source.view,
      })
      .where(eq(customerLinks.id, link.id));
    await recordChanges(tx, link.workspaceId, null, [
      {
        entity: link.kind === "sales-quote" ? "sales_order" : "service_quote",
        entityId: link.recordId,
        action: "upsert",
        data: { id: link.recordId, revision },
      },
    ]);
  });
}
