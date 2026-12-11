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
      req("POST", "/routings/work-centres", {
        code: "PFA-WC",
        name: "Ovens",
        costPerHour: 10,
        facilityId: north,
      }),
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
      const { snapshot } = await ok(req("GET", `/demand/material-plan?to=${due}`, undefined, member));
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

  // The Neon re-review of #40: a restricted member's holds against other facilities' holds.
  describe("reserving and picking against holds the member can't see", () => {
    let northStore2: string;
    const ids = {} as Record<"a" | "b" | "c", { item: string; recipe: string; north: string; south: string }>;
    const lots = {} as Record<"split" | "bOne" | "bTwo" | "bSouth" | "c", string>;
    const receive = async (locationId: string, itemId: string, quantity: number, lotCode: string) =>
      (
        await ok(
          req("POST", "/stock/receipts", {
            locationId,
            itemId,
            quantity,
            unit: "kg",
            receivedOn: day,
            lotCode,
          }),
          201,
        )
      ).id as string;
    const transfer = (lotId: string, fromLocationId: string, toLocationId: string, quantity: number) =>
      ok(req("POST", "/stock/transfers", { lotId, fromLocationId, toLocationId, quantity, unit: "kg" }), 201);
    const reserve = (batchId: string, body: object, cookie = member) =>
      req("POST", `/production/batches/${batchId}/reservations`, body, cookie);
    type Hold = {
      id: string;
      lotId: string;
      locationId: string | null;
      status: string;
      held: { base: number };
    };
    const activeHolds = async (batchId: string) =>
      (await ok(req("GET", `/production/batches/${batchId}`))).reservations.filter(
        (r: Hold) => r.status === "active",
      ) as Hold[];

    beforeAll(async () => {
      northStore2 = (
        await ok(req("POST", "/stock/locations", { name: "PFA north two", facilityId: north }), 201)
      ).id;
      for (const key of ["a", "b", "c"] as const) {
        const code = `PFA-IT${key.toUpperCase()}`;
        const item = (
          await ok(req("POST", "/items", { code, name: code, type: "ingredient", unit: "kg" }), 201)
        ).id as string;
        const out = (
          await ok(
            req("POST", "/items", {
              code: `${code}-OUT`,
              name: `${code} out`,
              type: "finished",
              unit: "each",
            }),
            201,
          )
        ).id as string;
        const recipe = await ok(
          req("POST", "/recipes", {
            code: `${code}-R`,
            name: `${code} recipe`,
            outputItemId: out,
            draft: {
              yieldQuantity: 4,
              yieldUnit: "each",
              lines: [{ itemId: item, quantity: 1, unit: "kg" }],
            },
          }),
          201,
        );
        await ok(req("POST", `/recipes/${recipe.id}/draft/approve`));
        const batch = async (lineId: string, outputLocationId: string, side: string) =>
          (
            await ok(
              req("POST", "/production/batches", {
                recipeId: recipe.id,
                batches: 10,
                plannedOn: day,
                batchCode: `${code}-${side}`,
                lineId,
                outputLocationId,
              }),
              201,
            )
          ).id as string;
        ids[key] = {
          item,
          recipe: recipe.id,
          north: await batch(northLine, northStore, "N"),
          south: await batch(southLine, southStore, "S"),
        };
      }
      // A: one lot, 2 kg at each North store and 4 kg at South.
      lots.split = await receive(northStore, ids.a.item, 8, "PFA-SPLIT");
      await transfer(lots.split, northStore, northStore2, 2);
      await transfer(lots.split, northStore, southStore, 4);
      // B: a lot at each North store and one at South.
      lots.bOne = await receive(northStore, ids.b.item, 1, "PFA-BONE");
      lots.bTwo = await receive(northStore2, ids.b.item, 1, "PFA-BTWO");
      lots.bSouth = await receive(southStore, ids.b.item, 5, "PFA-BSOUTH");
      // C: one lot, 2 kg at North and 5 kg at South.
      lots.c = await receive(northStore, ids.c.item, 7, "PFA-CLOT");
      await transfer(lots.c, northStore, southStore, 5);
    }, 60_000);

    it("splits a lot's hold across the member's locations and counts the lot-wide holds they see", async () => {
      const lotLine = (quantity: number) => ({ lines: [{ lotId: lots.split, quantity, unit: "kg" }] });
      await ok(reserve(ids.a.north, lotLine(3)), 201);
      const split = await activeHolds(ids.a.north);
      expect(split.map((h) => h.locationId).sort()).toEqual([northStore, northStore2].sort());
      expect(split.reduce((t, h) => t + h.held.base, 0)).toBe(3000);

      // A lot-wide hold on North's batch comes off the 1 kg still free at North.
      await ok(reserve(ids.a.north, lotLine(0.5), owner), 201);
      const refused = await ok(reserve(ids.a.north, lotLine(0.8)), 409);
      expect(refused.error.code).toBe("insufficient_unreserved_stock");
      expect(refused.error.details.available.base).toBe(500);

      // South's lot-wide hold leaves 0.2 kg of the lot free: the refusal names no quantity.
      await ok(reserve(ids.a.south, lotLine(4.3), owner), 201);
      const hidden = await ok(reserve(ids.a.north, lotLine(0.4)), 409);
      expect(hidden.error.code).toBe("insufficient_unreserved_stock");
      expect(hidden.error.message).not.toMatch(/\d/);
      expect(hidden.error.details).toBeUndefined();
    });

    it("reserves by item at the locations picked from, capped by the lot's holds elsewhere", async () => {
      // Holds top up an existing hold at the same lot and location: compare totals per place.
      const byPlace = async () =>
        new Map((await activeHolds(ids.a.north)).map((h) => [`${h.lotId}:${h.locationId}`, h.held.base]));
      const before = await byPlace();
      const result = await ok(
        reserve(ids.a.north, { lines: [{ itemId: ids.a.item, quantity: 0.5, unit: "kg" }] }),
        201,
      );
      const after = await byPlace();
      const added = [...after].flatMap(([place, base]) =>
        base === before.get(place) ? [] : [[place, base - (before.get(place) ?? 0)]],
      );
      expect(added).toEqual([[`${lots.split}:${northStore2}`, 200]]);
      expect(result.shortfalls).toEqual([
        expect.objectContaining({ itemId: ids.a.item, shortfall: expect.objectContaining({ base: 300 }) }),
      ]);
    });

    it("reserves everything outstanding at the locations picked from", async () => {
      await ok(
        reserve(ids.b.south, { lines: [{ lotId: lots.bTwo, quantity: 0.6, unit: "kg" }] }, owner),
        201,
      );
      await ok(reserve(ids.b.north, { allOutstanding: true }), 201);
      const holds = (await activeHolds(ids.b.north)).map((h) => [h.lotId, h.locationId, h.held.base]);
      expect(holds.sort()).toEqual(
        [
          [lots.bOne, northStore, 1000],
          [lots.bTwo, northStore2, 400],
        ].sort(),
      );
    });

    it("picks and plans at North without South's hold at South", async () => {
      await ok(
        reserve(
          ids.c.south,
          { lines: [{ lotId: lots.c, locationId: southStore, quantity: 3, unit: "kg" }] },
          owner,
        ),
        201,
      );
      const pick = await ok(req("GET", `/production/batches/${ids.c.north}/pick`, undefined, member));
      const material = pick.materials.find((m: { item: { id: string } }) => m.item.id === ids.c.item);
      expect(material.allocated.base).toBe(2000);
      const plan = await ok(req("GET", `/production/requirements?from=${day}&to=${day}`, undefined, member));
      const need = plan.requirements.find((r: { item: { id: string } }) => r.item.id === ids.c.item);
      expect(need.available.base).toBe(2000);
    });

    it("exports costing CSVs for the member's facilities, and the journal only to every facility", async () => {
      await ok(
        req("POST", "/stock/waste", {
          lotId: lots.c,
          locationId: northStore,
          quantity: 0.1,
          unit: "kg",
          reason: "Spilled",
        }),
        201,
      );
      await ok(
        req("POST", "/stock/waste", {
          lotId: lots.bSouth,
          locationId: southStore,
          quantity: 0.1,
          unit: "kg",
          reason: "Spilled",
        }),
        201,
      );
      const csv = async (kind: string, cookie: string) => {
        const res = await req(
          "GET",
          `/costing/export.csv?kind=${kind}&from=${day}&to=${day}`,
          undefined,
          cookie,
        );
        const text = await res.text();
        expect(res.status, text).toBe(200);
        return text;
      };
      const valuation = await csv("valuation", member);
      expect(valuation).toContain("PFA-BONE");
      expect(valuation).not.toContain("PFA-BSOUTH");
      expect(await csv("valuation", owner)).toContain("PFA-BSOUTH");
      const adjustments = await csv("adjustments", member);
      expect(adjustments).toContain("PFA-ITC");
      expect(adjustments).not.toContain("PFA-ITB");
      expect(await csv("adjustments", owner)).toContain("PFA-ITB");
      const batches = await csv("batches", member);
      expect(batches).toContain("PFA-N,");
      expect(batches).not.toContain("PFA-S,");
      expect(await csv("batches", owner)).toContain("PFA-S,");
      const journal = await req(
        "GET",
        `/costing/export.csv?kind=journal&from=${day}&to=${day}`,
        undefined,
        member,
      );
      expect(journal.status).toBe(403);
      expect((await journal.json()).error.code).toBe("facility_scope_required");
      await csv("journal", owner);
    });
  });

  it("re-checks the facility inside the write's transaction", async () => {
    const line = await ok(
      req("POST", "/production/lines", { name: "Moveable oven", facilityId: north }),
      201,
    );
    const restricted = facilityAccessFromSnapshot(false, [{ id: north, cap: "full" }]);
    // The route checked the line at North (and remembered the check); the line moves to South
    // before the write takes the workspace lock.
    await ok(req("PUT", `/facilities/assignments/production/${line.id}`, { facilityId: south }));
    const write = withFacilityRechecks(workspaceId, restricted, async () => {
      recheckInTransaction({ lookup: lineFacilityOf, id: line.id, level: "write", what: "Line" });
      return updateLine(ctx.handle.db, workspaceId, ownerId, line.id, { name: "Moved oven" });
    });
    await expect(write).rejects.toMatchObject({ status: 404 });
    const [moved] = await ctx.handle.db
      .select({ name: productionLines.name })
      .from(productionLines)
      .where(eq(productionLines.id, line.id));
    expect(moved!.name).toBe("Moveable oven");
  });
});
