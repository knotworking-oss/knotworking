import {
  expenseClaimCreateSchema,
  expenseLineMoney,
  expenseLineWriteSchema,
  expenseRevisionSchema,
  newId,
  type ExpenseLineInput,
} from "@knotworking/core";
import type { Context, Hono } from "hono";

export function mountFakeExpenses(app: Hono, ws: string) {
  const path = `${ws}/expenses`;
  const category = { id: newId(), name: "Rail", taxRate: "0", accountCode: "travel" };
  const settings = { categories: [category], mileageRates: [] };
  const lines: (ExpenseLineInput & { id: string; claimId: string; amount: string; tax: string })[] = [];
  const claim = {
    id: newId(),
    revision: newId(),
    title: "Site visit",
    currency: "GBP",
    status: "draft" as "draft" | "submitted",
  };
  const missing = (c: Context) =>
    c.json({ error: { code: "not_found", message: "Expense claim not found" } }, 404);
  const invalid = (c: Context) =>
    c.json({ error: { code: "expense_invalid", message: "Invalid expense input" } }, 422);
  const stale = (c: Context) =>
    c.json({ error: { code: "expense_conflict", message: "The claim has changed" } }, 409);
  app.get(`${path}/settings`, (c) => c.json({ settings, revision: newId() }));
  app.get(`${path}/claims`, (c) => {
    const view = c.req.query("view") ?? "mine";
    const q = c.req.query("q")?.toLowerCase();
    const matches =
      !q ||
      claim.title.toLowerCase().includes(q) ||
      lines.some((line) => line.description.toLowerCase().includes(q));
    return c.json({
      claims:
        matches && (view === "mine" || (view === "queue" && claim.status === "submitted")) ? [claim] : [],
      nextCursor: null,
    });
  });
  app.get(`${path}/claims/:id`, (c) =>
    c.req.param("id") === claim.id ? c.json({ claim, lines }) : missing(c),
  );
  app.get(`${path}/reports`, (c) => c.json({ rows: [], nextOffset: null }));
  app.post(`${path}/claims`, async (c) => {
    const input = expenseClaimCreateSchema.safeParse(await c.req.json());
    if (!input.success) return invalid(c);
    Object.assign(claim, input.data, { status: "draft", id: newId(), revision: newId() });
    lines.length = 0;
    return c.json(claim, 201);
  });
  const save = async (c: Context, lineId?: string) => {
    if (c.req.param("id") !== claim.id) return missing(c);
    const input = expenseLineWriteSchema.safeParse(await c.req.json());
    if (!input.success) return invalid(c);
    if (claim.revision !== input.data.revision || claim.status !== "draft") return stale(c);
    const line = input.data.line;
    const amounts = expenseLineMoney(line, claim.currency, category.taxRate);
    if (line.categoryId !== category.id || !amounts) return invalid(c);
    const index = lines.findIndex((row) => row.id === lineId);
    if (lineId && index < 0) return missing(c);
    const row = { ...line, ...amounts, id: lineId ?? newId(), claimId: claim.id };
    lines.splice(index < 0 ? lines.length : index, index < 0 ? 0 : 1, row);
    claim.revision = newId();
    return c.json({ claim, line: row }, lineId ? 200 : 201);
  };
  app.post(`${path}/claims/:id/lines`, (c) => save(c));
  app.put(`${path}/claims/:id/lines/:lineId`, (c) => save(c, c.req.param("lineId")));
  app.post(`${path}/claims/:id/submit`, async (c) => {
    if (c.req.param("id") !== claim.id) return missing(c);
    const input = expenseRevisionSchema.safeParse(await c.req.json());
    if (!input.success || !lines.length) return invalid(c);
    if (input.data.revision !== claim.revision || claim.status !== "draft") return stale(c);
    claim.status = "submitted";
    claim.revision = newId();
    return c.json(claim);
  });
  return { claim, lines, category };
}
