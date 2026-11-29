import { randomUUID } from "node:crypto";
import { addDays, DEFAULT_TIME_ZONE, todayInZone } from "@knotworking/core";
import { stockMovements } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const today = todayInZone(DEFAULT_TIME_ZONE);
const date = addDays(today, -2);
const csv = (...rows: string[]) => ["external_id,sold_on,sku,quantity,revenue", ...rows].join("\n");

describe("reviewed retail records", () => {
  let ctx: TestCtx;
  let ada: string;
  let itemId: string;
  let locationId: string;
  let lotId: string;

  const call = (path: string, json?: unknown, method = json === undefined ? "GET" : "POST", cookie = ada) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
  async function response(result: ReturnType<typeof call>, status = 200) {
    const res = await result;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  }
  const receive = (lotCode: string, expiresOn: string) =>
    response(
      call("/stock/receipts", {
        itemId,
        locationId,
        lotCode,
        receivedOn: date,
        expiresOn,
        expiryType: "use_by",
        quantity: 10,
        unit: "each",
        reason: "Retail opening balance",
      }),
      201,
    );
  const balance = async () => (await response(call(`/stock/lots/${lotId}`))).balances[0].amount.base;
  async function command(path: string, input: unknown) {
    const preview = await response(call(`${path}/preview`, input));
    expect(preview.errors).toEqual([]);
    return { input, commandId: randomUUID(), review: preview.review };
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    itemId = (
      await response(
        call("/items", {
          code: "RETAIL-A",
          name: "Retail A",
          type: "finished",
          unit: "each",
          standardCost: 1.25,
        }),
        201,
      )
    ).id;
    locationId = (await response(call("/stock/locations", { name: "Retail counter" }), 201)).id;
    await receive("RETAIL-EXPIRED", addDays(today, -1));
    lotId = (await receive("RETAIL-LIVE", addDays(today, 7))).id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("reviews and reverses costed waste, with retries, immutable cost, and linked stock", async () => {
    const input = { kind: "waste", itemId, locationId, lotId, quantity: 2, unit: "each", reason: "Damaged" };
    const apply = await command("/waste", input);
    const uppercase = { ...apply, commandId: apply.commandId.toUpperCase() };
    expect(await balance()).toBe(10);
    const [record, replay] = await Promise.all([
      response(call("/waste/apply", uppercase), 201),
      response(call("/waste/apply", apply), 201),
    ]);
    expect(record.movementIds).toEqual(replay.movementIds);
    expect(record.review.lines[0]).toMatchObject({ unitCost: 1.25, cost: 2.5 });
    expect(await balance()).toBe(8);
    await response(call(`/items/${itemId}`, { standardCost: 2 }, "PATCH"));
    const [movement] = await ctx.handle.db
      .select({ reference: stockMovements.reference })
      .from(stockMovements)
      .where(eq(stockMovements.id, record.movementIds[0]));
    expect(movement?.reference).toBe(apply.commandId);
    // Retain protection for movements written by clients before command IDs were normalized.
    await ctx.handle.db
      .update(stockMovements)
      .set({ reference: uppercase.commandId })
      .where(eq(stockMovements.id, record.movementIds[0]));
    await response(call(`/stock/movements/${record.movementIds[0]}/reverse`, { reason: "Wrong route" }), 409);
    const corrected = await response(call(`/waste/${record.id}/reverse`, { reason: "Counted twice" }));
    const repeated = await response(call(`/waste/${record.id}/reverse`, { reason: "Counted twice" }));
    expect(corrected.reversalMovementIds).toEqual(repeated.reversalMovementIds);
    expect(corrected.review.lines[0].cost).toBe(2.5);
    expect(await balance()).toBe(10);
  });

  it("blocks invalid, expired and stale sales without partial stock or dedup writes", async () => {
    const start = { kind: "pos_import", source: "Till 1", locationId };
    const invalid = {
      ...start,
      csv: csv(`a,${today},retail-a,9,25`, `b,${today},bad-sku,1,4`, `c,${today},retail-a,2,6`),
    };
    const preview = await response(call("/pos-import/preview", invalid));
    expect(preview.errors).toEqual([
      { row: 3, message: expect.stringContaining("mapping") },
      { row: 4, message: expect.stringContaining("short by 1") },
    ]);
    await response(
      call("/pos-import/apply", { input: invalid, commandId: randomUUID(), review: preview.review }),
      409,
    );
    expect(await balance()).toBe(10);
    const input = {
      ...start,
      mapping: [{ sku: "till-alias", itemId }],
      csv: csv(`a,${today},till-alias,3,10`, `a,${today},TILL-ALIAS,3.0,10.00`),
    };
    const stale = await command("/pos-import", input);
    await response(call(`/items/${itemId}`, { standardCost: 1.5 }, "PATCH"));
    await response(call("/pos-import/apply", stale), 409);
    expect(await balance()).toBe(10);
    const current = await command("/pos-import", input);
    const applied = await response(call("/pos-import/apply", current), 201);
    expect(applied.movementIds).toHaveLength(1);
    expect(applied.totals).toEqual([
      expect.objectContaining({ revenue: 10, knownCost: 4.5, grossProfit: 5.5 }),
    ]);
    expect(await balance()).toBe(7);
    const trace = await response(call(`/production/lots/${lotId}/trace`));
    expect(trace.massBalance.soldAtTill.base).toBe(3);
    const recall = await response(call(`/quality/recall-tests/prefill?lotId=${lotId}&direction=both`));
    expect(recall).toMatchObject({ quantityExpected: 10, quantityTraced: 10 });
    const dedup = await response(call("/pos-import/preview", input));
    expect(dedup.lines.every((line: { duplicate: boolean }) => line.duplicate)).toBe(true);
    const changed = await response(
      call("/pos-import/preview", { ...input, csv: csv(`a,${today},till-alias,4,10`) }),
    );
    expect(changed.errors[0].message).toContain("different data");
    await response(call(`/pos-import/${applied.id}/reverse`, { reason: "Wrong export" }));
    expect(await balance()).toBe(10);
    expect((await response(call("/pos-import/preview", input))).lines[0].duplicate).toBe(true);
  });

  it("posts and reverses an absolute lot count and rejects a stale recount", async () => {
    const input = { kind: "count", lotId, locationId, quantity: 6, unit: "each", reason: "Shelf count" };
    const path = "/stock/retail-counts";
    const first = await command(path, input);
    const stale = await command(path, { ...input, quantity: 5 });
    const record = await response(call(`${path}/apply`, first), 201);
    expect(record.review.lines[0]).toMatchObject({ expected: 10, baseQuantity: 6 });
    expect(await balance()).toBe(6);
    await response(call(`${path}/apply`, stale), 409);
    await response(call(`${path}/${record.id}/reverse`, { reason: "Second count" }));
    expect(await balance()).toBe(10);
  });

  it("honours production and despatch holds exactly once across retail workflows", async () => {
    const output = await response(
      call("/items", {
        code: "RETAIL-OUTPUT",
        name: "Retail output",
        type: "finished",
        unit: "each",
      }),
      201,
    );
    const recipe = await response(
      call("/recipes", {
        code: "R-RETAIL",
        name: "Retail packaging",
        outputItemId: output.id,
        draft: { yieldQuantity: 1, yieldUnit: "each", lines: [{ itemId, quantity: 2, unit: "each" }] },
      }),
      201,
    );
    await response(call(`/recipes/${recipe.id}/draft/approve`, {}, "POST"));
    const batch = await response(
      call("/production/batches", { recipeId: recipe.id, plannedOn: today, batches: 1 }),
      201,
    );
    await response(
      call(`/production/batches/${batch.id}/reservations`, {
        lines: [{ lotId, locationId, quantity: 2, unit: "each" }],
      }),
      201,
    );
    const customer = await response(
      call("/customers", { name: "Retail test customer", code: "RETAIL-CUST", address: "1 Retail Road" }),
      201,
    );
    const draft = await response(
      call("/despatch", {
        customerId: customer.id,
        despatchedOn: today,
        lines: [{ lotId, locationId, quantity: 3, unit: "each" }],
      }),
      201,
    );
    await response(
      call(`/despatch/${draft.id}/allocate`, {
        commandId: randomUUID(),
        expectedUpdatedAt: draft.updatedAt,
        note: "Hold three units for despatch",
      }),
    );
    const sale = { kind: "pos_import", source: "Register", locationId };
    const available = await response(
      call("/pos-import/preview", { ...sale, csv: csv(`held,${today},RETAIL-A,5,10`) }),
    );
    expect(available.errors).toEqual([]);
    expect(available.lines[0].allocations).toEqual([expect.objectContaining({ lotId, quantity: 5 })]);
    const waste = await response(
      call("/waste/preview", {
        kind: "waste",
        itemId,
        locationId,
        lotId,
        quantity: 6,
        unit: "each",
        reason: "Spoilage",
      }),
    );
    expect(waste.errors[0].message).toContain("Only 5 each");
    const count = await response(
      call("/stock/retail-counts/preview", {
        kind: "count",
        lotId,
        locationId,
        quantity: 4,
        unit: "each",
        reason: "Shelf check",
      }),
    );
    expect(count.errors[0].message).toContain("Only 5 each");
    expect(await balance()).toBe(10);
  }, 45_000);

  it("returns CSV syntax errors with the source row and blocks cross-module stock writes", async () => {
    const bad = await response(
      call("/pos-import/preview", {
        kind: "pos_import",
        source: "Register",
        locationId,
        csv: csv('"open'),
      }),
    );
    expect(bad.errors).toEqual([{ row: 2, message: "Unclosed quoted CSV field" }]);
    const worker = await signIn(ctx, "marcus@knotworking.dev");
    for (const module of ["items", "waste", "pos_import"]) {
      await response(
        call(`/members/${worker.body.user.id}/module-access/${module}`, { level: "write" }, "PUT"),
      );
    }
    const standaloneWaste = { kind: "waste", itemId, quantity: 1, unit: "each", reason: "Kitchen" };
    await response(call("/waste/preview", standaloneWaste, "POST", worker.cookie));
    await response(
      call("/waste/preview", { ...standaloneWaste, locationId, lotId }, "POST", worker.cookie),
      403,
    );
    await response(
      call(
        "/pos-import/preview",
        {
          kind: "pos_import",
          source: "Register",
          csv: csv(`row,${today},RETAIL-A,1,5`),
        },
        "POST",
        worker.cookie,
      ),
      403,
    );
    const result = await response(call("/waste", undefined, "GET", worker.cookie));
    expect(result.records[0]).toMatchObject({
      movementIds: [],
      review: { locationId: null, lines: [expect.objectContaining({ allocations: [] })] },
    });
  }, 45_000);

  it("keeps till revenue and unknown costs when Stock is disabled", async () => {
    const standalone = await makeApp({ seed: true, activeModules: ["items", "pos_import", "waste"] });
    const cookie = (await signIn(standalone, "ada@knotworking.dev")).cookie;
    const req = (path: string, json?: unknown) =>
      standalone.req(`/v1/workspaces/acme${path}`, { cookie, method: json ? "POST" : "GET", json });
    try {
      await response(
        req("/items", { code: "RETAIL-B", name: "Retail B", type: "finished", unit: "each" }),
        201,
      );
      const input = { kind: "pos_import", source: "Standalone", csv: csv(`b,${today},retail-b,2,5`) };
      const preview = await response(req("/pos-import/preview", input));
      const result = await response(
        req("/pos-import/apply", { input, review: preview.review, commandId: randomUUID() }),
        201,
      );
      expect(result.movementIds).toEqual([]);
      expect(result.totals).toEqual([
        expect.objectContaining({ revenue: 5, unknownCost: true, grossProfit: null }),
      ]);
      const itemId = result.review.lines[0].itemId;
      const waste = {
        kind: "waste",
        itemId,
        quantity: 1,
        unit: "each",
        reason: "Spill",
        locationLabel: "Counter",
      };
      const review = await response(req("/waste/preview", waste));
      expect(review).toMatchObject({
        locationLabel: "Counter",
        lines: [expect.objectContaining({ cost: null })],
      });
      const applied = await response(
        req("/waste/apply", { input: waste, review: review.review, commandId: randomUUID() }),
        201,
      );
      expect(applied.movementIds).toEqual([]);
    } finally {
      await standalone.handle.close();
    }
  }, 60_000);
});
