import { addDays, addWeeks, DEFAULT_TIME_ZONE, newId, todayInZone, weekStart } from "@knotworking/core";
import { syncChanges } from "@knotworking/db";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/**
 * Multi-site Phase 2 (Demand facility labels & planning selection):
 * - Demand lines may carry an optional facility label without restricting row visibility or
 *   stamping `/sync`; invisible facility ids are masked to `null` (same convention as team labels).
 * - Existing unlabelled demand lines stay valid and coexist with labelled lines.
 * - Facility selection (`facilityIds`) filters demand views, material planning, conversions,
 *   coverage/capacity, plan-from-demand, material requirements and purchase suggestions without
 *   ever widening access to stock, batches or purchasing.
 */
const WS = "/v1/workspaces/acme";

describe("demand facility labels and planning selection", () => {
  let ctx: TestCtx;
  let owner: string;
  let restricted: string;
  let restrictedId: string;
  let north: string;
  let south: string;
  let archivedFac: string;
  let northLoc: string;
  let southLoc: string;
  let northLine: string;
  let southLine: string;
  let supplierId: string;
  let cakeId: string;
  let flourId: string;
  let recipeId: string;
  let today: string;
  let nextWeek: string;
  let week2: string;

  const req = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(`${WS}${path}`, { method, json, cookie });
  const ok = async (method: string, path: string, json?: unknown, status = 200, cookie = owner) => {
    const res = await req(method, path, json, cookie);
    const body = await res.json();
    expect(res.status, `${method} ${path}: ${JSON.stringify(body)}`).toBe(status);
    return body;
  };
  const grantModules = async (userId: string, level: "read" | "write" = "write") => {
    for (const module of [
      "items",
      "customers",
      "recipes",
      "stock",
      "sales",
      "demand",
      "production",
      "purchasing",
    ]) {
      await ok("PUT", `/members/${userId}/module-access/${module}`, { level });
    }
  };
  const restrictNorth = (cap: "full" | "read" = "full") =>
    ok("PUT", `/members/${restrictedId}/facility-access`, {
      scope: "selected",
      facilities: [{ facilityId: north, cap }],
    });

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    restricted = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    today = todayInZone(DEFAULT_TIME_ZONE);
    nextWeek = addWeeks(weekStart(today), 1);
    week2 = addWeeks(weekStart(today), 2);

    const boot = await ok("GET", "/bootstrap");
    restrictedId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    await grantModules(restrictedId, "write");

    north = (await ok("POST", "/facilities", { code: "NORTH", name: "North Bakery" }, 201)).id;
    south = (await ok("POST", "/facilities", { code: "SOUTH", name: "South Bakery" }, 201)).id;
    archivedFac = (await ok("POST", "/facilities", { code: "OLD", name: "Old Site" }, 201)).id;
    await restrictNorth("full");

    northLoc = (await ok("POST", "/stock/locations", { name: "North Store", facilityId: north }, 201)).id;
    southLoc = (await ok("POST", "/stock/locations", { name: "South Store", facilityId: south }, 201)).id;

    cakeId = (
      await ok(
        "POST",
        "/items",
        { code: "DFL-CAKE", name: "Label Cake", type: "finished", unit: "each" },
        201,
      )
    ).id;
    flourId = (
      await ok(
        "POST",
        "/items",
        { code: "DFL-FLR", name: "Label Flour", type: "ingredient", unit: "kg" },
        201,
      )
    ).id;

    recipeId = (
      await ok(
        "POST",
        "/recipes",
        {
          code: "DFL-R1",
          name: "Label Cake Recipe",
          outputItemId: cakeId,
          draft: {
            yieldQuantity: 10,
            yieldUnit: "each",
            lines: [{ itemId: flourId, quantity: 2, unit: "kg" }],
          },
        },
        201,
      )
    ).id;
    await ok("POST", `/recipes/${recipeId}/draft/approve`);

    northLine = (
      await ok("POST", "/production/lines", { name: "North Oven", hoursPerDay: 8, facilityId: north }, 201)
    ).id;
    southLine = (
      await ok("POST", "/production/lines", { name: "South Oven", hoursPerDay: 8, facilityId: south }, 201)
    ).id;
    await ok("PUT", `/production/lines/${northLine}/recipes/${recipeId}`, { rate: 10, unit: "each" });
    await ok("PUT", `/production/lines/${southLine}/recipes/${recipeId}`, { rate: 10, unit: "each" });

    supplierId = (await ok("POST", "/suppliers", { name: "Label Mill" }, 201)).id;
    await ok("POST", `/suppliers/${supplierId}/approval`, { status: "approved" });
    await ok("PATCH", `/items/${flourId}`, { suppliers: [{ supplierId, preferred: true }] });
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  describe("unscoped label visibility, validation and CSV import", () => {
    it("coexists unlabelled and per-facility lines, stays unstamped in sync, and hides invisible facility refs", async () => {
      const bootBefore = await ok("GET", "/bootstrap", undefined, 200, restricted);
      const cursor = bootBefore.cursor as string;

      // Owner sets unlabelled (5), North (10), and South (30) for the same product, week and customer.
      const set = await ok("PUT", "/demand/lines", {
        lines: [
          { itemId: cakeId, period: nextWeek, quantity: 5, customer: "Retail" },
          { itemId: cakeId, period: nextWeek, quantity: 10, customer: "Retail", facilityId: north },
          { itemId: cakeId, period: nextWeek, quantity: 30, customer: "Retail", facilityId: south },
        ],
      });
      expect(set).toMatchObject({ created: 3, updated: 0, removed: 0, unchanged: 0 });
      const [unlabelledLine, northLineRow, southLineRow] = set.lines.map((r: any) => r.line);
      expect(unlabelledLine.facilityId).toBeNull();
      expect(northLineRow.facilityId).toBe(north);
      expect(southLineRow.facilityId).toBe(south);

      // Sync rows for demand_line are NEVER stamped with facility_id.
      const changesInDb = await ctx.handle.db
        .select({ entityId: syncChanges.entityId, facilityId: syncChanges.facilityId })
        .from(syncChanges)
        .where(and(eq(syncChanges.entity, "demand_line"), eq(syncChanges.entityId, southLineRow.id)))
        .orderBy(desc(syncChanges.id))
        .limit(1);
      expect(changesInDb[0]?.facilityId).toBeNull();

      // Restricted (North-only) member sees ALL 3 lines (label never restricts visibility),
      // with South's facilityId masked to null in lines, history and /sync.
      const allForRestricted = await ok(
        "GET",
        `/demand/lines?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}`,
        undefined,
        200,
        restricted,
      );
      expect(allForRestricted.total).toBe(3);
      expect(JSON.stringify(allForRestricted)).not.toContain(south);
      expect(allForRestricted.lines.map((l: any) => ({ qty: l.quantity, fac: l.facilityId }))).toEqual(
        expect.arrayContaining([
          { qty: 5, fac: null },
          { qty: 10, fac: north },
          { qty: 30, fac: null },
        ]),
      );

      // History of the South line is readable (unscoped) with facilityId masked to null.
      const southHist = await ok(
        "GET",
        `/demand/lines/${southLineRow.id}/history`,
        undefined,
        200,
        restricted,
      );
      expect(southHist.line.facilityId).toBeNull();
      expect(southHist.history).toHaveLength(1);
      expect(JSON.stringify(southHist)).not.toContain(south);

      // /sync delivers the South demand_line change to restricted viewer with data.facilityId === null.
      const syncPage = await ok("GET", `/sync?after=${cursor}&limit=500`, undefined, 200, restricted);
      const southSync = syncPage.changes.find(
        (c: { entity: string; entityId: string }) =>
          c.entity === "demand_line" && c.entityId === southLineRow.id,
      );
      expect(southSync).toBeDefined();
      expect(southSync.data.facilityId).toBeNull();
      expect(JSON.stringify(syncPage)).not.toContain(south);

      // Filtering by facilityIds=north returns ONLY North (neither unlabelled nor South, so invisible
      // facility lines can never be distinguished from unlabelled ones).
      const northOnly = await ok(
        "GET",
        `/demand/lines?itemId=${cakeId}&facilityIds=${north}`,
        undefined,
        200,
        restricted,
      );
      expect(northOnly.lines.map((l: any) => l.id)).toEqual([northLineRow.id]);

      // Filtering by an invisible facility returns nothing (no probing).
      const southProbe = await ok(
        "GET",
        `/demand/lines?itemId=${cakeId}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(southProbe.total).toBe(0);

      // Unfiltered summary sums all 3 (5 + 10 + 30 = 45); facilityIds=north sums only North (10).
      const allSum = await ok(
        "GET",
        `/demand/summary?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}`,
        undefined,
        200,
        restricted,
      );
      expect(allSum.rows[0].total.base).toBe(45);
      const northSum = await ok(
        "GET",
        `/demand/summary?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}&facilityIds=${north}`,
        undefined,
        200,
        restricted,
      );
      expect(northSum.rows[0].total.base).toBe(10);
      const southSumProbe = await ok(
        "GET",
        `/demand/summary?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(southSumProbe.rows).toEqual([]);
    });

    it("refuses invisible or unknown facilities identically, allows read-cap labelling, and guards archived facilities", async () => {
      // Invisible facility (South) and unknown UUID produce the exact same invalid_rows error for restricted member.
      const unknown = "0190f000-0000-7000-8000-0000000000ff";
      const invRes = await ok(
        "PUT",
        "/demand/lines",
        { lines: [{ itemId: cakeId, period: week2, quantity: 4, facilityId: south }] },
        400,
        restricted,
      );
      const unkRes = await ok(
        "PUT",
        "/demand/lines",
        { lines: [{ itemId: cakeId, period: week2, quantity: 4, facilityId: unknown }] },
        400,
        restricted,
      );
      expect(invRes.error.details.errors).toEqual(unkRes.error.details.errors);

      // Read-cap at North still allows labelling demand with North (label never restricts write access).
      await restrictNorth("read");
      try {
        const labelled = await ok(
          "PUT",
          "/demand/lines",
          { lines: [{ itemId: cakeId, period: week2, quantity: 7, facilityId: north }] },
          200,
          restricted,
        );
        expect(labelled.lines[0].line.facilityId).toBe(north);
        // Clean up week2 line.
        await ok(
          "PUT",
          "/demand/lines",
          { lines: [{ itemId: cakeId, period: week2, quantity: null, facilityId: north }] },
          200,
          restricted,
        );
      } finally {
        await restrictNorth("full");
      }

      // Archived facility: existing line keeps it (update/remove allowed), new line refused.
      await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: week2, quantity: 3, facilityId: archivedFac }],
      });
      await ok("PATCH", `/facilities/${archivedFac}`, { status: "archived" });
      const updatedOld = await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: week2, quantity: 4, facilityId: archivedFac }],
      });
      expect(updatedOld.updated).toBe(1);
      const newOld = await ok(
        "PUT",
        "/demand/lines",
        { lines: [{ itemId: cakeId, period: addWeeks(week2, 1), quantity: 4, facilityId: archivedFac }] },
        400,
      );
      expect(newOld.error.code).toBe("invalid_rows");
      expect(newOld.error.details.errors[0].column).toBe("facility");
      // Removing the existing archived line works.
      const removedOld = await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: week2, quantity: null, facilityId: archivedFac }],
      });
      expect(removedOld.removed).toBe(1);
    });

    it("imports facility column from CSV and scopes replaceHorizon per customer and facility", async () => {
      const csv = [
        "item,period,quantity,customer,facility",
        `DFL-CAKE,${nextWeek},15,Retail,NORTH`,
        `DFL-CAKE,${week2},25,Retail,NORTH`,
      ].join("\n");
      const imported = await ok("POST", "/demand/imports", { csv, replaceHorizon: true }, 201);
      expect(imported).toMatchObject({ created: 1, updated: 1, removed: 0 });
      // South (30) and unlabelled (5) lines for the same customer & week were NOT wiped!
      const all = await ok("GET", `/demand/lines?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}`);
      expect(all.total).toBe(3);
      expect(all.lines.map((l: any) => ({ fac: l.facilityId, qty: l.quantity }))).toEqual(
        expect.arrayContaining([
          { fac: null, qty: 5 },
          { fac: north, qty: 15 },
          { fac: south, qty: 30 },
        ]),
      );

      // Remove the extra week2 North line so planning tests start clean.
      await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: week2, quantity: null, facilityId: north }],
      });
    });

    it("scopes forecast and forecast apply by facility label without leaking invisible facilities", async () => {
      const past1 = addWeeks(weekStart(today), -1);
      const past2 = addWeeks(weekStart(today), -2);
      const future = addWeeks(weekStart(today), 4);
      await ok("PUT", "/demand/lines", {
        lines: [
          { itemId: cakeId, period: past1, quantity: 20, facilityId: north },
          { itemId: cakeId, period: past2, quantity: 20, facilityId: north },
          { itemId: cakeId, period: past1, quantity: 80, facilityId: south },
          { itemId: cakeId, period: past2, quantity: 80, facilityId: south },
        ],
      });
      const northForecast = await ok(
        "GET",
        `/demand/forecast?itemId=${cakeId}&from=${future}&to=${future}&facilityIds=${north}&seasonal=false`,
      );
      expect(northForecast.rows[0].periods[0].quantity.base).toBe(20);
      const southForecast = await ok(
        "GET",
        `/demand/forecast?itemId=${cakeId}&from=${future}&to=${future}&facilityIds=${south}&seasonal=false`,
      );
      expect(southForecast.rows[0].periods[0].quantity.base).toBe(80);

      // Restricted member cannot apply forecast to invisible South facility.
      await ok(
        "POST",
        "/demand/forecast/apply",
        { itemId: cakeId, from: future, to: future, facilityId: south, seasonal: false },
        404,
        restricted,
      );

      // Applying forecast for North creates a North-labelled line only.
      const applied = await ok(
        "POST",
        "/demand/forecast/apply",
        { itemId: cakeId, from: future, to: future, facilityId: north, seasonal: false },
        200,
        restricted,
      );
      expect(applied.created).toBe(1);
      expect(applied.lines[0].line.facilityId).toBe(north);
      expect(applied.lines[0].line.quantity).toBe(20);

      // Clean up forecast test lines.
      await ok("PUT", "/demand/lines", {
        lines: [
          { itemId: cakeId, period: past1, quantity: null, facilityId: north },
          { itemId: cakeId, period: past2, quantity: null, facilityId: north },
          { itemId: cakeId, period: past1, quantity: null, facilityId: south },
          { itemId: cakeId, period: past2, quantity: null, facilityId: south },
          { itemId: cakeId, period: future, quantity: null, facilityId: north },
        ],
      });
    });
  });

  describe("material planning, conversions, coverage, capacity, requirements and purchase suggestions", () => {
    let planTo: string;

    beforeAll(async () => {
      planTo = addDays(nextWeek, 6);
      // Demand in nextWeek: unlabelled = 5, North = 15, South = 30 (total = 50).
      // Stock:
      // - North: 5 cakes on hand, 1 kg flour on hand.
      // - South: 10 cakes on hand, 5 kg flour on hand.
      await ok(
        "POST",
        "/stock/receipts",
        {
          itemId: cakeId,
          locationId: northLoc,
          quantity: 5,
          unit: "each",
          lotCode: "DFL-CAKE-N",
          receivedOn: today,
          reason: "Opening balance",
        },
        201,
      );
      await ok(
        "POST",
        "/stock/receipts",
        {
          itemId: cakeId,
          locationId: southLoc,
          quantity: 10,
          unit: "each",
          lotCode: "DFL-CAKE-S",
          receivedOn: today,
          reason: "Opening balance",
        },
        201,
      );
      await ok(
        "POST",
        "/stock/receipts",
        {
          itemId: flourId,
          locationId: northLoc,
          quantity: 1,
          unit: "kg",
          lotCode: "DFL-FLR-N",
          receivedOn: today,
        },
        201,
      );
      await ok(
        "POST",
        "/stock/receipts",
        {
          itemId: flourId,
          locationId: southLoc,
          quantity: 5,
          unit: "kg",
          lotCode: "DFL-FLR-S",
          receivedOn: today,
        },
        201,
      );

      // Planned production batches in nextWeek:
      // - North: 1 batch (yields 10 cakes, needs 2 kg flour; North has 1 kg flour -> 1 kg flour short).
      // - South: 2 batches (yields 20 cakes, needs 4 kg flour; South has 5 kg flour -> 0 kg short,
      //   plus a 3rd batch? No, let's make South 3 batches -> needs 6 kg flour, has 5 kg -> 1 kg short,
      //   and put a sent PO at South for 1 kg so South is covered, while North needs to buy 1 kg!).
      await ok(
        "POST",
        "/production/batches",
        { recipeId, plannedOn: nextWeek, batches: 1, lineId: northLine, outputLocationId: northLoc },
        201,
      );
      await ok(
        "POST",
        "/production/batches",
        { recipeId, plannedOn: nextWeek, batches: 3, lineId: southLine, outputLocationId: southLoc },
        201,
      );

      // Sent purchase order at South for 1 kg flour (covers South's 1 kg shortfall, NOT North's!).
      const southPo = await ok(
        "POST",
        "/purchasing/orders",
        {
          supplierId,
          deliveryLocationId: southLoc,
          expectedOn: nextWeek,
          lines: [{ itemId: flourId, kind: "stock", quantity: 1, unit: "kg", unitPrice: 2 }],
        },
        201,
      );
      await ok("POST", `/purchasing/orders/${southPo.id}/send`, {});
    }, 60_000);

    it("applies facility selection to material planning without widening access to stock, batches or POs", async () => {
      // 1) Owner unfiltered (group):
      //    Demand = 50 cakes (5 unlabelled + 15 North + 30 South)
      //    Cake stock = 15 (5 North + 10 South), planned batches = 40 (10 North + 30 South) -> covered!
      const ownerAll = await ok("GET", `/demand/material-plan?to=${planTo}`);
      const cakeAll = ownerAll.rows.find((r: any) => r.itemId === cakeId);
      expect(cakeAll.onHand).toBe(15);
      expect(cakeAll.periods[0].shortage).toBe(0);

      // 2) Owner narrowed to North:
      //    Demand = 15 cakes (North only!)
      //    Cake stock = 5 (North), North batch supply = 10 -> covered!
      //    Flour: North batch needs 2000 g, North stock = 1000 g, no North PO -> buy 1000 g flour!
      const ownerNorth = await ok("GET", `/demand/material-plan?to=${planTo}&facilityIds=${north}`);
      expect(ownerNorth.rows.find((r: any) => r.itemId === cakeId).onHand).toBe(5);
      expect(ownerNorth.rows.find((r: any) => r.itemId === cakeId).periods[0].shortage).toBe(0);
      const flourNorth = ownerNorth.rows.find((r: any) => r.itemId === flourId);
      expect(flourNorth.onHand).toBe(1000);
      expect(flourNorth.periods[0].shortage).toBe(1000);
      expect(flourNorth.periods[0].proposal).toMatchObject({ action: "buy", quantity: 1000 });

      // 3) Owner narrowed to South:
      //    Demand = 30 cakes (South only!), Cake stock = 10, South batches = 30 -> covered!
      //    Flour: South batches need 6000 g, South stock = 5000 g, South sent PO = 1000 g -> 0 short!
      const ownerSouth = await ok("GET", `/demand/material-plan?to=${planTo}&facilityIds=${south}`);
      expect(ownerSouth.rows.find((r: any) => r.itemId === cakeId).onHand).toBe(10);
      const flourSouth = ownerSouth.rows.find((r: any) => r.itemId === flourId);
      expect(flourSouth.onHand).toBe(5000);
      expect(flourSouth.periods[0].shortage).toBe(0);

      // 4) Restricted (North-only) unfiltered:
      //    Demand is unscoped (all 50 cakes visible!), but stock (5) & batches (10) & POs (none)
      //    stay strictly narrowed to North — NEVER sees South's 10 cakes, 3 batches, 5 kg flour or PO!
      const restAll = await ok("GET", `/demand/material-plan?to=${planTo}`, undefined, 200, restricted);
      const restCakeAll = restAll.rows.find((r: any) => r.itemId === cakeId);
      expect(restCakeAll.onHand).toBe(5);
      // 50 demand - 5 North stock - 10 North batch = 35 cakes short!
      expect(restCakeAll.periods[0].shortage).toBe(35);

      // 5) Restricted (North-only) with facilityIds=north:
      //    Matches ownerNorth exactly!
      const restNorth = await ok(
        "GET",
        `/demand/material-plan?to=${planTo}&facilityIds=${north}`,
        undefined,
        200,
        restricted,
      );
      expect(restNorth.rows.find((r: any) => r.itemId === cakeId).onHand).toBe(5);
      expect(restNorth.rows.find((r: any) => r.itemId === cakeId).periods[0].shortage).toBe(0);
      expect(restNorth.rows.find((r: any) => r.itemId === flourId).periods[0].shortage).toBe(1000);

      // 6) Restricted (North-only) trying facilityIds=south -> empty (cannot widen access or probe South!).
      const restSouth = await ok(
        "GET",
        `/demand/material-plan?to=${planTo}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(restSouth.rows).toEqual([]);
      expect(restSouth.forecasts).toEqual([]);

      // 7) Restricted (North-only) passing facilityIds=north,south -> identical to facilityIds=north!
      const restBoth = await ok(
        "GET",
        `/demand/material-plan?to=${planTo}&facilityIds=${north},${south}`,
        undefined,
        200,
        restricted,
      );
      expect(restBoth.rows.find((r: any) => r.itemId === flourId).periods[0].shortage).toBe(1000);
      expect(restBoth.rows.find((r: any) => r.itemId === flourId).onHand).toBe(1000);
    });

    it("applies facility selection to coverage, capacity, plan-from-demand, material requirements and purchase suggestions", async () => {
      // Demand coverage & capacity:
      // Restricted (North-only) unfiltered: sees all 50 demand, ONLY North stock (5) & North batch (10) -> short 35!
      const restCovAll = await ok(
        "GET",
        `/demand/coverage?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}`,
        undefined,
        200,
        restricted,
      );
      expect(restCovAll.rows[0].stock.base).toBe(5);
      expect(restCovAll.rows[0].periods[0].demand.base).toBe(50);
      expect(restCovAll.rows[0].periods[0].planned.base).toBe(10);
      expect(restCovAll.rows[0].periods[0].shortfall.base).toBe(35);

      // Restricted (North-only) with facilityIds=north: 15 demand, 5 stock, 10 planned -> 0 short!
      const restCovNorth = await ok(
        "GET",
        `/demand/coverage?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}&facilityIds=${north}`,
        undefined,
        200,
        restricted,
      );
      expect(restCovNorth.rows[0].periods[0].demand.base).toBe(15);
      expect(restCovNorth.rows[0].periods[0].shortfall.base).toBe(0);

      // Restricted (North-only) capacity sees only North's 1 line, never South's line!
      const restCap = await ok(
        "GET",
        `/demand/capacity?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}`,
        undefined,
        200,
        restricted,
      );
      expect(restCap.lineCount).toBe(1);
      expect(restCap.weeks[0].lines.map((l: any) => l.id)).toEqual([northLine]);

      // Owner capacity narrowed to South sees only South's line!
      const ownerCapSouth = await ok(
        "GET",
        `/demand/capacity?itemId=${cakeId}&from=${nextWeek}&to=${nextWeek}&facilityIds=${south}`,
      );
      expect(ownerCapSouth.lineCount).toBe(1);
      expect(ownerCapSouth.weeks[0].lines.map((l: any) => l.id)).toEqual([southLine]);

      // Plan from demand:
      // Owner narrowed to North: 15 demand vs 10 planned -> gap 5 (1 batch).
      const pfdNorth = await ok(
        "GET",
        `/production/plan-from-demand?from=${nextWeek}&to=${nextWeek}&facilityIds=${north}`,
      );
      const pfdNorthRow = pfdNorth.rows.find((r: any) => r.item.id === cakeId);
      expect(pfdNorthRow.cells[0].demand.base).toBe(15);
      expect(pfdNorthRow.cells[0].planned.base).toBe(10);
      expect(pfdNorthRow.cells[0].gap.base).toBe(5);
      // Restricted probing South gets no rows.
      const pfdSouthProbe = await ok(
        "GET",
        `/production/plan-from-demand?from=${nextWeek}&to=${nextWeek}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(pfdSouthProbe.rows).toEqual([]);

      // Material requirements:
      // Owner narrowed to North -> 2 kg flour required, 1 kg available, 1 kg short.
      const reqNorth = await ok(
        "GET",
        `/production/requirements?from=${nextWeek}&to=${planTo}&facilityIds=${north}`,
      );
      expect(reqNorth.requirements.find((r: any) => r.item.id === flourId)).toMatchObject({
        required: { base: 2000 },
        available: { base: 1000 },
        shortfall: { base: 1000 },
      });
      // Restricted probing South -> empty requirements (cannot widen to South's batches/stock!).
      const reqSouthProbe = await ok(
        "GET",
        `/production/requirements?from=${nextWeek}&to=${planTo}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(reqSouthProbe.requirements).toEqual([]);

      // Purchase suggestions:
      // Owner narrowed to North -> suggests ordering 1 kg flour (South's sent PO does NOT cover North!).
      const sugNorth = await ok(
        "GET",
        `/purchasing/suggestions?from=${nextWeek}&to=${planTo}&facilityIds=${north}`,
      );
      expect(sugNorth.groups[0].suggestions[0]).toMatchObject({
        item: { id: flourId },
        shortfall: { base: 1000 },
        onOrder: { base: 0 },
        toOrder: { base: 1000 },
      });
      // Owner narrowed to South -> South's 1 kg flour shortfall is covered by South's sent PO!
      const sugSouth = await ok(
        "GET",
        `/purchasing/suggestions?from=${nextWeek}&to=${planTo}&facilityIds=${south}`,
      );
      expect(sugSouth.groups).toEqual([]);
      expect(sugSouth.covered[0]).toMatchObject({
        item: { id: flourId },
        shortfall: { base: 1000 },
        onOrder: { base: 1000 },
      });
      // Restricted (North-only) probing South -> empty (never widens access to South's batches, stock or POs!).
      const sugSouthProbe = await ok(
        "GET",
        `/purchasing/suggestions?from=${nextWeek}&to=${planTo}&facilityIds=${south}`,
        undefined,
        200,
        restricted,
      );
      expect(sugSouthProbe.groups).toEqual([]);
      expect(sugSouthProbe.covered).toEqual([]);
    });

    it("converts a facility-filtered material proposal to that facility and filters conversion history by facility", async () => {
      const plan = await ok("GET", `/demand/material-plan?to=${planTo}&facilityIds=${north}`);
      const flourRow = plan.rows.find((r: any) => r.itemId === flourId);
      const dueOn = flourRow.periods[0].date as string;

      // Restricted member cannot convert into South's location or facility.
      await ok(
        "POST",
        "/demand/material-conversions",
        {
          commandId: newId(),
          snapshot: plan.snapshot,
          query: { to: planTo, facilityIds: north },
          selections: [
            {
              action: "buy",
              itemId: flourId,
              dueOn,
              requiredOn: dueOn,
              supplierId,
              locationId: southLoc,
            },
          ],
        },
        404,
        restricted,
      );

      // Owner converts without locationId on a facilityIds=north plan: draft PO lands at North!
      const converted = await ok(
        "POST",
        "/demand/material-conversions",
        {
          commandId: newId(),
          snapshot: plan.snapshot,
          query: { to: planTo, facilityIds: north },
          selections: [
            {
              action: "buy",
              itemId: flourId,
              dueOn,
              requiredOn: dueOn,
              supplierId,
              locationId: null,
            },
          ],
        },
        201,
      );
      const poId = converted.conversions[0].destinationId as string;
      const createdPo = await ok("GET", `/purchasing/orders/${poId}`);
      expect(createdPo.facilityId).toBe(north);

      // Conversion history filters by facilityIds.
      const northConv = await ok("GET", `/demand/material-conversions?facilityIds=${north}`);
      expect(northConv.conversions.some((c: any) => c.destinationId === poId)).toBe(true);
      const southConv = await ok("GET", `/demand/material-conversions?facilityIds=${south}`);
      expect(southConv.conversions.some((c: any) => c.destinationId === poId)).toBe(false);
    });

    it("flags labelled summaries, marks hidden facility labels, avoids forecast double-counting, and ignores read-only singleQueryFacility", async () => {
      // Summary reports hasFacilityLabels=true when labelled lines exist (even for restricted viewers)
      // and false when filtering to weeks with only unlabelled lines.
      const summaryAll = await ok(
        "GET",
        `/demand/summary?from=${nextWeek}&to=${planTo}&byCustomer=true`,
        undefined,
        200,
        restricted,
      );
      expect(summaryAll.hasFacilityLabels).toBe(true);

      const unlabelledWeek = weekStart(addWeeks(planTo, 4));
      await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: unlabelledWeek, quantity: 3 }],
      });
      const summaryUnlabelledOnly = await ok(
        "GET",
        `/demand/summary?from=${unlabelledWeek}&to=${unlabelledWeek}&byCustomer=true`,
      );
      expect(summaryUnlabelledOnly.hasFacilityLabels).toBe(false);

      // Restricted viewer sees facilityHidden=true on South-labelled lines, false on North and unlabelled lines.
      const restrictedLines = await ok(
        "GET",
        `/demand/lines?from=${nextWeek}&to=${unlabelledWeek}`,
        undefined,
        200,
        restricted,
      );
      const hiddenLine = restrictedLines.lines.find(
        (l: any) => l.periodStart === nextWeek && l.facilityHidden === true,
      );
      const northLine = restrictedLines.lines.find(
        (l: any) => l.periodStart === nextWeek && l.facilityId === north,
      );
      const plainLine = restrictedLines.lines.find((l: any) => l.periodStart === unlabelledWeek);
      expect(hiddenLine).toMatchObject({ facilityId: null, facilityHidden: true });
      expect(northLine).toMatchObject({ facilityId: north, facilityHidden: false });
      expect(plainLine).toMatchObject({ facilityId: null, facilityHidden: false });

      // Workspace-wide forecast apply (no facilityId) skips weeks that already have facility-labelled demand.
      const past1 = addWeeks(nextWeek, -3);
      const past2 = addWeeks(nextWeek, -2);
      const forecastTarget = weekStart(addWeeks(planTo, 6));
      await ok("PUT", "/demand/lines", {
        lines: [
          { itemId: cakeId, period: past1, quantity: 10, facilityId: north },
          { itemId: cakeId, period: past2, quantity: 10, facilityId: north },
          { itemId: cakeId, period: forecastTarget, quantity: 5, facilityId: north },
        ],
      });
      const applied = await ok("POST", "/demand/forecast/apply", {
        from: forecastTarget,
        to: forecastTarget,
        byCustomer: false,
      });
      expect(applied.created).toBe(0);
      expect(
        applied.skipped.some((s: { item: string; reason: string }) => s.reason === "Already has demand"),
      ).toBe(true);

      // Ensure South has an uncovered shortage to propose buying within planTo.
      await ok("PUT", "/demand/lines", {
        lines: [{ itemId: cakeId, period: nextWeek, quantity: 80, facilityId: south }],
      });
      // If a member has read-only cap at South and full cap at North, converting a plan filtered to
      // South without an explicit selection.facilityId falls back to their writable facility (North)
      // instead of failing with 403 facility_read_only.
      const roUser = await ok("GET", "/bootstrap");
      const restrictedUserId = roUser.users.find(
        (u: { email: string }) => u.email === "marcus@knotworking.dev",
      ).id as string;
      await ok("PUT", `/members/${restrictedUserId}/facility-access`, {
        scope: "selected",
        facilities: [
          { facilityId: north, cap: "full" },
          { facilityId: south, cap: "read" },
        ],
      });
      try {
        const southPlan = await ok(
          "GET",
          `/demand/material-plan?to=${planTo}&facilityIds=${south}`,
          undefined,
          200,
          restricted,
        );
        const flourRow = southPlan.rows.find((r: any) => r.itemId === flourId);
        const periodWithProposal = flourRow?.periods.find((p: any) => p.proposal?.action === "buy");
        expect(periodWithProposal).toBeTruthy();
        const converted = await ok(
          "POST",
          "/demand/material-conversions",
          {
            commandId: newId(),
            snapshot: southPlan.snapshot,
            query: { to: planTo, facilityIds: south },
            selections: [
              {
                action: "buy",
                itemId: flourId,
                dueOn: periodWithProposal.date,
                requiredOn: periodWithProposal.date,
                supplierId,
                locationId: null,
              },
            ],
          },
          201,
          restricted,
        );
        const poId = converted.conversions[0].destinationId as string;
        const po = await ok("GET", `/purchasing/orders/${poId}`);
        expect(po.facilityId).toBe(north);
      } finally {
        await ok("PUT", `/members/${restrictedUserId}/facility-access`, {
          scope: "selected",
          facilities: [{ facilityId: north, cap: "full" }],
        });
      }
    });
  });
});
