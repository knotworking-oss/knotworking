import {
  addDaysToIsoDate,
  contractCreateSchema,
  contractListSchema,
  contractNoticeDeadline,
  contractRenewSchema,
  contractStatus,
  contractTerminateSchema,
  contractUpdateSchema,
  newId,
  type ContractStoredStatus,
} from "@knotworking/core";
import type { Context, Hono } from "hono";

type Contract = Record<string, unknown> & {
  id: string;
  reference: string;
  title: string;
  status: ContractStoredStatus;
  startDate: string;
  endDate: string | null;
  noticePeriodDays: number | null;
  previousId: string | null;
  revision: number;
};

const err = (code: string, message: string) => ({ error: { code, message } });

/**
 * In-memory contract routes for the MCP tools: validation with the shared schemas, derived status,
 * revisions and renewals as in apps/server/src/services/contracts.ts (without the soft dependencies).
 */
export function mountFakeContracts(app: Hono, ws: string, today = "2026-11-12") {
  const prefix = `${ws}/contracts`;
  const rows: Contract[] = [];
  const view = (c: Contract) => ({
    ...c,
    status: contractStatus(c, today),
    recordStatus: c.status,
    noticeDeadline: contractNoticeDeadline(c),
    customer: null,
    supplier: null,
  });
  const find = (c: Context) => rows.find((r) => r.id === c.req.param("id"));
  const missing = (c: Context) => c.json(err("not_found", "Contract not found"), 404);
  const invalid = (c: Context, message: string) => c.json(err("invalid_input", message), 400);
  const conflict = (c: Context, message: string) => c.json(err("revision_conflict", message), 409);
  const insert = (fields: Record<string, unknown>) => {
    const id = newId();
    const row = {
      customerId: null,
      supplierId: null,
      partyName: null,
      ownerId: null,
      endDate: null,
      noticePeriodDays: null,
      previousId: null,
      ...fields,
      id,
      reference: `CT-${id.slice(-12).toUpperCase()}`,
      revision: 1,
    } as unknown as Contract;
    rows.push(row);
    return row;
  };

  app.get(prefix, (c) => {
    const query = contractListSchema.parse(c.req.query());
    const matches = rows.filter((r) => {
      const status = contractStatus(r, today);
      if (query.status === "current" && !["draft", "active"].includes(r.status)) return false;
      if (!["current", "all"].includes(query.status) && status !== query.status) return false;
      if (
        query.q &&
        !`${r.reference} ${r.title} ${r.partyName ?? ""}`.toLowerCase().includes(query.q.toLowerCase())
      )
        return false;
      if (query.expiringWithinDays !== undefined)
        return (
          r.status === "active" &&
          r.endDate !== null &&
          r.endDate >= today &&
          r.endDate <= addDaysToIsoDate(today, query.expiringWithinDays)
        );
      return true;
    });
    const page = matches.slice(query.offset, query.offset + query.limit);
    return c.json({
      contracts: page.map(view),
      nextOffset: matches.length > query.offset + query.limit ? query.offset + query.limit : null,
    });
  });
  app.post(prefix, async (c) => {
    const parsed = contractCreateSchema.safeParse(await c.req.json());
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { commandId: _command, ...fields } = parsed.data;
    return c.json(view(insert(fields)), 201);
  });
  app.get(`${prefix}/:id`, (c) => {
    const row = find(c);
    if (!row) return missing(c);
    const terms = rows.filter((r) => r.id === row.id || r.previousId === row.id || row.previousId === r.id);
    return c.json({ ...view(row), terms: terms.map(view) });
  });
  app.patch(`${prefix}/:id`, async (c) => {
    const row = find(c);
    if (!row) return missing(c);
    const parsed = contractUpdateSchema.safeParse(await c.req.json());
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { expectedRevision, ...fields } = parsed.data;
    if (expectedRevision !== row.revision) return conflict(c, "This contract changed");
    Object.assign(row, fields, { revision: row.revision + 1 });
    return c.json(view(row));
  });
  app.post(`${prefix}/:id/renew`, async (c) => {
    const row = find(c);
    if (!row) return missing(c);
    const parsed = contractRenewSchema.safeParse(await c.req.json());
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { commandId: _command, expectedRevision, startDate, ...fields } = parsed.data;
    if (expectedRevision !== row.revision) return conflict(c, "This contract changed");
    if (row.status !== "active" || !row.endDate)
      return c.json(err("contract_closed", "Only an active contract can be renewed"), 409);
    const next = insert({
      ...row,
      ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
      startDate: startDate ?? addDaysToIsoDate(row.endDate, 1),
      status: "active",
      previousId: row.id,
    });
    Object.assign(row, { status: "renewed", revision: row.revision + 1 });
    return c.json(view(next), 201);
  });
  app.post(`${prefix}/:id/terminate`, async (c) => {
    const row = find(c);
    if (!row) return missing(c);
    const parsed = contractTerminateSchema.safeParse(await c.req.json());
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (parsed.data.expectedRevision !== row.revision) return conflict(c, "This contract changed");
    Object.assign(row, {
      status: "terminated",
      terminatedOn: parsed.data.terminatedOn,
      terminationReason: parsed.data.reason,
      revision: row.revision + 1,
    });
    return c.json(view(row));
  });
  return { rows, today };
}
