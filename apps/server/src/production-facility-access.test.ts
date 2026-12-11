import { addWeeks, facilityAccessFromSnapshot, newId, weekStart } from "@knotworking/core";
import { productionLines, workspaces } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recheckInTransaction, withFacilityRechecks } from "./middleware/facility-recheck";
import { lineFacilityOf } from "./services/production-facilities";
import { updateLine } from "./services/production-lines";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/**
 * Production at two facilities, as a member restricted to North sees and changes it: reservations,
 * costing, job cards, material conversion, reserved-lot alerts and the in-transaction recheck
 * (the Neon review of #40).
 */
describe("production facility access", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let ownerId: string;
  let workspaceId: string;
  let north: string;
  let south: string;
  let northStore: string;
  let southStore: string;
  let northLine: string;
  let southLine: string;
  let flour: string;
  let recipeId: string;
  let lot: string;
  let northBatch: string;
  let southBatch: string;
  const day = new Date().toISOString().slice(0, 10);

  const req = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, cookie, json });
  const ok = async (response: ReturnType<typeof req>, status = 200) => {
    const res = await response;
    const body = res.status === 204 ? null : await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const restrict = (facilities: { facilityId: string; cap?: "read" | "full" }[]) =>
    ok(req("PUT", `/members/${memberId}/facility-access`, { scope: "selected", facilities }));
  const batchAt = async (lineId: string, outputLocationId: string, code: string) =>
    (
      await ok(
        req("POST", "/production/batches", {
          recipeId,
          batches: 10,
          plannedOn: day,
          batchCode: code,
          lineId,
          outputLocationId,
        }),
        201,
      )
    ).id as string;

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const { members } = await ok(req("GET", "/members"));
    memberId = members.find((m: { email: string }) => m.email === "marcus@knotworking.dev").userId;
    ownerId = members.find((m: { email: string }) => m.email === "ada@knotworking.dev").userId;
    const [workspace] = await ctx.handle.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.slug, "acme"));
    workspaceId = workspace!.id;
    north = (await ok(req("POST", "/facilities", { code: "north", name: "North" }), 201)).id;
    south = (await ok(req("POST", "/facilities", { code: "south", name: "South" }), 201)).id;
    const store = async (name: string, facilityId: string) =>
      (await ok(req("POST", "/stock/locations", { name, facilityId }), 201)).id as string;
    northStore = await store("PFA north", north);
    southStore = await store("PFA south", south);
    const line = async (name: string, facilityId: string) =>
      (await ok(req("POST", "/production/lines", { name, facilityId }), 201)).id as string;
    northLine = await line("PFA north oven", north);
    southLine = await line("PFA south oven", south);
    const item = async (code: string, type: string, unit: string) =>
      (await ok(req("POST", "/items", { code, name: code, type, unit }), 201)).id as string;
    flour = await item("PFA-FLOUR", "ingredient", "kg");
    const loaf = await item("PFA-LOAF", "finished", "each");
    const recipe = await ok(
      req("POST", "/recipes", {
        code: "PFA-LOAF",
        name: "Loaf",
        outputItemId: loaf,
        draft: { yieldQuantity: 4, yieldUnit: "each", lines: [{ itemId: flour, quantity: 1, unit: "kg" }] },
      }),
      201,
    );
    await ok(req("POST", `/recipes/${recipe.id}/draft/approve`));
    recipeId = recipe.id;
    // One lot at both facilities: 2 kg at North, 5 kg at South.
    lot = (
      await ok(
        req("POST", "/stock/receipts", {
          locationId: northStore,
          itemId: flour,
          quantity: 7,
          unit: "kg",
          receivedOn: day,
          lotCode: "PFA-LOT",
        }),
        201,
      )
    ).id;
    await ok(
      req("POST", "/stock/transfers", {
        lotId: lot,
        fromLocationId: northStore,
        toLocationId: southStore,
        quantity: 5,
        unit: "kg",
      }),
      201,
    );
    northBatch = await batchAt(northLine, northStore, "PFA-N");
    southBatch = await batchAt(southLine, southStore, "PFA-S");
    for (const module of [
      "items",
      "recipes",
      "stock",
      "food_items",
      "purchasing",
      "costing",
      "customers",
      "sales",
    ])
      await ok(req("PUT", `/members/${memberId}/module-access/${module}`, { level: "read" }));
    for (const module of ["production", "routings", "demand"])
      await ok(req("PUT", `/members/${memberId}/module-access/${module}`, { level: "manage" }));
    await ok(req("PUT", `/members/${memberId}/module-access/purchasing`, { level: "write" }));
    await restrict([{ facilityId: north }]);
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("reserves a lot only from stock at the member's facilities, naming no hidden quantity", async () => {
    const reserve = (quantity: number, cookie = member, extra: object = {}) =>
      req(
        "POST",
        `/production/batches/${northBatch}/reservations`,
        { lines: [{ lotId: lot, quantity, unit: "kg", ...extra }] },
        cookie,
      );
    const refused = await ok(reserve(4), 409);
    expect(refused.error.code).toBe("insufficient_unreserved_stock");
    expect(refused.error.details.available.base).toBe(2000);
    const held = await ok(reserve(1.5), 201);
    expect(held.reservations.filter((r: { status: string }) => r.status === "active")).toEqual([
      expect.objectContaining({ lotId: lot, locationId: northStore }),
    ]);

    // South's own hold, and one the owner keeps at South for North's batch.
    await ok(
      req("POST", `/production/batches/${southBatch}/reservations`, {
        lines: [{ lotId: lot, locationId: southStore, quantity: 3, unit: "kg" }],
      }),
      201,
    );
    const crossing = await ok(reserve(1, owner, { locationId: southStore }), 201);
    const crossingHold = crossing.reservations.find(
      (r: { locationId: string | null; status: string }) =>
        r.locationId === southStore && r.status === "active",
    );
    expect(
      (await req("PATCH", `/production/reservations/${crossingHold.id}`, { expiresOn: null }, member)).status,
    ).toBe(404);
    await ok(req("PATCH", `/production/reservations/${crossingHold.id}`, { expiresOn: null }));
    await ok(req("POST", `/production/reservations/${crossingHold.id}/release`, {}));

    // Availability and a scan count only holds at North.
    const availability = await ok(req("GET", `/production/availability?itemIds=${flour}`, undefined, member));
    expect(availability.items[0].reserved.base).toBe(1500);
    const scan = await ok(
      req("GET", `/production/batches/${northBatch}/scan?code=PFA-LOT`, undefined, member),
    );
    expect(scan.matches[0].reservedTotal).toBe(1500);
  });

  it("tells only people who can see the batch's facility about a reserved lot's problem", async () => {
    await ok(req("POST", `/stock/lots/${lot}/status`, { status: "quarantine", note: "Pest check" }));
    const { notifications } = await ok(req("GET", "/notifications?limit=50", undefined, member));
    const text = JSON.stringify(notifications);
    expect(text).toContain("PFA-N");
    expect(text).not.toContain("PFA-S");
    await ok(req("POST", `/stock/lots/${lot}/status`, { status: "available", note: "Cleared" }));
  });

  it("costs only batches at the member's facilities", async () => {
    for (const batch of [northBatch, southBatch]) {
      await ok(req("POST", `/production/batches/${batch}/start`, {}));
      await ok(req("POST", `/production/batches/${batch}/output`, { quantity: 4, unit: "each" }), 201);
      await ok(req("POST", `/production/batches/${batch}/complete`, {}));
    }
    const list = JSON.stringify(await ok(req("GET", "/costing/batches?status=all", undefined, member)));
    expect(list).toContain(northBatch);
    expect(list).not.toContain(southBatch);
    expect((await req("GET", `/costing/batches/${southBatch}`, undefined, member)).status).toBe(404);
    await ok(req("GET", `/costing/batches/${northBatch}`, undefined, member));
    const report = (cookie: string) =>
      ok(req("GET", `/costing/report?period=month&from=${day}&to=${day}`, undefined, cookie));
    const produced = (r: { rows: { produced: { base: number } }[] }) =>
      r.rows.reduce((t, row) => t + row.produced.base, 0);
    expect(produced(await report(owner))).toBe(8);
    expect(produced(await report(member))).toBe(4);
  });

  it("checks facilities when consuming on a job card", async () => {
    const centre = await ok(
      req("POST", "/routings/work-centres", { code: "PFA-WC", name: "Ovens", costPerHour: 10 }),
      201,
    );
    const routing = await ok(
      req("POST", "/routings", {
        code: "PFA-ROUTE",
        name: "Bake",
        recipeId,
        draft: { operations: [{ name: "Bake", workCentreId: centre.id, setupMinutes: 0, runMinutes: 5 }] },
      }),
      201,
    );
    await ok(req("POST", `/routings/${routing.id}/draft/approve`));
    const batch = await batchAt(northLine, northStore, "PFA-JC");
    await ok(req("POST", `/production/batches/${batch}/start`, {}));
    const { jobCards } = await ok(req("POST", `/routings/batches/${batch}/job-cards`), 201);
    const consume = (locationId: string) =>
      req(
        "POST",
        `/routings/job-cards/${jobCards[0].id}/consumption`,
        { lines: [{ lotId: lot, locationId, quantity: 0.5, unit: "kg" }] },
        member,
      );
    expect((await consume(southStore)).status).toBe(404);
    await ok(consume(northStore), 201);
  });

  it("converts a material plan's batch only at a facility the member can write at", async () => {
    const pie = await ok(
      req("POST", "/items", { code: "PFA-PIE", name: "Pie", type: "finished", unit: "each" }),
      201,
    );
    const pieRecipe = await ok(
      req("POST", "/recipes", {
        code: "PFA-PIE",
        name: "Pie",
        outputItemId: pie.id,
        draft: { yieldQuantity: 10, yieldUnit: "each", lines: [{ itemId: flour, quantity: 1, unit: "kg" }] },
      }),
      201,
    );
    await ok(req("POST", `/recipes/${pieRecipe.id}/draft/approve`));
    const due = addWeeks(weekStart(day), 2);
    await ok(req("PUT", "/demand/lines", { lines: [{ itemId: pie.id, period: due, quantity: 30 }] }));
    const convert = async (extra: object) => {
      const { snapshot } = await ok(req("GET", `/demand/material-plan?to=${due}`));
      return req(
        "POST",
        "/demand/material-conversions",
        {
          commandId: newId(),
          query: { to: due },
          snapshot,
          selections: [{ itemId: pie.id, action: "make", dueOn: due, requiredOn: due, ...extra }],
        },
        member,
      );
    };
    // A make names its line and output location: both need write access.
    for (const refused of [
      { lineId: southLine, locationId: northStore },
      { lineId: northLine, locationId: southStore },
    ]) {
      const res = await convert(refused);
      expect(res.status, await res.clone().text()).toBe(404);
    }
    const made = await ok(convert({ lineId: northLine, locationId: northStore }), 201);
    const batch = await ok(req("GET", `/production/batches/${made.conversions[0].destinationId}`));
    expect(batch.facilityId).toBe(north);
  });

  it("re-checks the facility inside the write's transaction", async () => {
    const restricted = facilityAccessFromSnapshot(false, [{ id: north, cap: "full" }]);
    // The route checked the line at North (and remembered the check); the line moves to South
    // before the write takes the workspace lock.
    await ok(req("PUT", `/facilities/assignments/production/${northLine}`, { facilityId: south }));
    const write = withFacilityRechecks(workspaceId, restricted, async () => {
      recheckInTransaction({ lookup: lineFacilityOf, id: northLine, level: "write", what: "Line" });
      return updateLine(ctx.handle.db, workspaceId, ownerId, northLine, { name: "Moved oven" });
    });
    await expect(write).rejects.toMatchObject({ status: 404 });
    const [line] = await ctx.handle.db
      .select({ name: productionLines.name })
      .from(productionLines)
      .where(eq(productionLines.id, northLine));
    expect(line!.name).toBe("PFA north oven");
  });
});
