import {
  currencyDigits,
  expenseLineMoney,
  newId,
  type ExpenseLineInput,
  type ExpenseSettings,
  type ExpenseStatus,
  type expenseClaimCreateSchema,
  type expenseClaimListSchema,
  type expenseReportSchema,
} from "@knotworking/core";
import {
  attachments,
  customers,
  expenseClaims as claims,
  expenseLines as lines,
  expenseSettings as settings,
  lockWorkspaceLog,
  projects,
  recordChanges,
  users,
  type Database,
  type Executor,
  type Transaction,
} from "@knotworking/db";
import { and, asc, desc, eq, getTableColumns, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { ApiError, notFound } from "../errors";
import { audience, insertNotifications, memberAccess, type NotifiedCallback } from "./notifications";

type Claim = typeof claims.$inferSelect;
export interface ExpenseViewer {
  id: string;
  canManage: boolean;
}
type List = z.output<typeof expenseClaimListSchema>;
const claimKey = (workspaceId: string, id: string) =>
  and(eq(claims.workspaceId, workspaceId), eq(claims.id, id), isNull(claims.deletedAt));
const lineScope = (workspaceId: string, claimId: string) =>
  and(eq(lines.workspaceId, workspaceId), eq(lines.claimId, claimId), isNull(lines.deletedAt));
const signedOff = ["approved", "paid"] as const;
const conflict = (message: string) => new ApiError(409, "expense_conflict", message);
const invalid = (message: string) => new ApiError(422, "expense_invalid", message);

export const expenseVisibility = (viewer: ExpenseViewer) =>
  viewer.canManage
    ? or(eq(claims.claimantId, viewer.id), ne(claims.status, "draft"))
    : eq(claims.claimantId, viewer.id);

const total = sql<string>`coalesce((
  select sum(${lines.amount} + ${lines.tax})
  from ${lines}
  where ${lines.workspaceId} = ${claims.workspaceId} and ${lines.claimId} = ${claims.id}
    and ${lines.deletedAt} is null
), 0)::text`;
const claimSummary = { ...getTableColumns(claims), claimantName: users.name, gross: total };

export async function readExpenseSettings(db: Executor, workspaceId: string) {
  const [row] = await db.select().from(settings).where(eq(settings.workspaceId, workspaceId));
  return row
    ? { revision: row.revision, settings: row.settings }
    : { revision: null, settings: { categories: [], mileageRates: [] } as ExpenseSettings };
}

export async function saveExpenseSettings(
  db: Database,
  workspaceId: string,
  actorId: string,
  revision: string | null,
  next: ExpenseSettings,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const current = await readExpenseSettings(tx, workspaceId);
    if (current.revision !== revision) throw conflict("Expense settings have changed. Reload and try again.");
    const row = { workspaceId, revision: newId(), settings: next };
    await tx.insert(settings).values(row).onConflictDoUpdate({ target: settings.workspaceId, set: row });
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "expense_settings", entityId: workspaceId, action: "upsert" },
    ]);
    return { revision: row.revision, settings: row.settings };
  });
}

export async function getExpenseClaim(db: Executor, workspaceId: string, viewer: ExpenseViewer, id: string) {
  const [claim] = await db
    .select(claimSummary)
    .from(claims)
    .innerJoin(users, eq(users.id, claims.claimantId))
    .where(and(claimKey(workspaceId, id), expenseVisibility(viewer)));
  if (!claim) throw notFound("Expense claim");
  const rows = await readExpenseLines(db, workspaceId, id);
  return { claim, lines: rows };
}

export function readExpenseLines(db: Executor, workspaceId: string, id: string) {
  return db
    .select()
    .from(lines)
    .where(lineScope(workspaceId, id))
    .orderBy(lines.date, lines.createdAt, lines.id);
}

export async function listExpenseClaims(
  db: Executor,
  workspaceId: string,
  viewer: ExpenseViewer,
  input: List,
) {
  const { view, before, q } = input;
  const scope = and(
    eq(claims.workspaceId, workspaceId),
    isNull(claims.deletedAt),
    expenseVisibility(viewer),
    view === "mine" ? eq(claims.claimantId, viewer.id) : undefined,
    view === "queue" ? eq(claims.status, "submitted") : undefined,
    view === "reviewed" ? inArray(claims.status, ["approved", "rejected", "paid"]) : undefined,
    view === "approved" ? eq(claims.status, "approved") : undefined,
  );
  let cursor;
  if (before) {
    const [previous] = await db
      .select({ id: claims.id, createdAt: sql<string>`${claims.createdAt}::text` })
      .from(claims)
      .where(and(claimKey(workspaceId, before), expenseVisibility(viewer)));
    if (!previous) throw notFound("Expense claim");
    cursor = sql`(${claims.createdAt}, ${claims.id}) < (${previous.createdAt}::timestamptz, ${previous.id}::uuid)`;
  }
  const phrase = q ? `%${q.replace(/[!%_]/g, (c) => `!${c}`)}%` : undefined;
  const rows = await db
    .select(claimSummary)
    .from(claims)
    .innerJoin(users, eq(users.id, claims.claimantId))
    .where(
      and(
        scope,
        cursor,
        phrase
          ? sql`(
      ${claims.title} ilike ${phrase} escape '!' or exists (
        select 1 from ${lines} where ${lines.workspaceId} = ${claims.workspaceId}
          and ${lines.claimId} = ${claims.id} and ${lines.deletedAt} is null
          and ${lines.description} ilike ${phrase} escape '!'
      )
    )`
          : undefined,
      ),
    )
    .orderBy(desc(claims.createdAt), desc(claims.id))
    .limit(51);
  return { claims: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49]!.id : null };
}

export function expenseClaimChange(claim: Pick<Claim, "id" | "claimantId" | "status">) {
  return {
    entity: "expense_claim",
    entityId: claim.id,
    action: "upsert",
    data: { claimantId: claim.claimantId, status: claim.status },
  } as const;
}

export async function createExpenseClaim(
  db: Database,
  workspaceId: string,
  claimantId: string,
  input: z.output<typeof expenseClaimCreateSchema>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [claim] = await tx
      .insert(claims)
      .values({ ...input, claimantId, workspaceId, revision: newId() })
      .returning();
    await recordChanges(tx, workspaceId, claimantId, [expenseClaimChange(claim!)]);
    return claim!;
  });
}

async function forWrite(
  tx: Transaction,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  status: ExpenseStatus,
) {
  await lockWorkspaceLog(tx, workspaceId);
  const [claim] = await tx
    .select()
    .from(claims)
    .where(and(claimKey(workspaceId, id), expenseVisibility(viewer)));
  if (!claim) throw notFound("Expense claim");
  if (status === "draft" && claim.claimantId !== viewer.id) throw notFound("Expense claim");
  if (claim.status !== status) throw conflict(`The claim must be ${status} for this action.`);
  if (claim.revision !== revision) throw conflict("The claim has changed. Reload and try again.");
  return claim;
}

async function updateClaim(
  tx: Transaction,
  claim: Claim,
  actor: string,
  patch: Partial<typeof claims.$inferInsert> = {},
) {
  const [row] = await tx
    .update(claims)
    .set({ ...patch, revision: newId() })
    .where(eq(claims.id, claim.id))
    .returning();
  await recordChanges(tx, claim.workspaceId, actor, [expenseClaimChange(row!)]);
  return row!;
}

export function renameExpenseClaim(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  title: string,
) {
  return db.transaction(async (tx) =>
    updateClaim(tx, await forWrite(tx, workspaceId, viewer, id, revision, "draft"), viewer.id, { title }),
  );
}

export async function saveExpenseLine(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  input: ExpenseLineInput,
  lineId?: string,
) {
  return db.transaction(async (tx) => {
    const claim = await forWrite(tx, workspaceId, viewer, id, revision, "draft");
    const existing = lineId
      ? (
          await tx
            .select()
            .from(lines)
            .where(and(lineScope(workspaceId, id), eq(lines.id, lineId)))
        )[0]
      : undefined;
    if (lineId && !existing) throw notFound("Expense line");
    if (!lineId) {
      const [row] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(lines)
        .where(lineScope(workspaceId, id));
      if (row!.count >= 100) throw invalid("A claim can contain up to 100 lines.");
    }
    if (input.projectId) {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.id, input.projectId),
            eq(projects.workspaceId, workspaceId),
            isNull(projects.deletedAt),
          ),
        );
      if (!project) throw notFound("Project");
    }
    if (input.customerId) {
      const [customer] = await tx
        .select({ id: customers.id })
        .from(customers)
        .where(
          and(
            eq(customers.id, input.customerId),
            eq(customers.workspaceId, workspaceId),
            isNull(customers.deletedAt),
          ),
        );
      if (!customer) throw notFound("Customer");
    }
    const { settings } = await readExpenseSettings(tx, workspaceId);
    const category = settings.categories.find((entry) => entry.id === input.categoryId);
    if (!category) throw invalid("Choose an expense category from workspace settings.");
    const rate =
      input.kind === "mileage"
        ? settings.mileageRates.find(
            (entry) => entry.vehicle === input.vehicle && entry.currency === claim.currency,
          )
        : undefined;
    if (input.kind === "mileage" && !rate)
      throw invalid(`Choose a vehicle with a mileage rate in ${claim.currency}.`);
    const money = expenseLineMoney(input, claim.currency, category.taxRate, rate?.rate);
    if (!money)
      throw invalid(
        `Enter a positive amount and tax with up to ${currencyDigits(claim.currency)} decimal places in ${claim.currency}.`,
      );
    const values = {
      workspaceId,
      claimId: id,
      date: input.date,
      description: input.description,
      kind: input.kind,
      categoryId: category.id,
      categoryName: category.name,
      taxRate: category.taxRate,
      accountCode: category.accountCode,
      projectId: input.projectId === undefined ? (existing?.projectId ?? null) : input.projectId,
      customerId: input.customerId === undefined ? (existing?.customerId ?? null) : input.customerId,
      vehicle: rate?.vehicle ?? null,
      distance: input.kind === "mileage" ? input.distance : null,
      mileageRate: rate?.rate ?? null,
      mileageUnit: rate?.unit ?? null,
      ...money,
    };
    const [line] = lineId
      ? await tx.update(lines).set(values).where(eq(lines.id, lineId)).returning()
      : await tx.insert(lines).values(values).returning();
    return { line: line!, claim: await updateClaim(tx, claim, viewer.id) };
  });
}

export function removeExpenseLine(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  lineId: string,
) {
  return db.transaction(async (tx) => {
    const claim = await forWrite(tx, workspaceId, viewer, id, revision, "draft");
    const [file] = await tx
      .select({ id: attachments.id })
      .from(attachments)
      .where(
        and(
          eq(attachments.workspaceId, workspaceId),
          eq(attachments.entityType, "expense_line"),
          eq(attachments.entityId, lineId),
          isNull(attachments.deletedAt),
        ),
      )
      .limit(1);
    if (file) throw conflict("Remove this line's receipts before deleting the line.");
    const [removed] = await tx
      .update(lines)
      .set({ deletedAt: new Date() })
      .where(and(lineScope(workspaceId, id), eq(lines.id, lineId)))
      .returning({ id: lines.id });
    if (!removed) throw notFound("Expense line");
    return updateClaim(tx, claim, viewer.id);
  });
}

export async function submitExpenseClaim(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  notify: NotifiedCallback,
) {
  const result = await db.transaction(async (tx) => {
    const current = await forWrite(tx, workspaceId, viewer, id, revision, "draft");
    const [line] = await tx.select({ id: lines.id }).from(lines).where(lineScope(workspaceId, id)).limit(1);
    if (!line) throw invalid("Add at least one line before submitting the claim.");
    const claim = await updateClaim(tx, current, viewer.id, { status: "submitted", submittedAt: new Date() });
    const managers = audience(await memberAccess(tx, workspaceId), "expenses", "manage").filter(
      (userId) => userId !== viewer.id,
    );
    const created = await insertNotifications(
      tx,
      workspaceId,
      viewer.id,
      managers.map((userId) => ({
        userId,
        module: "expenses",
        type: "expense_claim_submitted",
        data: { subjectId: id, title: claim.title },
      })),
    );
    return { claim, created };
  });
  notify(result.created);
  return result.claim;
}

export async function reviewExpenseClaim(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  decision:
    { revision: string; decision: "approved" } | { revision: string; decision: "rejected"; reason: string },
  reviewedOn: string,
  notify: NotifiedCallback,
) {
  const result = await db.transaction(async (tx) => {
    const current = await forWrite(tx, workspaceId, viewer, id, decision.revision, "submitted");
    if (current.claimantId === viewer.id)
      throw new ApiError(403, "expense_self_review", "A different manager must review this claim.");
    const claim = await updateClaim(tx, current, viewer.id, {
      status: decision.decision,
      reviewedAt: new Date(),
      reviewedOn,
      reviewedBy: viewer.id,
      rejectionReason: decision.decision === "rejected" ? decision.reason : null,
    });
    const created = await insertNotifications(tx, workspaceId, viewer.id, [
      {
        userId: claim.claimantId,
        module: "expenses",
        type: decision.decision === "approved" ? "expense_claim_approved" : "expense_claim_rejected",
        data: { subjectId: id, title: claim.title },
      },
    ]);
    return { claim, created };
  });
  notify(result.created);
  return result.claim;
}

export function payExpenseClaim(
  db: Database,
  workspaceId: string,
  viewer: ExpenseViewer,
  id: string,
  revision: string,
  paymentReference: string,
) {
  return db.transaction(async (tx) =>
    updateClaim(tx, await forWrite(tx, workspaceId, viewer, id, revision, "approved"), viewer.id, {
      status: "paid",
      paidAt: new Date(),
      paidBy: viewer.id,
      paymentReference,
    }),
  );
}

export async function expenseReport(
  db: Executor,
  workspaceId: string,
  input: z.output<typeof expenseReportSchema>,
) {
  const group = {
    person: { key: sql<string>`${claims.claimantId}::text`, label: sql<string>`max(${users.name})` },
    category: { key: sql<string>`${lines.categoryId}::text`, label: sql<string>`max(${lines.categoryName})` },
    month: {
      key: sql<string>`to_char(${lines.date}, 'YYYY-MM')`,
      label: sql<string>`to_char(${lines.date}, 'YYYY-MM')`,
    },
  }[input.group];
  const rows = await db
    .select({
      key: group.key,
      label: group.label,
      currency: claims.currency,
      net: sql<string>`sum(${lines.amount})::text`,
      tax: sql<string>`sum(${lines.tax})::text`,
      gross: sql<string>`sum(${lines.amount} + ${lines.tax})::text`,
      lines: sql<number>`count(*)::int`,
    })
    .from(lines)
    .innerJoin(claims, and(eq(claims.workspaceId, lines.workspaceId), eq(claims.id, lines.claimId)))
    .innerJoin(users, eq(users.id, claims.claimantId))
    .where(
      and(
        eq(lines.workspaceId, workspaceId),
        isNull(lines.deletedAt),
        isNull(claims.deletedAt),
        inArray(claims.status, signedOff),
        input.from ? gte(lines.date, input.from) : undefined,
        input.to ? lte(lines.date, input.to) : undefined,
      ),
    )
    .groupBy(group.key, claims.currency)
    .orderBy(asc(group.label), asc(group.key), asc(claims.currency))
    .limit(51)
    .offset(input.offset);
  return { rows: rows.slice(0, 50), nextOffset: rows.length > 50 ? input.offset + 50 : null };
}

/** Receipt access follows the parent claim on every attachment route, including signed links. */
export async function findExpenseReceiptClaim(db: Executor, workspaceId: string, lineId: string) {
  const [claim] = await db
    .select({ id: claims.id, claimantId: claims.claimantId, status: claims.status })
    .from(lines)
    .innerJoin(claims, and(eq(claims.workspaceId, lines.workspaceId), eq(claims.id, lines.claimId)))
    .where(
      and(
        eq(lines.workspaceId, workspaceId),
        eq(lines.id, lineId),
        isNull(lines.deletedAt),
        isNull(claims.deletedAt),
      ),
    );
  return claim ?? null;
}

export async function assertExpenseReceiptRead(
  db: Executor,
  workspaceId: string,
  lineId: string,
  viewer: ExpenseViewer,
) {
  const claim = await findExpenseReceiptClaim(db, workspaceId, lineId);
  if (!claim || (claim.claimantId !== viewer.id && (!viewer.canManage || claim.status === "draft")))
    throw notFound("Expense line");
  return claim;
}

export async function expenseReceiptForWrite(
  tx: Transaction,
  workspaceId: string,
  lineId: string,
  actorId: string,
  canManage = false,
) {
  await lockWorkspaceLog(tx, workspaceId);
  const claim = await assertExpenseReceiptRead(tx, workspaceId, lineId, { id: actorId, canManage });
  if (claim.status !== "draft")
    throw new ApiError(409, "attachment_locked", "Receipts are frozen after the claim is submitted.");
  return claim;
}
