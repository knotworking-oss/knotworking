import { facilityAccessFromSnapshot, moduleIds, newId } from "@knotworking/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPreparableInvoice, listPreparableInvoices } from "./accounting/purchase-invoices";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/**
 * Purchasing at two facilities (North and South), exercising every boundary: orders, deliveries,
 * cross-facility receiving, controls, invoices, credit notes, settings, approval notifications,
 * attachments, accounting preparation, costing lot breakdown, suggestions, supplier performance,
 * and BI datasets + supplier_otif.
 */
describe("purchasing facility access", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let north: string;
  let south: string;
  let northStore: string;
  let southStore: string;
  let supplierId: string;
  let flourId: string;
  let northOrder: { id: string; reference: string; lineId: string };
  let southOrder: { id: string; reference: string; lineId: string };
  let northInvoice: { id: string; lineId: string };
  let southInvoice: { id: string; lineId: string };
  let southReceiptId: string;
  let sharedLotId: string;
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

  beforeAll(async () => {
    ctx = await makeApp({
      seed: true,
      activeModules: [...moduleIds],
      mailer: { configured: true, async send() {} },
    });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const { members } = await ok(req("GET", "/members"));
    memberId = members.find((m: { email: string }) => m.email === "marcus@knotworking.dev").userId;
    for (const module of [
      "items",
      "recipes",
      "stock",
      "sales",
      "demand",
      "purchasing",
      "production",
      "costing",
      "bi",
      "accounting",
    ]) {
      await ok(req("PUT", `/members/${memberId}/module-access/${module}`, { level: "manage" }));
    }
    north = (await ok(req("POST", "/facilities", { code: "PNORTH", name: "Purchasing North" }), 201)).id;
    south = (await ok(req("POST", "/facilities", { code: "PSOUTH", name: "Purchasing South" }), 201)).id;
    northStore = (
      await ok(req("POST", "/stock/locations", { name: "PFA North Store", facilityId: north }), 201)
    ).id;
    southStore = (
      await ok(req("POST", "/stock/locations", { name: "PFA South Store", facilityId: south }), 201)
    ).id;
    supplierId = (
      await ok(
        req("POST", "/suppliers", {
          name: "Scope Mill",
          code: "SCOPE-MILL",
          email: "mill@scope.example",
        }),
        201,
      )
    ).id;
    await ok(req("POST", `/suppliers/${supplierId}/approval`, { status: "approved" }));
    flourId = (
      await ok(
        req("POST", "/items", { code: "PFA-FLOUR", name: "Scope Flour", type: "ingredient", unit: "kg" }),
        201,
      )
    ).id;

    const makeOrder = async (locationId: string) => {
      const po = await ok(
        req("POST", "/purchasing/orders", {
          supplierId,
          deliveryLocationId: locationId,
          expectedOn: day,
          lines: [{ kind: "stock", itemId: flourId, quantity: 20, unit: "kg", unitPrice: 3 }],
        }),
        201,
      );
      await ok(req("POST", `/purchasing/orders/${po.id}/send`, { orderedOn: day }));
      return { id: po.id as string, reference: po.reference as string, lineId: po.lines[0].id as string };
    };
    northOrder = await makeOrder(northStore);
    southOrder = await makeOrder(southStore);

    // Receive both orders; south's receipt creates a lot we also transfer into north to test lot costing.
    await ok(
      req("POST", `/purchasing/orders/${northOrder.id}/receipts`, {
        receivedOn: day,
        lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 10, locationId: northStore }],
      }),
      201,
    );
    const southDelivery = await ok(
      req("POST", `/purchasing/orders/${southOrder.id}/receipts`, {
        receivedOn: day,
        lines: [{ lineId: southOrder.lineId, outcome: "accepted", quantity: 10, locationId: southStore }],
      }),
      201,
    );
    southReceiptId = southDelivery.receipts[0].id;
    sharedLotId = southDelivery.receipts[0].lotId;
    await ok(
      req("POST", "/stock/transfers", {
        lotId: sharedLotId,
        fromLocationId: southStore,
        toLocationId: northStore,
        quantity: 2,
        unit: "kg",
      }),
      201,
    );

    const makeInvoice = async (orderLineId: string, invoiceNumber: string) => {
      const inv = await ok(
        req("POST", "/purchasing/invoices", {
          supplierId,
          invoiceNumber,
          invoiceDate: day,
          lines: [{ kind: "order", orderLineId, quantity: 10, unitPrice: 3 }],
        }),
        201,
      );
      await ok(req("POST", `/purchasing/invoices/${inv.id}/approve`, {}));
      return { id: inv.id as string, lineId: inv.lines[0].id as string };
    };
    northInvoice = await makeInvoice(northOrder.lineId, "INV-NORTH-1");
    southInvoice = await makeInvoice(southOrder.lineId, "INV-SOUTH-1");
  }, 120_000);

  afterAll(() => ctx?.handle.close());

  it("enforces read/write caps, settings all_facilities, and cross-facility receiving", async () => {
    await restrict([{ facilityId: north, cap: "read" }]);

    // Read-only at North can read North's order & invoice, gets 404 on South, 403 on North writes.
    await ok(req("GET", `/purchasing/orders/${northOrder.id}`, undefined, member));
    expect((await req("GET", `/purchasing/orders/${southOrder.id}`, undefined, member)).status).toBe(404);
    expect(
      (await req("PATCH", `/purchasing/orders/${northOrder.id}`, { notes: "Nope" }, member)).status,
    ).toBe(403);
    expect(
      (
        await req(
          "POST",
          `/purchasing/orders/${northOrder.id}/receipts`,
          {
            receivedOn: day,
            lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 1, locationId: northStore }],
          },
          member,
        )
      ).status,
    ).toBe(403);
    expect((await req("POST", `/purchasing/invoices/${northInvoice.id}/revise`, {}, member)).status).toBe(
      403,
    );

    // Workspace-wide purchasing settings need all_facilities.
    await restrict([{ facilityId: north, cap: "full" }]);
    expect((await req("PUT", "/purchasing/settings", { sendApprovalThreshold: 500 }, member)).status).toBe(
      403,
    );
    expect((await req("PUT", "/purchasing/invoice-settings", { pricePercent: 5 }, member)).status).toBe(403);

    // Receiving North's order into South's location fails with 404 for North-only member, 403 when South is read-only.
    expect(
      (
        await req(
          "POST",
          `/purchasing/orders/${northOrder.id}/receipts`,
          {
            receivedOn: day,
            lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 1, locationId: southStore }],
          },
          member,
        )
      ).status,
    ).toBe(404);

    await restrict([
      { facilityId: north, cap: "full" },
      { facilityId: south, cap: "read" },
    ]);
    expect(
      (
        await req(
          "POST",
          `/purchasing/orders/${northOrder.id}/receipts`,
          {
            receivedOn: day,
            lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 1, locationId: southStore }],
          },
          member,
        )
      ).status,
    ).toBe(403);

    // With full access at both, receiving into South's store succeeds.
    await restrict([
      { facilityId: north, cap: "full" },
      { facilityId: south, cap: "full" },
    ]);
    await ok(
      req(
        "POST",
        `/purchasing/orders/${northOrder.id}/receipts`,
        {
          receivedOn: day,
          lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 1, locationId: southStore }],
        },
        member,
      ),
      201,
    );
  });

  it("prevents mixed-facility invoices and hides invisible duplicate invoice ids", async () => {
    // Owner cannot match orders from two different facilities on one invoice.
    const mixed = await req("POST", "/purchasing/invoices", {
      supplierId,
      invoiceNumber: "INV-MIXED-1",
      invoiceDate: day,
      lines: [
        { kind: "order", orderLineId: northOrder.lineId, quantity: 1, unitPrice: 3 },
        { kind: "order", orderLineId: southOrder.lineId, quantity: 1, unitPrice: 3 },
      ],
    });
    expect(mixed.status).toBe(400);
    expect((await mixed.json()).error.code).toBe("facility_mismatch");

    // North-only member cannot reference South's order line (404), and duplicate number at South doesn't leak South's invoiceId.
    await restrict([{ facilityId: north, cap: "full" }]);
    expect(
      (
        await req(
          "POST",
          "/purchasing/invoices",
          {
            supplierId,
            invoiceNumber: "INV-CROSS-1",
            invoiceDate: day,
            lines: [{ kind: "order", orderLineId: southOrder.lineId, quantity: 1, unitPrice: 3 }],
          },
          member,
        )
      ).status,
    ).toBe(404);

    const dup = await req(
      "POST",
      "/purchasing/invoices",
      {
        supplierId,
        invoiceNumber: "INV-SOUTH-1",
        invoiceDate: day,
        facilityId: north,
        lines: [{ kind: "charge", description: "Carriage", quantity: 1, unitPrice: 5 }],
      },
      member,
    );
    expect(dup.status).toBe(409);
    const dupBody = await dup.json();
    expect(dupBody.error.code).toBe("invoice_number_unavailable");
    expect(JSON.stringify(dupBody)).not.toContain(southInvoice.id);
    expect(JSON.stringify(dupBody)).not.toContain("already has");

    // Unmatched charge-only invoices stay group-only (null facility) and require all-facilities access.
    const unmatchedByOwner = await ok(
      req("POST", "/purchasing/invoices", {
        supplierId,
        invoiceNumber: "INV-GROUP-1",
        invoiceDate: day,
        lines: [{ kind: "charge", description: "Head office fee", quantity: 1, unitPrice: 25 }],
      }),
      201,
    );
    expect(unmatchedByOwner.facilityId).toBeNull();
    expect((await req("GET", `/purchasing/invoices/${unmatchedByOwner.id}`, undefined, member)).status).toBe(
      404,
    );
    const memberInvoices = await ok(req("GET", "/purchasing/invoices?status=all", undefined, member));
    expect(JSON.stringify(memberInvoices)).not.toContain(unmatchedByOwner.id);
    expect(
      (
        await req(
          "POST",
          "/purchasing/invoices",
          {
            supplierId,
            invoiceNumber: "INV-GROUP-2",
            invoiceDate: day,
            lines: [{ kind: "charge", description: "Unscoped charge", quantity: 1, unitPrice: 5 }],
          },
          member,
        )
      ).status,
    ).toBe(403);
  });

  it("scopes approval notifications, attachments, accounting prep, lot costing and supplier_otif", async () => {
    // Approval threshold notification for South's draft must not notify a North-only manager or a South read-only manager.
    await ok(req("PUT", "/purchasing/settings", { sendApprovalThreshold: 10 }));
    await restrict([
      { facilityId: north, cap: "full" },
      { facilityId: south, cap: "read" },
    ]);
    const bigSouth = await ok(
      req("POST", "/purchasing/orders", {
        supplierId,
        deliveryLocationId: southStore,
        expectedOn: day,
        lines: [{ kind: "stock", itemId: flourId, quantity: 50, unit: "kg", unitPrice: 5 }],
      }),
      201,
    );
    const notifs = await ok(req("GET", "/notifications?limit=50", undefined, member));
    expect(JSON.stringify(notifs)).not.toContain(bigSouth.id);
    await ok(req("PUT", "/purchasing/settings", { sendApprovalThreshold: null }));

    // Attachments on South's PO and receipt are 404 to North-only member.
    await restrict([{ facilityId: north, cap: "full" }]);
    const upload = async (entityType: string, entityId: string) => {
      const form = new FormData();
      form.set("entityType", entityType);
      form.set("entityId", entityId);
      form.set("file", new File(["delivery note"], "dn.txt", { type: "text/plain" }));
      const res = await ctx.app.request("/v1/workspaces/acme/attachments", {
        method: "POST",
        body: form,
        headers: { cookie: owner, origin: "http://localhost:3000" },
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const southPoFile = await upload("purchase_order", southOrder.id);
    const southReceiptFile = await upload("purchase_receipt", southReceiptId);
    expect(
      (
        await req(
          "GET",
          `/attachments?entityType=purchase_order&entityId=${southOrder.id}`,
          undefined,
          member,
        )
      ).status,
    ).toBe(404);
    expect((await req("GET", `/attachments/${southPoFile}/content`, undefined, member)).status).toBe(404);
    expect(
      (
        await req(
          "GET",
          `/attachments?entityType=purchase_receipt&entityId=${southReceiptId}`,
          undefined,
          member,
        )
      ).status,
    ).toBe(404);
    expect((await req("GET", `/attachments/${southReceiptFile}/content`, undefined, member)).status).toBe(
      404,
    );

    // Accounting preparable invoice service hides South's invoice from restricted facility access
    // while an all-facilities admin sees both.
    const conn = await ok(
      req("POST", "/accounting/connections", {
        commandId: newId(),
        provider: "xero",
        name: "Xero Scope",
      }),
      201,
    );
    const ownerPrepList = await ok(
      req("GET", `/accounting/connections/${conn.id}/purchase-invoices?show=all`, undefined, owner),
    );
    expect(JSON.stringify(ownerPrepList)).toContain(northInvoice.id);
    expect(JSON.stringify(ownerPrepList)).toContain(southInvoice.id);

    const { workspace } = await ok(req("GET", "/bootstrap"));
    const northOnlyAccess = facilityAccessFromSnapshot(false, [{ id: north, cap: "full" }]);
    const prepList = await listPreparableInvoices(
      ctx.handle.db,
      workspace.id,
      conn.id,
      { offset: 0, show: "all" },
      northOnlyAccess,
    );
    expect(JSON.stringify(prepList)).toContain(northInvoice.id);
    expect(JSON.stringify(prepList)).not.toContain(southInvoice.id);
    await expect(
      getPreparableInvoice(ctx.handle.db, workspace.id, conn.id, southInvoice.id, northOnlyAccess),
    ).rejects.toMatchObject({ status: 404 });

    // Costing lot detail hides South's PO receipt AND derived receipt/invoice price from North-only member.
    const lotCost = await ok(req("GET", `/costing/lots/${sharedLotId}`, undefined, member));
    expect(lotCost.receipts).toEqual([]);
    expect(lotCost.source).toBe("missing");
    expect(lotCost.unitCost).toBeNull();
    const ownerLotCost = await ok(req("GET", `/costing/lots/${sharedLotId}`, undefined, owner));
    expect(JSON.stringify(ownerLotCost.receipts)).toContain(southOrder.id);
    expect(ownerLotCost.source).toBe("invoice");
    expect(ownerLotCost.unitCost).toBe(3);

    // Receive the remaining 9 kg on North's order so North is 100% OTIF while South is 0% (overall 50%).
    await ok(
      req("POST", `/purchasing/orders/${northOrder.id}/receipts`, {
        receivedOn: day,
        lines: [{ lineId: northOrder.lineId, outcome: "accepted", quantity: 9, locationId: northStore }],
      }),
      201,
    );

    // Supplier performance & BI supplier_otif filter to North only.
    const perfNorth = await ok(
      req("GET", `/purchasing/supplier-performance?from=${day}&to=${day}`, undefined, member),
    );
    const perfAll = await ok(
      req("GET", `/purchasing/supplier-performance?from=${day}&to=${day}`, undefined, owner),
    );
    expect(perfNorth.totals.linesDue).toBe(1);
    expect(perfNorth.totals.otifPercent).toBe(100);
    expect(perfAll.totals.linesDue).toBe(2);
    expect(perfAll.totals.otifPercent).toBe(50);

    // Warm BI cache as owner first, then verify restricted member gets only North's count.
    const biSpec = { dataset: "purchase_orders", measures: ["order_count"], groupBy: [{ dim: "facility" }] };
    const biAll = await ok(
      req("GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(biSpec))}`, undefined, owner),
    );
    expect(JSON.stringify(biAll)).toContain(south);
    const biNorth = await ok(
      req("GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(biSpec))}`, undefined, member),
    );
    expect(JSON.stringify(biNorth)).toContain(north);
    expect(JSON.stringify(biNorth)).not.toContain(south);

    // Certified BI metric supplier_otif respects member facility scope too (and cache doesn't bleed).
    const nextDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const otifSpec = {
      dataset: "certified_metrics",
      measures: ["supplier_otif"],
      period: { from: day, to: nextDay },
    };
    const otifAll = await ok(
      req("GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(otifSpec))}`, undefined, owner),
    );
    const otifNorth = await ok(
      req("GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(otifSpec))}`, undefined, member),
    );
    expect(otifAll.rows[0]?.supplier_otif).toBe(50);
    expect(otifNorth.rows[0]?.supplier_otif).toBe(100);
  });

  it("closes review regressions: link revocation, receiving replay, demand supply, reassignment, cross-site ref, archived location, moved approval", async () => {
    // 1. Signed attachment link stops working once member loses access to the PO's facility.
    await restrict([{ facilityId: north, cap: "full" }]);
    const upload = async (entityType: string, entityId: string) => {
      const form = new FormData();
      form.set("entityType", entityType);
      form.set("entityId", entityId);
      form.set("file", new File(["spec"], "spec.txt", { type: "text/plain" }));
      const res = await ctx.app.request("/v1/workspaces/acme/attachments", {
        method: "POST",
        body: form,
        headers: { cookie: owner, origin: "http://localhost:3000" },
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    const northFile = await upload("purchase_order", northOrder.id);
    const link = await ok(req("GET", `/attachments/${northFile}/link`, undefined, member));
    const linkPath = new URL(link.url).pathname.replace(/^\/api/, "");
    expect((await ctx.app.request(linkPath)).status).toBe(200);
    await restrict([{ facilityId: south, cap: "full" }]);
    expect((await ctx.app.request(linkPath)).status).toBe(404);

    // 2. Receiving commandId replay re-checks facility access after access is revoked.
    await restrict([{ facilityId: north, cap: "full" }]);
    const cmdId = newId();
    const replayOrder = await ok(
      req("POST", "/purchasing/orders", {
        supplierId,
        deliveryLocationId: northStore,
        expectedOn: day,
        lines: [{ kind: "stock", itemId: flourId, quantity: 5, unit: "kg", unitPrice: 3 }],
      }),
      201,
    );
    await ok(req("POST", `/purchasing/orders/${replayOrder.id}/send`, { orderedOn: day }));
    const payload = {
      commandId: cmdId,
      receivedOn: day,
      lines: [{ lineId: replayOrder.lines[0].id, outcome: "accepted", quantity: 2, locationId: northStore }],
    };
    await ok(req("POST", `/purchasing/orders/${replayOrder.id}/receipts`, payload, member), 201);
    await restrict([{ facilityId: south, cap: "full" }]);
    expect((await req("POST", `/purchasing/orders/${replayOrder.id}/receipts`, payload, member)).status).toBe(
      404,
    );

    // 3. Cross-site receipt does not leak North's PO reference into South's stock ledger.
    const southMoves = await ok(req("GET", `/stock/movements?locationId=${southStore}`, undefined, member));
    expect(JSON.stringify(southMoves)).not.toContain(northOrder.reference);

    // 4. Demand material plan hides South's PO from North-only member.
    await restrict([{ facilityId: north, cap: "full" }]);
    const planNorth = await ok(req("GET", "/demand/material-plan", undefined, member));
    expect(JSON.stringify(planNorth)).not.toContain(southOrder.reference);
    expect(JSON.stringify(planNorth)).not.toContain(southOrder.id);

    // 5. Reassigning a stock location is refused while an open PO delivers there.
    const reassign = await req("PUT", `/facilities/assignments/stock/${northStore}`, { facilityId: south });
    expect(reassign.status).toBe(409);
    expect((await reassign.json()).error.code).toBe("location_has_open_orders");

    // 6. An archived location at South answers 404 (not 409 naming South's location) to North-only member.
    const archivedSouthLoc = await ok(
      req("POST", "/stock/locations", { name: "Secret South Vault", facilityId: south }),
      201,
    );
    await ok(req("PATCH", `/stock/locations/${archivedSouthLoc.id}`, { status: "archived" }));
    const useArchived = await req(
      "POST",
      "/purchasing/orders",
      {
        supplierId,
        deliveryLocationId: archivedSouthLoc.id,
        lines: [{ kind: "stock", itemId: flourId, quantity: 1, unit: "kg" }],
      },
      member,
    );
    expect(useArchived.status).toBe(404);
    expect(JSON.stringify(await useArchived.json())).not.toContain("Secret South Vault");

    // 7. Moving a draft PO from North to South hides its approval notification from North-only manager.
    await ok(req("PUT", "/purchasing/settings", { sendApprovalThreshold: 10 }));
    const movable = await ok(
      req("POST", "/purchasing/orders", {
        supplierId,
        facilityId: north,
        expectedOn: day,
        lines: [{ kind: "non_stock", description: "Audit", quantity: 1, unitPrice: 100 }],
      }),
      201,
    );
    const beforeMove = await ok(req("GET", "/notifications?limit=50", undefined, member));
    expect(JSON.stringify(beforeMove)).toContain(movable.id);
    await ok(req("PATCH", `/purchasing/orders/${movable.id}`, { facilityId: south }));
    const afterMove = await ok(req("GET", "/notifications?limit=50", undefined, member));
    expect(JSON.stringify(afterMove)).not.toContain(movable.id);
    await ok(req("PUT", "/purchasing/settings", { sendApprovalThreshold: null }));

    // 8. Costing period closes require all-facilities access.
    expect((await req("GET", "/costing/closes", undefined, member)).status).toBe(403);
    expect(
      (await req("POST", "/costing/closes", { from: day, to: day, note: "Attempt" }, member)).status,
    ).toBe(403);

    // 9. Deleting an attachment on a group-only invoice emits no attachment tombstone to restricted /sync.
    const groupInv = await ok(
      req("POST", "/purchasing/invoices", {
        supplierId,
        invoiceNumber: "INV-GROUP-ATT-1",
        invoiceDate: day,
        lines: [{ kind: "charge", description: "Group audit", quantity: 1, unitPrice: 10 }],
      }),
      201,
    );
    const groupFile = await upload("purchase_invoice", groupInv.id);
    await ok(req("DELETE", `/attachments/${groupFile}`), 204);
    const syncRestricted = await ok(req("GET", "/sync?after=0&limit=1000", undefined, member));
    expect(JSON.stringify(syncRestricted)).not.toContain(groupFile);
  });
});
