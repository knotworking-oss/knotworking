import {
  ALL_FACILITIES,
  accountingAmountSchema,
  currencyDigits,
  newId,
  salesTotal,
  type FacilityAccess,
  type InvoiceDecisionInput,
  type InvoiceDraftInput,
  type InvoiceEditInput,
  type InvoiceLine,
  type InvoiceManualLine,
  type InvoiceParty,
  type InvoiceWarning,
  type InvoicingSettingsInput,
} from "@knotworking/core";
import {
  customerDocumentClaims as claims,
  customerDocumentEvents as events,
  customerDocuments as documents,
  despatches,
  despatchLines,
  invoicingSettings,
  lockWorkspaceLog,
  workspaces,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, desc, eq, exists, inArray, max, ne, notExists, or, sql } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { alias } from "drizzle-orm/pg-core";
import { assertDespatchFacility, despatchFacilityPredicate } from "./despatch-facility";
import { findCustomer } from "./customers";
import {
  activeClaims,
  assertInvoiceSourcesCurrent,
  despatchInvoiceSource,
  fieldJobInvoiceSource,
  invoiceConflict,
  salesInvoiceSource,
  serviceInvoiceSource,
} from "./invoice-sources";
import { executeLedgerCommand } from "./ledger-command";
import { workspaceToday } from "./time-zone";

type Document = typeof documents.$inferSelect;
type Claim = Pick<typeof claims.$inferInsert, "kind" | "sourceId" | "orderLineId" | "quantity">;
const scope = (ws: string, id: string) => and(eq(documents.workspaceId, ws), eq(documents.id, id));

/** A credit inherits the invoice's source. Sales invoices can contain shipments from multiple sites. */
function visibleDocument(db: Executor, access: FacilityAccess) {
  if (access.all) return undefined;
  const original = alias(documents, "original_invoice");
  const visibleDespatches = db
    .select({ id: despatches.id })
    .from(despatches)
    .where(and(eq(despatches.workspaceId, documents.workspaceId), despatchFacilityPredicate(access)));
  return exists(
    db
      .select({ id: original.id })
      .from(original)
      .where(
        and(
          eq(original.workspaceId, documents.workspaceId),
          eq(original.id, sql`coalesce(${documents.creditOf}, ${documents.id})`),
          or(
            and(ne(original.source, "despatch"), ne(original.source, "sales")),
            and(eq(original.source, "despatch"), inArray(original.sourceId, visibleDespatches)),
            and(
              eq(original.source, "sales"),
              notExists(
                db
                  .select({ id: claims.sourceId })
                  .from(claims)
                  .where(
                    and(
                      eq(claims.workspaceId, original.workspaceId),
                      eq(claims.documentId, original.id),
                      eq(claims.kind, "despatch_line"),
                      notExists(
                        db
                          .select({ id: despatchLines.id })
                          .from(despatchLines)
                          .where(
                            and(
                              eq(despatchLines.workspaceId, original.workspaceId),
                              eq(despatchLines.id, claims.sourceId),
                              inArray(despatchLines.despatchId, visibleDespatches),
                            ),
                          ),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        ),
      ),
  );
}

export async function findCustomerDocument(
  db: Executor,
  ws: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const [doc] = await db
    .select()
    .from(documents)
    .where(and(scope(ws, id), visibleDocument(db, access)));
  if (!doc) throw notFound("Customer document");
  return doc;
}

export async function listCustomerDocuments(
  db: Executor,
  ws: string,
  offset: number,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const rows = await db
    .select({
      id: documents.id,
      number: documents.number,
      kind: documents.kind,
      status: documents.status,
      customer: documents.customer,
      currency: documents.currency,
      gross: documents.gross,
      date: documents.date,
    })
    .from(documents)
    .where(and(eq(documents.workspaceId, ws), visibleDocument(db, access)))
    .orderBy(desc(documents.createdAt), desc(documents.id))
    .limit(51)
    .offset(offset);
  return { documents: rows.slice(0, 50), nextOffset: rows.length > 50 ? offset + 50 : null };
}

/**
 * Warns when `document` is dated before the latest issued document of its kind. Numbers follow
 * issue order, so a backdated document gets a higher number than a later-dated one. Advisory only.
 */
async function warningsFor(
  db: Executor,
  document: Document,
  access: FacilityAccess = ALL_FACILITIES,
): Promise<InvoiceWarning[]> {
  if (document.status === "discarded") return [];
  const [latest] = await db
    .select({ number: documents.number, date: documents.date })
    .from(documents)
    .where(
      and(
        eq(documents.workspaceId, document.workspaceId),
        eq(documents.kind, document.kind),
        eq(documents.status, "issued"),
        ne(documents.id, document.id),
        visibleDocument(db, access),
      ),
    )
    .orderBy(desc(documents.date), desc(documents.serial))
    .limit(1);
  return latest?.number && document.date < latest.date
    ? [{ code: "backdated", latestNumber: latest.number, latestDate: latest.date }]
    : [];
}

export async function getCustomerDocument(
  db: Executor,
  ws: string,
  id: string,
  access: FacilityAccess = ALL_FACILITIES,
) {
  const document = await findCustomerDocument(db, ws, id, access);
  const history = await db
    .select({
      revision: events.revision,
      action: events.action,
      reason: events.reason,
      actorId: events.actorId,
      createdAt: events.createdAt,
    })
    .from(events)
    .where(and(eq(events.workspaceId, ws), eq(events.documentId, id)))
    .orderBy(asc(events.revision));
  const credits =
    document.kind === "invoice"
      ? await db
          .select({
            id: documents.id,
            number: documents.number,
            status: documents.status,
            gross: documents.gross,
          })
          .from(documents)
          .where(and(eq(documents.workspaceId, ws), eq(documents.creditOf, id)))
      : [];
  const creditedLineIds = await activeClaims(
    db,
    ws,
    "credit_line",
    document.lines.map((line) => line.id),
  );
  // An issued document's warning was returned when it was issued; only drafts are checked here.
  const warnings = document.status === "draft" ? await warningsFor(db, document, access) : [];
  return { ...document, history, credits, creditedLineIds: [...creditedLineIds], warnings };
}

/** Four-eyes: refuses approval by the person who drafted the document or last edited it. */
async function assertSecondApprover(tx: Transaction, document: Document, actorId: string) {
  if (!(await getInvoicingSettings(tx, document.workspaceId)).requireSecondApprover) return;
  const authors = await tx
    .select({ actorId: events.actorId })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, document.workspaceId),
        eq(events.documentId, document.id),
        inArray(events.action, ["drafted", "edited"]),
      ),
    )
    .orderBy(asc(events.revision));
  if ([authors[0]?.actorId, authors.at(-1)?.actorId].includes(actorId))
    throw new ApiError(
      409,
      "second_approver_required",
      "This workspace needs a second manager to approve: you drafted or last edited this document.",
    );
}

async function record(
  tx: Transaction,
  document: Document,
  actorId: string,
  action: (typeof events.$inferInsert)["action"],
  reason: string,
) {
  await tx.insert(events).values({
    workspaceId: document.workspaceId,
    documentId: document.id,
    revision: document.revision,
    actorId,
    action,
    reason,
    snapshot: document,
  });
  return document;
}

export async function getInvoicingSettings(db: Executor, ws: string) {
  const [row] = await db
    .select({
      taxRegistrationNumber: invoicingSettings.taxRegistrationNumber,
      requireSecondApprover: invoicingSettings.requireSecondApprover,
    })
    .from(invoicingSettings)
    .where(eq(invoicingSettings.workspaceId, ws));
  return {
    taxRegistrationNumber: row?.taxRegistrationNumber ?? null,
    requireSecondApprover: row?.requireSecondApprover ?? false,
  };
}

/**
 * The tax number applies to documents drafted afterwards; drafted and issued documents keep their
 * snapshot. The second-approver rule applies to every later decision, including on existing drafts.
 */
export async function saveInvoicingSettings(
  db: Database,
  ws: string,
  actorId: string,
  input: InvoicingSettingsInput,
) {
  const changes = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  ) as InvoicingSettingsInput;
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, ws);
    await tx
      .insert(invoicingSettings)
      .values({ workspaceId: ws, ...changes, updatedBy: actorId })
      .onConflictDoUpdate({
        target: invoicingSettings.workspaceId,
        set: { ...changes, updatedBy: actorId, updatedAt: new Date() },
      });
    return getInvoicingSettings(tx, ws);
  });
}

const withTaxNumber = (party: InvoiceParty, taxNumber: string | null) =>
  taxNumber ? { ...party, taxNumber } : party;

function decimalUnits(value: string, digits: number) {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(digits, "0"));
}

function money(minor: bigint, digits: number) {
  const value = minor.toString().padStart(digits + 1, "0");
  return digits ? `${value.slice(0, -digits)}.${value.slice(-digits)}` : value;
}

function calculateLine(line: InvoiceLine, digits: number): InvoiceLine {
  const scale = 10n ** BigInt(16 - digits);
  const net = line.priceLocked
    ? decimalUnits(line.net, digits)
    : (decimalUnits(line.quantity, 8) * decimalUnits(line.unitPrice, 8) + scale / 2n) / scale;
  const tax = (net * decimalUnits(line.taxRate.toFixed(4), 4) + 500_000n) / 1_000_000n;
  return { ...line, net: money(net, digits), tax: money(tax, digits) };
}

function total(lineInputs: InvoiceLine[], currency: string, recalculate = true) {
  const digits = currencyDigits(currency);
  const lines = recalculate ? lineInputs.map((line) => calculateLine(line, digits)) : lineInputs;
  const net = salesTotal(
    lines.map((line) => line.net),
    digits,
  );
  const tax = salesTotal(
    lines.map((line) => line.tax),
    digits,
  );
  const gross = salesTotal([net, tax], digits);
  if (![net, tax, gross].every((value) => accountingAmountSchema.safeParse(value).success))
    throw badRequest("Document values exceed the supported amount");
  return { lines, net, tax, gross };
}

function manualLines(lines: InvoiceManualLine[]): InvoiceLine[] {
  return lines.map((line) => ({
    ...line,
    id: newId(),
    net: "",
    tax: "",
    priceLocked: false,
    sourceLineId: null,
  }));
}

function assertDates(date: string, dueDate: string) {
  if (dueDate < date) throw badRequest("Choose a due date on or after the invoice date");
}

export async function draftCustomerDocument(
  db: Database,
  ws: string,
  actorId: string,
  input: InvoiceDraftInput,
  useDespatch: boolean,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return executeLedgerCommand(
    db,
    ws,
    actorId,
    "invoicing.draft",
    input,
    input,
    async (tx) => {
      let fields: typeof documents.$inferInsert;
      let reservations: Claim[] = [];
      if (input.kind === "credit") {
        const original = await findCustomerDocument(tx, ws, input.sourceId, access);
        if (original.kind !== "invoice" || original.status !== "issued")
          throw invoiceConflict("Credit notes must reference an issued invoice");
        if (input.date < original.date) throw badRequest("A credit note cannot predate its invoice");
        const selected = new Set(input.lineIds);
        const selectedLines = original.lines.filter((line) => selected.has(line.id));
        if (selectedLines.length !== input.lineIds.length)
          throw badRequest("Choose each original invoice line once");
        if ((await activeClaims(tx, ws, "credit_line", input.lineIds)).size)
          throw invoiceConflict("One or more selected lines are already on an active credit note");
        const priced = total(
          selectedLines.map((line) => ({
            ...line,
            id: newId(),
            priceLocked: true,
            sourceLineId: line.id,
          })),
          original.currency,
          false,
        );
        if (Number(priced.gross) <= 0) throw badRequest("Select lines with a positive total");
        fields = {
          workspaceId: ws,
          customerId: original.customerId,
          customer: original.customer,
          issuer: original.issuer,
          kind: "credit",
          date: input.date,
          currency: original.currency,
          source: "credit",
          sourceId: original.id,
          sourceReference: original.number,
          creditOf: original.id,
          creditReason: input.reason,
          ...priced,
        };
        reservations = input.lineIds.map((sourceId) => ({ sourceId, kind: "credit_line" }));
      } else {
        assertDates(input.date, input.dueDate);
        const [workspace] = await tx
          .select({ name: workspaces.name, currency: workspaces.currency })
          .from(workspaces)
          .where(eq(workspaces.id, ws));
        if (!workspace) throw notFound("Workspace");
        const { taxRegistrationNumber } = await getInvoicingSettings(tx, ws);
        const common = {
          workspaceId: ws,
          issuer: withTaxNumber(
            { name: workspace.name, address: input.issuerAddress ?? "" },
            taxRegistrationNumber,
          ),
          kind: "invoice" as const,
          date: input.date,
          dueDate: input.dueDate,
          source: input.kind,
        };
        if (input.kind === "manual") {
          const customer = await findCustomer(tx, ws, input.customerId);
          if (customer.status !== "active") throw invoiceConflict("Choose an active customer");
          fields = {
            ...common,
            customerId: customer.id,
            customer: withTaxNumber({ name: customer.name, address: customer.address }, customer.taxNumber),
            currency: input.currency,
            ...total(manualLines(input.lines), input.currency),
          };
        } else {
          const source =
            input.kind === "sales"
              ? await salesInvoiceSource(tx, ws, input.sourceId, useDespatch, access)
              : input.kind === "despatch"
                ? await despatchInvoiceSource(tx, ws, input.sourceId, workspace.currency, access)
                : input.kind === "field_job"
                  ? await fieldJobInvoiceSource(tx, ws, input.sourceId, workspace.currency)
                  : await serviceInvoiceSource(tx, ws, input.sourceId);
          if (!source.lines.length) throw invoiceConflict("There are no unbilled quantities on this source");
          if (source.lines.length > 500) throw badRequest("A document supports up to 500 lines");
          fields = {
            ...common,
            customerId: source.customerId,
            customer: withTaxNumber(
              source.customer,
              (await findCustomer(tx, ws, source.customerId)).taxNumber,
            ),
            currency: source.currency,
            sourceId: input.sourceId,
            sourceReference: source.reference,
            ...total(source.lines, source.currency),
          };
          reservations = source.claims;
        }
      }
      const [document] = await tx.insert(documents).values(fields).returning();
      if (reservations.length) {
        const inserted = await tx
          .insert(claims)
          .values(
            reservations.map((reservation) => ({
              ...reservation,
              workspaceId: ws,
              documentId: document!.id,
            })),
          )
          .onConflictDoNothing()
          .returning({ id: claims.id });
        if (inserted.length !== reservations.length)
          throw invoiceConflict("Some quantities have already been reserved by another invoice");
      }
      await record(tx, document!, actorId, "drafted", input.kind === "credit" ? input.reason : "");
      return { ...document!, warnings: await warningsFor(tx, document!, access) };
    },
    async (tx) => {
      if (access.all) return;
      if (input.kind === "credit") await findCustomerDocument(tx, ws, input.sourceId, access);
      if (input.kind === "sales" && useDespatch) {
        throw new ApiError(
          403,
          "facility_scope_required",
          "Billing a sales order's deliveries requires access to every facility in the workspace",
        );
      }
      if (input.kind === "despatch") {
        const [despatch] = await tx
          .select({ facilityId: despatches.facilityId, facilityDefaulted: despatches.facilityDefaulted })
          .from(despatches)
          .where(and(eq(despatches.workspaceId, ws), eq(despatches.id, input.sourceId)));
        if (!despatch) throw notFound("Dispatch");
        assertDespatchFacility(access, despatch, "read", "Dispatch");
      }
    },
  );
}

function reviewed(document: Document, expectedRevision: number) {
  if (document.revision !== expectedRevision)
    throw invoiceConflict("The draft changed. Reload and review it.");
  if (document.status !== "draft") throw invoiceConflict("Only draft documents can be changed");
}

export async function editCustomerDocument(
  db: Database,
  ws: string,
  actorId: string,
  id: string,
  input: InvoiceEditInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return executeLedgerCommand(
    db,
    ws,
    actorId,
    "invoicing.edit",
    input,
    { id, ...input },
    async (tx) => {
      const document = await findCustomerDocument(tx, ws, id, access);
      reviewed(document, input.expectedRevision);
      if (document.kind !== "invoice")
        throw invoiceConflict("Discard a credit draft and choose the original lines again");
      assertDates(input.date, input.dueDate);
      let lines = document.lines;
      if (input.lines) {
        if (document.source !== "manual" || input.pricing)
          throw badRequest("Source quantities cannot be edited");
        lines = manualLines(input.lines);
      }
      if (input.pricing) {
        const prices = new Map(input.pricing.map((price) => [price.id, price]));
        if (
          prices.size !== input.pricing.length ||
          input.pricing.some(({ id }) => !lines.some((line) => line.id === id))
        )
          throw badRequest("Price each draft line at most once");
        lines = lines.map((line) => {
          const price = prices.get(line.id);
          if (!price) return line;
          if (line.priceLocked && Number(line.unitPrice) !== Number(price.unitPrice))
            throw badRequest("The unit price is fixed by its source record");
          return {
            ...line,
            pricePending: false,
            taxPending: false,
            taxRate: price.taxRate,
            unitPrice: line.priceLocked ? line.unitPrice : price.unitPrice,
          };
        });
      }
      const [saved] = await tx
        .update(documents)
        .set({
          date: input.date,
          dueDate: input.dueDate,
          issuer: { ...document.issuer, address: input.issuerAddress ?? document.issuer.address },
          ...total(lines, document.currency),
          revision: document.revision + 1,
        })
        .where(scope(ws, id))
        .returning();
      await record(tx, saved!, actorId, "edited", "");
      return { ...saved!, warnings: await warningsFor(tx, saved!, access) };
    },
    access.all
      ? undefined
      : async (tx) => {
          await findCustomerDocument(tx, ws, id, access);
        },
  );
}

export async function decideCustomerDocument(
  db: Database,
  ws: string,
  actorId: string,
  id: string,
  input: InvoiceDecisionInput,
  access: FacilityAccess = ALL_FACILITIES,
) {
  return executeLedgerCommand(
    db,
    ws,
    actorId,
    "invoicing.decision",
    input,
    { id, ...input },
    async (tx) => {
      const document = await findCustomerDocument(tx, ws, id, access);
      reviewed(document, input.expectedRevision);
      let changes: Partial<Document> = { status: "discarded" };
      const now = new Date();
      if (input.action === "issue") {
        await assertSecondApprover(tx, document, actorId);
        if (document.lines.some((line) => line.pricePending))
          throw badRequest("Review the price for each dispatch line");
        if (document.lines.some((line) => line.taxPending))
          throw badRequest("Choose the tax rate for each line drafted from a source, even if it is 0%");
        if (document.date > (await workspaceToday(tx, ws)))
          throw badRequest("The issue date cannot be in the future");
        if (Number(document.gross) <= 0)
          throw badRequest("The document needs a positive total before approval");
        await assertInvoiceSourcesCurrent(tx, ws, id, document.lines, document.currency);
        const [counter] = await tx
          .select({ serial: max(documents.serial) })
          .from(documents)
          .where(and(eq(documents.workspaceId, ws), eq(documents.kind, document.kind)));
        const serial = (counter?.serial ?? 0) + 1;
        const number = `${document.kind === "invoice" ? "INV" : "CN"}-${String(serial).padStart(6, "0")}`;
        changes = { status: "issued", serial, number, issuedAt: now };
      } else {
        await tx
          .update(claims)
          .set({ releasedAt: now })
          .where(and(eq(claims.workspaceId, ws), eq(claims.documentId, id)));
      }
      const [saved] = await tx
        .update(documents)
        .set({ ...changes, revision: document.revision + 1 })
        .where(scope(ws, id))
        .returning();
      await record(tx, saved!, actorId, input.action === "issue" ? "issued" : "discarded", input.reason);
      return { ...saved!, warnings: await warningsFor(tx, saved!, access) };
    },
    access.all
      ? undefined
      : async (tx) => {
          await findCustomerDocument(tx, ws, id, access);
        },
  );
}
