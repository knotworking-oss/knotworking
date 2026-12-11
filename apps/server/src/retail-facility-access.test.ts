import { randomUUID } from "node:crypto";
import { addDays, DEFAULT_TIME_ZONE, todayInZone } from "@knotworking/core";
import { retailRecords } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const today = todayInZone(DEFAULT_TIME_ZONE);
const date = addDays(today, -2);
const csv = (...rows: string[]) => ["external_id,sold_on,sku,quantity,revenue", ...rows].join("\n");

describe("retail facility access (waste, till sales, retail counts)", () => {
  let ctx: TestCtx;
  let ada: string;
  let marcusCookie: string;
  let marcusId: string;
  let benCookie: string;
  let benId: string;
  let siteA: string;
  let siteB: string;
  let siteArchived: string;
  let itemId: string;
  let locA: string;
  let locB: string;
  let locMove: string;
  let locArchived: string;
  let lotId: string;
  let lotMoveId: string;

  const call = (path: string, json?: unknown, method = json === undefined ? "GET" : "POST", cookie = ada) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });

  async function response(result: ReturnType<typeof call>, status = 200) {
    const res = await result;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  }

  async function setFacilityScope(
    userId: string,
    scope: "all" | "selected",
    facilities: { facilityId: string; cap: "full" | "read" }[] = [],
  ) {
    await response(call(`/members/${userId}/facility-access`, { scope, facilities }, "PUT"));
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const marcus = await signIn(ctx, "marcus@knotworking.dev");
    marcusCookie = marcus.cookie;
    marcusId = marcus.body.user.id;
    const priya = await signIn(ctx, "priya@knotworking.dev");
    benCookie = priya.cookie;
    benId = priya.body.user.id;

    for (const userId of [marcusId, benId]) {
      for (const module of ["items", "stock", "waste", "pos_import"]) {
        await response(call(`/members/${userId}/module-access/${module}`, { level: "manage" }, "PUT"));
      }
    }

    const list = await response(call("/facilities"));
    siteA = list.facilities[0].id;
    siteB = (await response(call("/facilities", { code: "SITE-B", name: "Site B" }), 201)).id;
    siteArchived = (await response(call("/facilities", { code: "SITE-ARC", name: "Archived Site" }), 201)).id;

    itemId = (
      await response(
        call("/items", {
          code: "FAC-RET",
          name: "Facility Retail Item",
          type: "finished",
          unit: "each",
          standardCost: 2.0,
        }),
        201,
      )
    ).id;

    locA = (await response(call("/stock/locations", { name: "Counter A", facilityId: siteA }), 201)).id;
    locB = (await response(call("/stock/locations", { name: "Counter B", facilityId: siteB }), 201)).id;
    locMove = (await response(call("/stock/locations", { name: "Mobile Fridge", facilityId: siteA }), 201))
      .id;
    locArchived = (
      await response(call("/stock/locations", { name: "Old Counter", facilityId: siteArchived }), 201)
    ).id;

    // Archive siteArchived after creating its location.
    await response(call(`/facilities/${siteArchived}`, { status: "archived" }, "PATCH"));

    // Receive stock into locA, locB, locMove.
    const receive = (locationId: string, lotCode: string) =>
      response(
        call("/stock/receipts", {
          itemId,
          locationId,
          lotCode,
          receivedOn: date,
          expiresOn: addDays(today, 30),
          expiryType: "use_by",
          quantity: 20,
          unit: "each",
          reason: "Opening",
        }),
        201,
      );
    lotId = (await receive(locA, "FAC-LOT-A")).id;
    await receive(locB, "FAC-LOT-B");
    lotMoveId = (await receive(locMove, "FAC-LOT-MOVE")).id;

    await setFacilityScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    await setFacilityScope(benId, "selected", [{ facilityId: siteB, cap: "full" }]);
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  it("scopes location-less waste records and history filtering by facility", async () => {
    // Marcus (Site A only) logs waste without a stock location: defaults to Site A.
    const wasteA = {
      kind: "waste" as const,
      itemId,
      quantity: 2,
      unit: "each" as const,
      reason: "A counter spill",
      locationLabel: "Pastry display",
    };
    const previewA = await response(call("/waste/preview", wasteA, "POST", marcusCookie));
    expect(previewA.facilityId).toBe(siteA);
    const appliedA = await response(
      call(
        "/waste/apply",
        { input: wasteA, review: previewA.review, commandId: randomUUID() },
        "POST",
        marcusCookie,
      ),
      201,
    );
    expect(appliedA.facilityId).toBe(siteA);

    // Ben (Site B only) logs waste without a stock location: defaults to Site B.
    const wasteB = {
      kind: "waste" as const,
      itemId,
      quantity: 3,
      unit: "each" as const,
      reason: "B counter spill",
    };
    const previewB = await response(call("/waste/preview", wasteB, "POST", benCookie));
    expect(previewB.facilityId).toBe(siteB);
    const appliedB = await response(
      call(
        "/waste/apply",
        { input: wasteB, review: previewB.review, commandId: randomUUID() },
        "POST",
        benCookie,
      ),
      201,
    );
    expect(appliedB.facilityId).toBe(siteB);

    // Marcus sees only A; trying to widen to B returns empty.
    const marcusList = await response(call("/waste", undefined, "GET", marcusCookie));
    expect(marcusList.records.map((r: { id: string }) => r.id)).toEqual([appliedA.id]);
    const marcusWidened = await response(call(`/waste?facilityIds=${siteB}`, undefined, "GET", marcusCookie));
    expect(marcusWidened.records).toEqual([]);

    // Ada sees both and can filter by facilityIds.
    const allList = await response(call("/waste"));
    expect(allList.records.map((r: { id: string }) => r.id)).toEqual(
      expect.arrayContaining([appliedA.id, appliedB.id]),
    );
    const onlyB = await response(call(`/waste?facilityIds=${siteB}`));
    expect(onlyB.records.map((r: { id: string }) => r.id)).toEqual([appliedB.id]);

    // Marcus cannot target Site B or reverse Site B's waste record (404, not 403).
    await response(call("/waste/preview", { ...wasteA, facilityId: siteB }, "POST", marcusCookie), 404);
    await response(call(`/waste/${appliedB.id}/reverse`, { reason: "No access" }, "POST", marcusCookie), 404);
  });

  it("enforces location-facility agreement, archived rejection, and read-only caps across all retail kinds", async () => {
    // Mismatched facilityId and locationId -> 409 facility_mismatch (for all-facilities user).
    const mismatch = await response(
      call("/pos-import/preview", {
        kind: "pos_import",
        facilityId: siteA,
        locationId: locB,
        source: "Till B",
        csv: csv(`s-mm,${today},FAC-RET,1,5`),
      }),
      409,
    );
    expect(mismatch.error.code).toBe("facility_mismatch");

    // Invisible facilityId or invisible locationId -> 404 (never reveals mismatch).
    await response(
      call(
        "/stock/retail-counts/preview",
        {
          kind: "count",
          facilityId: siteA,
          locationId: locB,
          lotId,
          quantity: 18,
          unit: "each",
          reason: "Sneaky count",
        },
        "POST",
        marcusCookie,
      ),
      404,
    );
    await response(
      call(
        "/waste/preview",
        {
          kind: "waste",
          facilityId: siteB,
          locationId: locA,
          itemId,
          quantity: 1,
          unit: "each",
          reason: "Sneaky waste",
        },
        "POST",
        marcusCookie,
      ),
      404,
    );

    // Archived facility rejected with 409 facility_archived (with or without locationId).
    const archDirect = await response(
      call("/waste/preview", {
        kind: "waste",
        facilityId: siteArchived,
        itemId,
        quantity: 1,
        unit: "each",
        reason: "Archived direct",
      }),
      409,
    );
    expect(archDirect.error.code).toBe("facility_archived");

    const archLoc = await response(
      call("/pos-import/preview", {
        kind: "pos_import",
        locationId: locArchived,
        source: "Old Till",
        csv: csv(`s-arc,${today},FAC-RET,1,5`),
      }),
      409,
    );
    expect(archLoc.error.code).toBe("facility_archived");

    // Create a till sale at Site B as Ben, then give Marcus read-only access to Site B.
    const saleInput = {
      kind: "pos_import" as const,
      locationId: locB,
      source: "Till B",
      csv: csv(`s-b-1,${today},FAC-RET,2,10`),
    };
    const salePreview = await response(call("/pos-import/preview", saleInput, "POST", benCookie));
    expect(salePreview.facilityId).toBe(siteB);
    const saleRecord = await response(
      call(
        "/pos-import/apply",
        { input: saleInput, review: salePreview.review, commandId: randomUUID() },
        "POST",
        benCookie,
      ),
      201,
    );

    await setFacilityScope(marcusId, "selected", [
      { facilityId: siteA, cap: "full" },
      { facilityId: siteB, cap: "read" },
    ]);
    try {
      // Marcus can read Site B's till sale history.
      const visible = await response(
        call(`/pos-import?facilityIds=${siteB}`, undefined, "GET", marcusCookie),
      );
      expect(visible.records.map((r: { id: string }) => r.id)).toContain(saleRecord.id);

      // Marcus gets 403 facility_read_only on preview, apply, and reverse at Site B.
      const roPreview = await response(
        call(
          "/waste/preview",
          { kind: "waste", facilityId: siteB, itemId, quantity: 1, unit: "each", reason: "Read only" },
          "POST",
          marcusCookie,
        ),
        403,
      );
      expect(roPreview.error.code).toBe("facility_read_only");

      const roReverse = await response(
        call(`/pos-import/${saleRecord.id}/reverse`, { reason: "Read only reverse" }, "POST", marcusCookie),
        403,
      );
      expect(roReverse.error.code).toBe("facility_read_only");
    } finally {
      await setFacilityScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);
    }
  });

  it("re-checks facility access on commandId replay and rejects stale reviews when a location moves", async () => {
    const commandId = randomUUID();
    const input = {
      kind: "count" as const,
      lotId,
      locationId: locA,
      quantity: 19,
      unit: "each" as const,
      reason: "Replay count",
    };
    const preview = await response(call("/stock/retail-counts/preview", input, "POST", marcusCookie));
    const applyBody = { input, review: preview.review, commandId };
    const created = await response(call("/stock/retail-counts/apply", applyBody, "POST", marcusCookie), 201);
    expect(created.facilityId).toBe(siteA);

    // Same actor with write access can replay idempotently.
    const replayed = await response(call("/stock/retail-counts/apply", applyBody, "POST", marcusCookie), 201);
    expect(replayed.id).toBe(created.id);

    // Downgrade Marcus to read-only at Site A -> replay returns 403.
    await setFacilityScope(marcusId, "selected", [{ facilityId: siteA, cap: "read" }]);
    const roReplay = await response(call("/stock/retail-counts/apply", applyBody, "POST", marcusCookie), 403);
    expect(roReplay.error.code).toBe("facility_read_only");

    // Revoke Marcus's access to Site A -> replay returns 404.
    await setFacilityScope(marcusId, "selected", [{ facilityId: siteB, cap: "full" }]);
    await response(call("/stock/retail-counts/apply", applyBody, "POST", marcusCookie), 404);

    // Restore Marcus to Site A.
    await setFacilityScope(marcusId, "selected", [{ facilityId: siteA, cap: "full" }]);

    // Preview waste at locMove (currently at Site A) as Ada, then move locMove to Site B before apply.
    const moveInput = {
      kind: "waste" as const,
      itemId,
      locationId: locMove,
      lotId: lotMoveId,
      quantity: 1,
      unit: "each" as const,
      reason: "Before move",
    };
    const preMove = await response(call("/waste/preview", moveInput));
    expect(preMove.facilityId).toBe(siteA);

    await response(call(`/facilities/assignments/stock/${locMove}`, { facilityId: siteB }, "PUT"));
    try {
      const stale = await response(
        call("/waste/apply", { input: moveInput, review: preMove.review, commandId: randomUUID() }),
        409,
      );
      expect(stale.error.code).toBe("review_stale");
    } finally {
      await response(call(`/facilities/assignments/stock/${locMove}`, { facilityId: siteA }, "PUT"));
    }
  });

  it("redacts cross-facility retail references and blocks cross-facility reversal after a location moves", async () => {
    // Marcus creates a stock-linked waste record at locMove (at Site A).
    const wasteInput = {
      kind: "waste" as const,
      itemId,
      locationId: locMove,
      lotId: lotMoveId,
      quantity: 2,
      unit: "each" as const,
      reason: "Move test waste",
    };
    const preview = await response(call("/waste/preview", wasteInput, "POST", marcusCookie));
    const waste = await response(
      call(
        "/waste/apply",
        { input: wasteInput, review: preview.review, commandId: randomUUID() },
        "POST",
        marcusCookie,
      ),
      201,
    );
    expect(waste.movementIds).toHaveLength(1);

    // Admin moves locMove from Site A to Site B.
    await response(call(`/facilities/assignments/stock/${locMove}`, { facilityId: siteB }, "PUT"));
    try {
      // Ben (Site B only) sees the stock movement at locMove, but its reference (Site A's waste UUID) is redacted.
      const movements = await response(
        call(`/stock/movements?locationId=${locMove}`, undefined, "GET", benCookie),
      );
      const wasteMovement = movements.movements.find((m: { id: string }) => m.id === waste.movementIds[0]);
      expect(wasteMovement).toBeDefined();
      expect(wasteMovement.reference).toBeNull();

      // Ada (all facilities) still sees the reference.
      const adaMovements = await response(call(`/stock/movements?locationId=${locMove}`));
      const adaWasteMovement = adaMovements.movements.find(
        (m: { id: string }) => m.id === waste.movementIds[0],
      );
      expect(adaWasteMovement.reference).toBe(waste.id);

      // Marcus (Site A only) still sees the waste record at Site A, with moved location/movements redacted.
      const marcusWaste = await response(call("/waste", undefined, "GET", marcusCookie));
      const row = marcusWaste.records.find((r: { id: string }) => r.id === waste.id);
      expect(row).toBeDefined();
      expect(row.stockAffected).toBe(true);
      expect(row.movementIds).toEqual([]);
      expect(row.review.locationId).toBeNull();

      // Marcus cannot reverse the waste record while its stock location is in invisible Site B.
      await response(
        call(`/waste/${waste.id}/reverse`, { reason: "Cross-site block" }, "POST", marcusCookie),
        404,
      );
    } finally {
      await response(call(`/facilities/assignments/stock/${locMove}`, { facilityId: siteA }, "PUT"));
    }
  });

  it("keeps legacy facility_defaulted retail records restricted to all-facilities members", async () => {
    // Simulate a legacy location-less waste record defaulted to the primary facility (Site A) during 0170 upgrade.
    const commandId = randomUUID();
    const wasteInput = {
      kind: "waste" as const,
      itemId,
      facilityId: siteA,
      quantity: 1,
      unit: "each" as const,
      reason: "Legacy defaulted waste",
    };
    const preview = await response(call("/waste/preview", wasteInput));
    const applyBody = { input: wasteInput, review: preview.review, commandId };
    const created = await response(call("/waste/apply", applyBody), 201);
    await ctx.handle.db
      .update(retailRecords)
      .set({ facilityDefaulted: true })
      .where(eq(retailRecords.id, created.id));

    // Marcus (restricted to primary Site A) must NOT see, replay, or reverse the defaulted record.
    const marcusList = await response(call("/waste", undefined, "GET", marcusCookie));
    expect(marcusList.records.map((r: { id: string }) => r.id)).not.toContain(created.id);
    await response(call("/waste/apply", applyBody, "POST", marcusCookie), 404);
    await response(call(`/waste/${created.id}/reverse`, { reason: "Blocked" }, "POST", marcusCookie), 404);

    // Ada (all-facilities) can see, replay, and reverse the defaulted record.
    const adaList = await response(call("/waste"));
    expect(adaList.records.map((r: { id: string }) => r.id)).toContain(created.id);
    const adaReplay = await response(call("/waste/apply", applyBody), 201);
    expect(adaReplay.id).toBe(created.id);
    const reversed = await response(call(`/waste/${created.id}/reverse`, { reason: "Group review" }));
    expect(reversed.reversedAt).toBeTruthy();
  });

  it("scopes till sales by facility even when Stock is disabled", async () => {
    const standalone = await makeApp({ seed: true, activeModules: ["items", "pos_import", "waste"] });
    const adminCookie = (await signIn(standalone, "ada@knotworking.dev")).cookie;
    const worker = await signIn(standalone, "marcus@knotworking.dev");
    const req = (
      path: string,
      json?: unknown,
      method = json === undefined ? "GET" : "POST",
      cookie = adminCookie,
    ) => standalone.req(`/v1/workspaces/acme${path}`, { cookie, method, json });
    try {
      for (const module of ["items", "pos_import", "waste"]) {
        await response(
          req(`/members/${worker.body.user.id}/module-access/${module}`, { level: "manage" }, "PUT"),
        );
      }
      const list = await response(req("/facilities"));
      const facA = list.facilities[0].id;
      const facB = (await response(req("/facilities", { code: "NO-STK-B", name: "No Stock B" }), 201)).id;
      await response(
        req(
          `/members/${worker.body.user.id}/facility-access`,
          { scope: "selected", facilities: [{ facilityId: facA, cap: "full" }] },
          "PUT",
        ),
      );
      await response(
        req("/items", { code: "NO-STK-ITEM", name: "No Stock Item", type: "finished", unit: "each" }),
        201,
      );

      // Admin imports a sale at facB; worker imports at facA (defaulted).
      const inputB = {
        kind: "pos_import",
        facilityId: facB,
        source: "Till B",
        csv: csv(`ns-b,${today},no-stk-item,1,4`),
      };
      const prevB = await response(req("/pos-import/preview", inputB));
      expect(prevB.facilityId).toBe(facB);
      const recB = await response(
        req("/pos-import/apply", { input: inputB, review: prevB.review, commandId: randomUUID() }),
        201,
      );

      const inputA = {
        kind: "pos_import",
        source: "Till A",
        csv: csv(`ns-a,${today},no-stk-item,2,8`),
      };
      const prevA = await response(req("/pos-import/preview", inputA, "POST", worker.cookie));
      expect(prevA.facilityId).toBe(facA);
      const recA = await response(
        req(
          "/pos-import/apply",
          { input: inputA, review: prevA.review, commandId: randomUUID() },
          "POST",
          worker.cookie,
        ),
        201,
      );

      const workerHistory = await response(req("/pos-import", undefined, "GET", worker.cookie));
      expect(workerHistory.records.map((r: { id: string }) => r.id)).toEqual([recA.id]);
      await response(
        req(`/pos-import/${recB.id}/reverse`, { reason: "Blocked" }, "POST", worker.cookie),
        404,
      );
    } finally {
      await standalone.handle.close();
    }
  }, 60_000);
});
