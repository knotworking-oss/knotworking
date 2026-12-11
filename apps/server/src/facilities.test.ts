import { newId } from "@knotworking/core";
import { addWorkspaceMember, workspaces } from "@knotworking/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAssistantToken } from "./services/api-tokens";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const ws = "/v1/workspaces/acme";
const root = "/facilities";
const day = "2026-01-01";

describe("facility reports", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let north: string;
  let south: string;
  let foreignSite: string;
  let foreignLocation: string;
  let locations: string[];
  let line: string;
  let itemId: string;
  let northLot: string;
  let localBatch: string;
  let recipeId: string;

  const req = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(ws + path, { method, cookie, json });
  const ok = async (response: ReturnType<TestCtx["req"]>, status = 200) => {
    const res = await response;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const assign = (kind: string, id: string, facilityId: string | null, cookie = owner) =>
    req("PUT", `${root}/assignments/${kind}/${id}`, { facilityId }, cookie);
  // Report grants became the member's facility scope (docs/plans/multi-site.md, section 7).
  const restrict = (facilities: string[]) =>
    req("PUT", `/members/${memberId}/facility-access`, {
      scope: "selected",
      facilities: facilities.map((facilityId) => ({ facilityId })),
    });
  const access = (module: string, level: string | null) =>
    req("PUT", `/members/${memberId}/module-access/${module}`, { level });
  const stock = (site: string) => `${root}/${site}/stock`;
  const plan = (site: string) => `${root}/${site}/production?from=${day}&to=${day}`;

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    const ada = await signIn(ctx, "ada@knotworking.dev");
    owner = ada.cookie;
    const marcus = await signIn(ctx, "marcus@knotworking.dev");
    member = marcus.cookie;
    memberId = (await ok(req("GET", "/members"))).members.find(
      (m: { email: string }) => m.email === "marcus@knotworking.dev",
    ).userId;

    // Every workspace has a primary facility from the start (MAIN, named after the workspace).
    const register = await ok(req("GET", root));
    expect(register.facilities).toEqual([
      expect.objectContaining({ code: "MAIN", status: "active", cap: "full" }),
    ]);
    expect(register.primaryFacilityId).toBe(register.facilities[0].id);
    const [other] = await ctx.handle.db
      .insert(workspaces)
      .values({ slug: "other", name: "Other" })
      .returning();
    const ownerId = (await ok(req("GET", "/members"))).members.find(
      (m: { email: string }) => m.email === "ada@knotworking.dev",
    ).userId;
    await addWorkspaceMember(ctx.handle.db, other!.id, ownerId, "owner");
    const otherPost = (path: string, json: object) =>
      ok(ctx.req(`/v1/workspaces/other${path}`, { method: "POST", cookie: owner, json }), 201);
    foreignSite = (await otherPost(root, { name: "Other", code: "other" })).id;
    foreignLocation = (await otherPost("/stock/locations", { name: "Other store" })).id;

    const flour = await ok(
      req("POST", "/items", { code: "FAC-FLR", name: "Flour", type: "ingredient", unit: "kg" }),
      201,
    );
    const bread = await ok(
      req("POST", "/items", { code: "FAC-BRD", name: "Bread", type: "finished", unit: "each" }),
      201,
    );
    itemId = flour.id;
    locations = await Promise.all(
      ["North store", "South store", "Legacy store", "North chiller"].map(
        async (name) => (await ok(req("POST", "/stock/locations", { name }), 201)).id,
      ),
    );
    const [northStore, southStore, legacyStore, northChiller] = locations;
    for (const [index, [locationId, quantity]] of [
      [northStore, 2],
      [southStore, 3],
      [legacyStore, 8],
      [northChiller, 1],
    ].entries()) {
      const receipt = await ok(
        req("POST", "/stock/receipts", {
          locationId,
          itemId,
          quantity,
          unit: "kg",
          receivedOn: day,
          lotCode: `FL-${index}`,
        }),
        201,
      );
      if (index === 0) northLot = receipt.id;
    }

    const recipe = await ok(
      req("POST", "/recipes", {
        code: "FAC-BREAD",
        name: "Bread",
        outputItemId: bread.id,
        draft: { yieldQuantity: 4, yieldUnit: "each", lines: [{ itemId, quantity: 1, unit: "kg" }] },
      }),
      201,
    );
    await ok(req("POST", `/recipes/${recipe.id}/draft/approve`));
    recipeId = recipe.id;
    line = (await ok(req("POST", "/production/lines", { name: "North oven" }), 201)).id;
    const createBatch = (code: string, lineId?: string, outputLocationId?: string) =>
      ok(
        req("POST", "/production/batches", {
          recipeId: recipe.id,
          batches: 1,
          plannedOn: day,
          batchCode: code,
          lineId,
          outputLocationId,
        }),
        201,
      );
    localBatch = (await createBatch("LOCAL", line, northStore)).id;
    await createBatch("MIXED", line, southStore);
    await createBatch("UNKNOWN-OUTPUT", line, legacyStore);
    await createBatch("NO-LINE", undefined, northStore);

    north = (await ok(req("POST", root, { code: "north", name: "North" }), 201)).id;
    south = (await ok(req("POST", root, { code: "south", name: "South" }), 201)).id;
    expect((await ok(req("GET", stock("all")))).rows[0].onHand).toBe("14000.0000");
    // Lines and batches start at the primary facility (MAIN) until assigned.
    expect((await ok(req("GET", plan("all")))).rows).toHaveLength(4);
    for (const site of [north, south]) {
      expect((await ok(req("GET", `${root}/${site}`))).status).toBe("active");
    }
    await ok(assign("stock", northStore!, north));
    await ok(assign("stock", southStore!, south));
    await ok(assign("stock", northChiller!, north));
    await ok(assign("production", line, north));

    for (const module of ["items", "recipes", "stock", "production"]) await ok(access(module, "read"));
  }, 60_000);

  afterAll(async () => {
    await ctx?.handle.close();
  });

  it("groups balances by facility and item, includes defaulted stock and keeps legacy operations usable", async () => {
    const result = await ok(req("GET", stock("all")));
    expect(result.rows).toEqual([
      expect.objectContaining({ facility: expect.objectContaining({ code: "MAIN" }), onHand: "8000.0000" }),
      expect.objectContaining({
        facility: expect.objectContaining({ id: north }),
        itemId,
        onHand: "3000.0000",
        unit: "g",
      }),
      expect.objectContaining({
        facility: expect.objectContaining({ id: south }),
        itemId,
        onHand: "3000.0000",
        unit: "g",
      }),
    ]);
    const { locations: configured } = await ok(req("GET", `${root}/assignments`));
    expect(configured.find((r: { id: string }) => r.id === locations[2]).facilityId).toBe(
      result.rows[0].facility.id,
    );
    expect((await req("GET", "/stock/levels", undefined, member)).status).toBe(200);
  });

  it("places each open plan at its batch's facility, which follows the batch's line", async () => {
    const northPlan = (await ok(req("GET", plan(north)))).rows;
    expect(northPlan.map((r: { code: string }) => r.code).sort()).toEqual([
      "LOCAL",
      "MIXED",
      "UNKNOWN-OUTPUT",
    ]);
    expect(northPlan).toContainEqual(
      expect.objectContaining({ id: localBatch, code: "LOCAL", plannedQuantity: 4, unit: "each" }),
    );
    expect((await ok(req("GET", plan(south)))).rows).toEqual([]);
    // NO-LINE has no line, so it stays at the primary facility.
    expect((await ok(req("GET", plan("all")))).rows).toHaveLength(4);
    expect((await req("GET", `${root}/all/production?from=${day}&to=2026-04-02`)).status).toBe(400);
  });

  it("follows the member's facility scope and module access, and consolidates only visible facilities", async () => {
    // Members start with every facility, so they see every report (they could already read the data).
    const everything = await ok(req("GET", root, undefined, member));
    expect(everything.facilities).toHaveLength(3);
    expect(everything.allFacilities).toBe(true);
    expect((await ok(req("GET", stock("all"), undefined, member))).rows).toHaveLength(3);
    await ok(restrict([]));
    expect((await ok(req("GET", root, undefined, member))).facilities).toEqual([]);
    expect((await req("GET", stock(north), undefined, member)).status).toBe(404);
    expect((await ok(req("GET", stock("all"), undefined, member))).rows).toEqual([]);
    await ok(restrict([north]));
    const visible = await req("GET", root, undefined, member);
    expect(visible.headers.get("cache-control")).toBe("private, no-store");
    expect((await visible.json()).facilities.map(({ id }: { id: string }) => id)).toEqual([north]);
    for (const id of [south, newId(), foreignSite]) {
      expect((await req("GET", stock(id), undefined, member)).status).toBe(404);
      expect((await req("GET", `${root}/${id}`, undefined, member)).status).toBe(404);
    }
    expect((await ok(req("GET", stock(north), undefined, member))).rows).toHaveLength(1);
    expect((await ok(req("GET", stock("all"), undefined, member))).rows).toEqual([
      expect.objectContaining({ facility: expect.objectContaining({ id: north }) }),
    ]);
    expect((await ok(req("GET", plan(north), undefined, member))).rows).toHaveLength(3);
    await ok(access("production", null));
    expect((await req("GET", plan(north), undefined, member)).status).toBe(403);
    await ok(restrict([]));
    expect((await req("GET", stock(north), undefined, member)).status).toBe(404);
  });

  it("rejects cross-workspace or unauthorized configuration and limits the register and assignments to their authorized callers", async () => {
    expect((await assign("stock", locations[0]!, foreignSite)).status).toBe(404);
    expect((await assign("stock", foreignLocation, north)).status).toBe(404);
    expect((await assign("production", line, south, member)).status).toBe(403);
    expect((await req("GET", `${root}/assignments`, undefined, member)).status).toBe(403);
    expect((await req("GET", stock(foreignSite))).status).toBe(404);
    expect((await req("POST", root, { code: " NORTH ", name: "Duplicate" })).status).toBe(409);
    expect((await req("PATCH", `${root}/${south}`, { code: "north", name: "Duplicate" })).status).toBe(409);

    const token = (
      await ok(
        ctx.req("/v1/me/api-tokens", {
          method: "POST",
          cookie: owner,
          json: { name: "Test", scope: "write" },
        }),
        201,
      )
    ).token;
    const assistant = await createAssistantToken(ctx.handle.db, memberId, "write");
    for (const credential of [token, assistant.token]) {
      const headers = { authorization: `Bearer ${credential}`, origin: "" };
      // Tokens read the register within their owner's scope; reports and assignments stay with people.
      expect((await ctx.req(ws + root, { headers })).status).toBe(200);
      for (const path of [stock(north), plan("all"), `${root}/assignments`]) {
        expect((await ctx.req(ws + path, { headers })).status).toBe(403);
      }
      expect(
        (
          await ctx.req(ws + root, {
            method: "POST",
            headers,
            json: { name: "Token attempt", code: "token" },
          })
        ).status,
      ).toBe(403);
    }

    // Register changes and reassignment notifications are distinct sync entities.
    const sync = await ok(req("GET", "/sync?after=0"));
    expect(
      sync.changes
        .filter((c: { entity: string }) => c.entity === "facility")
        .map((c: { entityId: string }) => c.entityId),
    ).toEqual(expect.arrayContaining([north, south]));
  });

  it("checks both ends of a transfer and filters balances for a lot shared by two outlets", async () => {
    await ok(access("stock", "manage"));
    await ok(restrict([north]));
    const transfer = {
      lotId: northLot,
      fromLocationId: locations[0],
      toLocationId: locations[1],
      quantity: 0.5,
      unit: "kg",
    };
    expect((await req("POST", "/stock/transfers", transfer, member)).status).toBe(404);
    const hidden = await ok(req("GET", `/stock/levels?facilityIds=${south}`, undefined, member));
    expect(hidden.levels).toEqual([]);
    const selectedLots = await ok(req("GET", `/stock/lots?facilityIds=${north}`));
    expect(
      selectedLots.lots.every((l: { balances: { locationId: string }[] }) =>
        l.balances.every((b) => b.locationId === locations[0] || b.locationId === locations[3]),
      ),
    ).toBe(true);
    const count = (locationId: string) =>
      req(
        "POST",
        "/stock/stocktakes",
        { counts: [{ locationId, lotId: northLot, countedQuantity: 2, unit: "kg" }] },
        member,
      );
    await ok(count(locations[0]!), 201);
    expect((await count(locations[1]!)).status).toBe(404);
    await ok(
      req("PUT", `/members/${memberId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: north }, { facilityId: south, cap: "read" }],
      }),
    );
    expect((await req("POST", "/stock/transfers", transfer, member)).status).toBe(403);
    await ok(restrict([north, south]));
    await ok(req("POST", "/stock/transfers", transfer, member), 201);
    await ok(restrict([north]));
    const lot = await ok(req("GET", `/stock/lots/${northLot}`, undefined, member));
    expect(lot.balances.map((r: { locationId: string }) => r.locationId)).toEqual([locations[0]]);
    expect(JSON.stringify(lot.movements)).not.toContain(locations[1]!);
    await ok(
      req("POST", "/stock/transfers", {
        ...transfer,
        fromLocationId: locations[1],
        toLocationId: locations[0],
      }),
      201,
    );
  });

  it("rechecks facility access before replaying a saved receipt", async () => {
    await ok(restrict([south]));
    const command = {
      commandId: newId(),
      locationId: locations[1],
      itemId,
      quantity: 1,
      unit: "kg",
      receivedOn: day,
      lotCode: "REPLAY",
    };
    const receipt = await ok(req("POST", "/stock/receipts", command, member), 201);
    await ok(restrict([north]));
    expect((await req("POST", "/stock/receipts", command, member)).status).toBe(404);
    await ok(restrict([south]));
    expect((await ok(req("POST", "/stock/receipts", command, member), 201)).id).toBe(receipt.id);
    await ok(
      req(
        "POST",
        `/stock/movements/${receipt.movements[0].id}/reverse`,
        { reason: "Remove test receipt" },
        member,
      ),
      201,
    );
  });
  it("creates a member's location at the one facility they can write at", async () => {
    await ok(
      req("PUT", `/members/${memberId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: north, cap: "read" }, { facilityId: south }],
      }),
    );
    const created = await ok(req("POST", "/stock/locations", { name: "Member store" }, member), 201);
    expect(created.facilityId).toBe(south);
    await ok(req("PATCH", `/stock/locations/${created.id}`, { status: "archived" }));
    await ok(restrict([north]));
  });

  it("leaves another facility's waste out of a restricted member's adjustment costs", async () => {
    // Costing reads need its source modules too.
    const costing = ["recipes", "production", "purchasing", "costing"];
    for (const module of costing) await ok(access(module, "read"));
    await ok(restrict([north]));
    // Waste is posted now, inside the default window (this month).
    const path = `/costing/adjustments?itemId=${itemId}`;
    const before = await ok(req("GET", path, undefined, member));
    const ownerBefore = await ok(req("GET", path));
    const receipt = await ok(
      req("POST", "/stock/receipts", {
        locationId: locations[1],
        itemId,
        quantity: 3,
        unit: "kg",
        receivedOn: day,
        lotCode: "SOUTH-WASTE",
      }),
      201,
    );
    await ok(
      req("POST", "/stock/waste", {
        lotId: receipt.id,
        locationId: locations[1],
        quantity: 3,
        unit: "kg",
        reason: "Dropped", // all of it, so later balance totals are unchanged
      }),
      201,
    );
    expect(await ok(req("GET", path))).not.toEqual(ownerBefore);
    expect(await ok(req("GET", path, undefined, member))).toEqual(before);
    for (const module of costing) await ok(access(module, null));
  });

  it("hides another facility's production, refuses writes there and consumes across facilities only with both", async () => {
    for (const module of ["items", "recipes"]) await ok(access(module, "read"));
    await ok(access("production", "manage"));
    await ok(access("stock", "manage"));
    const southLine = (
      await ok(req("POST", "/production/lines", { name: "South oven", facilityId: south }), 201)
    ).id;
    const batch = (code: string, lineId: string, outputLocationId: string, cookie = owner) =>
      req(
        "POST",
        "/production/batches",
        { recipeId, batches: 1, plannedOn: day, batchCode: code, lineId, outputLocationId },
        cookie,
      );
    const southBatch = (await ok(batch("SOUTH", southLine, locations[1]!), 201)).id;
    expect((await ok(req("GET", `/production/batches/${southBatch}`))).facilityId).toBe(south);
    const southLot = (
      await ok(
        req("POST", "/stock/receipts", {
          locationId: locations[1],
          itemId,
          quantity: 1,
          unit: "kg",
          receivedOn: day,
          lotCode: "SOUTH-FLOUR",
        }),
        201,
      )
    ).id;

    await ok(restrict([north]));
    const memberGet = async (path: string) => JSON.stringify(await ok(req("GET", path, undefined, member)));
    for (const path of [
      "/production/batches",
      "/production/lines",
      `/production/schedule?from=${day}&to=${day}`,
      `/production/batches?facilityIds=${south}`,
      "/sync?after=0",
    ]) {
      const body = await memberGet(path);
      expect(body, path).not.toContain(southBatch);
      expect(body, path).not.toContain(southLine);
    }
    expect(await memberGet("/production/batches")).toContain(localBatch);
    expect((await req("GET", `/production/batches/${southBatch}`, undefined, member)).status).toBe(404);
    expect((await req("POST", `/production/batches/${southBatch}/start`, {}, member)).status).toBe(404);
    expect((await req("PATCH", `/production/lines/${southLine}`, { name: "Mine" }, member)).status).toBe(404);
    expect((await batch("SNEAKY", southLine, locations[1]!, member)).status).toBe(404);
    expect(
      (await req("PATCH", `/production/batches/${localBatch}`, { lineId: southLine }, member)).status,
    ).toBe(404);

    // Read-only at South: visible, but not writable.
    await ok(
      req("PUT", `/members/${memberId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: north }, { facilityId: south, cap: "read" }],
      }),
    );
    await ok(req("GET", `/production/batches/${southBatch}`, undefined, member));
    expect((await req("POST", `/production/batches/${southBatch}/start`, {}, member)).status).toBe(403);

    // Consuming South's flour into a North batch needs write access at both facilities.
    await ok(req("POST", `/production/batches/${localBatch}/start`, {}, member));
    const consume = () =>
      req(
        "POST",
        `/production/batches/${localBatch}/consumption`,
        { lines: [{ lotId: southLot, locationId: locations[1], quantity: 1, unit: "kg" }] },
        member,
      );
    expect((await consume()).status).toBe(403);
    await ok(restrict([north]));
    expect((await consume()).status).toBe(404);
    await ok(restrict([north, south]));
    await ok(consume(), 201);

    await ok(req("POST", `/production/batches/${southBatch}/cancel`, { reason: "Test only" }));
    await ok(restrict([north]));
  });

  it("reflects a workspace transfer and then moves the remaining balance with the location", async () => {
    await ok(
      req("POST", "/stock/transfers", {
        lotId: northLot,
        fromLocationId: locations[0],
        toLocationId: locations[1],
        quantity: 1,
        unit: "kg",
      }),
      201,
    );
    expect((await ok(req("GET", stock(north)))).rows[0].onHand).toBe("2000.0000");
    expect((await ok(req("GET", stock(south)))).rows[0].onHand).toBe("4000.0000");
    expect((await assign("stock", locations[0]!, null)).status).toBe(400);
    await ok(assign("stock", locations[0]!, south));
    expect((await ok(req("GET", stock(north)))).rows[0].onHand).toBe("1000.0000");
    // Production lines always have a facility; moving one moves its batches.
    expect((await assign("production", line, null)).status).toBe(400);
    await ok(assign("production", line, south));
    expect((await ok(req("GET", plan(north)))).rows).toEqual([]);
    expect((await ok(req("GET", plan(south)))).rows).toHaveLength(3);
  });
});
