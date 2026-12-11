import { newId } from "@knotworking/core";
import { despatches, syncChanges } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const ws = "/v1/workspaces/acme";
const DAY = "2026-01-15";

const okJson = async (res: Promise<Res>, status = 200) => {
  const r = await res;
  const body = await r.json();
  expect(r.status, JSON.stringify(body)).toBe(status);
  return body;
};

describe("despatch facility access", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let facA: string;
  let facB: string;
  let locA: string;
  let locB: string;
  let customerId: string;
  let itemId: string;
  let lotA: string;
  let lotB: string;

  const req = (cookie: string, method: string, path: string, json?: unknown) =>
    ctx.req(ws + path, { method, cookie, json });

  async function setScope(
    scope: "all" | "selected",
    facilities: { facilityId: string; cap?: "full" | "read" }[] = [],
  ) {
    await okJson(req(owner, "PUT", `/members/${memberId}/facility-access`, { scope, facilities }));
  }

  async function prepareAndConfirm(cookie: string, despatchId: string) {
    let d = await okJson(req(cookie, "GET", `/despatch/${despatchId}`));
    d = await okJson(
      req(cookie, "POST", `/despatch/${despatchId}/allocate`, {
        commandId: newId(),
        expectedUpdatedAt: d.updatedAt,
        note: "Allocating",
      }),
    );
    d = await okJson(
      req(cookie, "POST", `/despatch/${despatchId}/pack`, {
        commandId: newId(),
        expectedUpdatedAt: d.updatedAt,
        note: "Packing",
        packages: [
          {
            reference: "Pallet 1",
            contents: d.lines.map((l: { id: string; amount: { display: number; displayUnit: string } }) => ({
              lineId: l.id,
              quantity: l.amount.display,
              unit: l.amount.displayUnit,
            })),
          },
        ],
      }),
    );
    d = await okJson(
      req(cookie, "POST", `/despatch/${despatchId}/load-check`, {
        commandId: newId(),
        expectedUpdatedAt: d.updatedAt,
        note: "Loaded",
        vehicle: "AB12 CDE",
        carrier: "Own van",
        clean: "pass",
        secure: "pass",
        segregation: "pass",
        temperatureMode: "ambient",
        temperatureBasis: "Ambient goods",
      }),
    );
    const confirmCmd = newId();
    d = await okJson(
      req(cookie, "POST", `/despatch/${despatchId}/confirm`, {
        commandId: confirmCmd,
        expectedUpdatedAt: d.updatedAt,
      }),
    );
    return { despatch: d, confirmCmd, expectedUpdatedAt: d.updatedAt };
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await okJson(req(owner, "GET", "/bootstrap"));
    memberId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    for (const mod of [
      "items",
      "recipes",
      "stock",
      "customers",
      "despatch",
      "production",
      "sales",
      "invoicing",
      "quality",
    ]) {
      await okJson(req(owner, "PUT", `/members/${memberId}/module-access/${mod}`, { level: "manage" }));
    }
    facA = (await okJson(req(owner, "POST", "/facilities", { code: "NORTH", name: "North Depot" }), 201)).id;
    facB = (await okJson(req(owner, "POST", "/facilities", { code: "SOUTH", name: "South Depot" }), 201)).id;
    locA = (
      await okJson(req(owner, "POST", "/stock/locations", { name: "North Bay", facilityId: facA }), 201)
    ).id;
    locB = (
      await okJson(req(owner, "POST", "/stock/locations", { name: "South Bay", facilityId: facB }), 201)
    ).id;
    customerId = (
      await okJson(
        req(owner, "POST", "/customers", {
          code: "ACME-BUY",
          name: "Acme Buyer",
          address: "10 Market Road",
        }),
        201,
      )
    ).id;
    itemId = (
      await okJson(
        req(owner, "POST", "/items", {
          code: "FG-CAKE",
          name: "Finished Cake",
          type: "finished",
          unit: "each",
        }),
        201,
      )
    ).id;
    lotA = (
      await okJson(
        req(owner, "POST", "/stock/receipts", {
          locationId: locA,
          itemId,
          quantity: 100,
          unit: "each",
          receivedOn: DAY,
          reason: "Opening stock",
        }),
        201,
      )
    ).id;
    lotB = (
      await okJson(
        req(owner, "POST", "/stock/receipts", {
          locationId: locB,
          itemId,
          quantity: 100,
          unit: "each",
          receivedOn: DAY,
          reason: "Opening stock",
        }),
        201,
      )
    ).id;
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  it("enforces same-facility line invariants and rejects archived facilities", async () => {
    await setScope("all");
    // Mixed-facility lines fail with 409 facility_mismatch.
    const mixed = await req(owner, "POST", "/despatch", {
      customerId,
      despatchedOn: DAY,
      lines: [
        { lotId: lotA, locationId: locA, quantity: 1, unit: "each" },
        { lotId: lotB, locationId: locB, quantity: 1, unit: "each" },
      ],
    });
    expect(mixed.status).toBe(409);
    expect((await mixed.json()).error.code).toBe("facility_mismatch");

    // Explicit facilityId conflicting with line location fails with 409 facility_mismatch.
    const wrongFac = await req(owner, "POST", "/despatch", {
      facilityId: facA,
      customerId,
      despatchedOn: DAY,
      lines: [{ lotId: lotB, locationId: locB, quantity: 1, unit: "each" }],
    });
    expect(wrongFac.status).toBe(409);
    expect((await wrongFac.json()).error.code).toBe("facility_mismatch");

    // Archived facility refuses new drafts.
    const archFac = (await okJson(req(owner, "POST", "/facilities", { code: "OLD", name: "Old Site" }), 201))
      .id;
    const archLoc = (
      await okJson(req(owner, "POST", "/stock/locations", { name: "Old Bay", facilityId: archFac }), 201)
    ).id;
    await okJson(req(owner, "PATCH", `/facilities/${archFac}`, { status: "archived" }));
    const atArchived = await req(owner, "POST", "/despatch", {
      facilityId: archFac,
      customerId,
      despatchedOn: DAY,
      lines: [{ lotId: lotA, locationId: archLoc, quantity: 1, unit: "each" }],
    });
    expect(atArchived.status).toBe(409);
    expect((await atArchived.json()).error.code).toBe("facility_archived");
  });

  it("isolates lists, reads, operations, read-only caps, and trace/incident routes", async () => {
    const dA = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotA, locationId: locA, quantity: 5, unit: "each" }],
      }),
      201,
    );
    expect(dA.facilityId).toBe(facA);
    const dB = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotB, locationId: locB, quantity: 5, unit: "each" }],
      }),
      201,
    );
    expect(dB.facilityId).toBe(facB);

    await setScope("selected", [{ facilityId: facA, cap: "full" }]);

    // List and facilityIds filter cannot widen to B.
    const listAll = await okJson(req(member, "GET", "/despatch"));
    expect(listAll.despatches.map((d: { id: string }) => d.id)).toContain(dA.id);
    expect(listAll.despatches.map((d: { id: string }) => d.id)).not.toContain(dB.id);
    const listB = await okJson(req(member, "GET", `/despatch?facilityIds=${facB}`));
    expect(listB.despatches).toEqual([]);

    // Direct get, operations, edit, and writes on B answer 404.
    expect((await req(member, "GET", `/despatch/${dB.id}`)).status).toBe(404);
    expect((await req(member, "GET", `/despatch/${dB.id}/operations`)).status).toBe(404);
    expect(
      (
        await req(member, "PUT", `/despatch/${dB.id}`, {
          customerId,
          despatchedOn: DAY,
          lines: [{ lotId: lotA, locationId: locA, quantity: 1, unit: "each" }],
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(member, "POST", `/despatch/${dB.id}/allocate`, {
          commandId: newId(),
          expectedUpdatedAt: dB.updatedAt,
          note: "Probe",
        })
      ).status,
    ).toBe(404);

    // Trace, impact, recipients, and quality incidents require all facilities.
    expect((await req(member, "GET", `/despatch/lots/${lotA}/recipients`)).status).toBe(403);
    expect((await req(member, "GET", `/despatch/lots/${lotA}/impact`)).status).toBe(403);
    expect((await req(member, "GET", `/despatch/lots/${lotA}/impact.csv`)).status).toBe(403);
    expect((await req(member, "GET", "/quality/incidents")).status).toBe(403);

    // Read-only cap at A lets member read A, blocks all writes with 403 facility_read_only.
    await setScope("selected", [{ facilityId: facA, cap: "read" }]);
    expect((await req(member, "GET", `/despatch/${dA.id}`)).status).toBe(200);
    expect((await req(member, "GET", `/despatch/${dA.id}/operations`)).status).toBe(200);
    const createRo = await req(member, "POST", "/despatch", {
      customerId,
      despatchedOn: DAY,
      lines: [{ lotId: lotA, locationId: locA, quantity: 1, unit: "each" }],
    });
    expect(createRo.status).toBe(403);
    expect((await createRo.json()).error.code).toBe("facility_read_only");
    const allocRo = await req(member, "POST", `/despatch/${dA.id}/allocate`, {
      commandId: newId(),
      expectedUpdatedAt: dA.updatedAt,
      note: "Try allocate",
    });
    expect(allocRo.status).toBe(403);
    expect((await allocRo.json()).error.code).toBe("facility_read_only");
  });

  it("keeps defaulted history group-only and invalidates the old facility when a clean draft moves", async () => {
    const payload = {
      customerId,
      despatchedOn: DAY,
      lines: [{ lotId: lotA, locationId: locA, quantity: 1, unit: "each" }],
    };
    const legacy = await okJson(req(owner, "POST", "/despatch", payload), 201);
    await ctx.handle.db
      .update(despatches)
      .set({ facilityDefaulted: true })
      .where(eq(despatches.id, legacy.id));
    await ctx.handle.db
      .update(syncChanges)
      .set({ facilityId: null })
      .where(eq(syncChanges.entityId, legacy.id));
    await setScope("selected", [{ facilityId: facA }]);
    expect((await req(member, "GET", `/despatch/${legacy.id}`)).status).toBe(404);
    expect((await okJson(req(member, "GET", "/despatch"))).despatches).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: legacy.id })]),
    );
    const synced = await okJson(req(member, "GET", "/sync?after=0&limit=500"));
    expect(synced.changes).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ entityId: legacy.id })]),
    );

    const draft = await okJson(req(owner, "POST", "/despatch", payload), 201);
    const current = await okJson(req(member, "GET", "/bootstrap"));
    const moved = await okJson(
      req(owner, "PUT", `/despatch/${draft.id}`, {
        ...payload,
        lines: [{ lotId: lotB, locationId: locB, quantity: 1, unit: "each" }],
      }),
    );
    expect(moved.facilityId).toBe(facB);
    expect((await req(member, "GET", `/despatch/${draft.id}`)).status).toBe(404);
    const delta = await okJson(req(member, "GET", `/sync?after=${current.cursor}`));
    expect(delta.changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ entity: "facility_scope", entityId: facA })]),
    );
  });

  it("re-authorizes ledger command replays after access revocation and blocks incident linking when restricted", async () => {
    await setScope("selected", [{ facilityId: facA, cap: "full" }]);
    const draft = await okJson(
      req(member, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotA, locationId: locA, quantity: 4, unit: "each" }],
      }),
      201,
    );
    const allocCmd = newId();
    const allocated = await okJson(
      req(member, "POST", `/despatch/${draft.id}/allocate`, {
        commandId: allocCmd,
        expectedUpdatedAt: draft.updatedAt,
        note: "Allocated",
      }),
    );
    const packed = await okJson(
      req(member, "POST", `/despatch/${draft.id}/pack`, {
        commandId: newId(),
        expectedUpdatedAt: allocated.updatedAt,
        note: "Packed",
        packages: [
          {
            reference: "Pallet A",
            contents: [{ lineId: draft.lines[0].id, quantity: 4, unit: "each" }],
          },
        ],
      }),
    );
    const loaded = await okJson(
      req(member, "POST", `/despatch/${draft.id}/load-check`, {
        commandId: newId(),
        expectedUpdatedAt: packed.updatedAt,
        note: "Loaded",
        vehicle: "XY12 ZZZ",
        carrier: "Own van",
        clean: "pass",
        secure: "pass",
        segregation: "pass",
        temperatureMode: "ambient",
        temperatureBasis: "Ambient",
      }),
    );
    const confirmCmd = newId();
    await okJson(
      req(member, "POST", `/despatch/${draft.id}/confirm`, {
        commandId: confirmCmd,
        expectedUpdatedAt: loaded.updatedAt,
      }),
    );

    // Linking a quality incident on a return requires all_facilities.
    const incReturn = await req(member, "POST", `/despatch/${draft.id}/returns`, {
      commandId: newId(),
      lineId: draft.lines[0].id,
      quantity: 1,
      unit: "each",
      locationId: locA,
      receivedOn: DAY,
      reason: "Damaged",
      condition: "Crushed",
      incidentId: newId(),
    });
    expect(incReturn.status).toBe(403);
    expect((await incReturn.json()).error.code).toBe("facility_scope_required");

    // Receive a normal return at A.
    const retCmd = newId();
    const ops = await okJson(
      req(member, "POST", `/despatch/${draft.id}/returns`, {
        commandId: retCmd,
        lineId: draft.lines[0].id,
        quantity: 1,
        unit: "each",
        locationId: locA,
        receivedOn: DAY,
        reason: "Damaged",
        condition: "Crushed",
      }),
      201,
    );
    expect(ops.returns).toHaveLength(1);

    const crossSite = await okJson(
      req(owner, "POST", `/despatch/${draft.id}/returns`, {
        commandId: newId(),
        lineId: draft.lines[0].id,
        quantity: 1,
        unit: "each",
        locationId: locB,
        receivedOn: DAY,
        reason: "Refused",
        condition: "Sealed",
      }),
      201,
    );
    expect(crossSite.returns).toHaveLength(2);
    const visible = await okJson(req(member, "GET", `/despatch/${draft.id}/operations`));
    expect(visible.returns.map((row: { id: string }) => row.id)).toEqual([ops.returns[0].id]);

    // Revoke A access (restrict member to B only) and replay commands — must NOT return cached data!
    await setScope("selected", [{ facilityId: facB, cap: "full" }]);
    expect(
      (
        await req(member, "POST", `/despatch/${draft.id}/allocate`, {
          commandId: allocCmd,
          expectedUpdatedAt: draft.updatedAt,
          note: "Allocated",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(member, "POST", `/despatch/${draft.id}/confirm`, {
          commandId: confirmCmd,
          expectedUpdatedAt: loaded.updatedAt,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(member, "POST", `/despatch/${draft.id}/returns`, {
          commandId: retCmd,
          lineId: draft.lines[0].id,
          quantity: 1,
          unit: "each",
          locationId: locA,
          receivedOn: DAY,
          reason: "Damaged",
          condition: "Crushed",
        })
      ).status,
    ).toBe(404);

    // Downgrade A to read-only: replaying confirm answers 403 facility_read_only.
    await setScope("selected", [{ facilityId: facA, cap: "read" }]);
    const replayRo = await req(member, "POST", `/despatch/${draft.id}/confirm`, {
      commandId: confirmCmd,
      expectedUpdatedAt: loaded.updatedAt,
    });
    expect(replayRo.status).toBe(403);
    expect((await replayRo.json()).error.code).toBe("facility_read_only");
  });

  it("blocks moving locations used by draft despatches and redacts hidden despatch references after post-confirm moves", async () => {
    const moveLoc = (
      await okJson(req(owner, "POST", "/stock/locations", { name: "Movable Bay", facilityId: facB }), 201)
    ).id;
    const lotMove = (
      await okJson(
        req(owner, "POST", "/stock/receipts", {
          locationId: moveLoc,
          itemId,
          quantity: 10,
          unit: "each",
          receivedOn: DAY,
          reason: "Opening stock",
        }),
        201,
      )
    ).id;
    const draft = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotMove, locationId: moveLoc, quantity: 3, unit: "each" }],
      }),
      201,
    );

    // Moving moveLoc to facA while draft is open fails with 409 location_has_draft_despatches.
    const blocked = await req(owner, "PUT", `/facilities/assignments/stock/${moveLoc}`, {
      facilityId: facA,
    });
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error.code).toBe("location_has_draft_despatches");

    // Confirm the despatch at B and receive a return into moveLoc.
    const { despatch: confirmed } = await prepareAndConfirm(owner, draft.id);
    const ops = await okJson(
      req(owner, "POST", `/despatch/${confirmed.id}/returns`, {
        commandId: newId(),
        lineId: confirmed.lines[0].id,
        quantity: 1,
        unit: "each",
        locationId: moveLoc,
        receivedOn: DAY,
        reason: "Refused",
        condition: "Intact",
      }),
      201,
    );
    const returnLotId = ops.returns[0].lotId as string;

    // Now move moveLoc from B to A (confirmed despatches are historical).
    await okJson(req(owner, "PUT", `/facilities/assignments/stock/${moveLoc}`, { facilityId: facA }));

    // Restricted member at A sees moveLoc's movements, but B's despatch reference & returnedFrom are redacted!
    await setScope("selected", [{ facilityId: facA, cap: "full" }]);
    const movs = await okJson(req(member, "GET", `/stock/movements?locationId=${moveLoc}`));
    const despMov = movs.movements.find((m: { type: string }) => m.type === "despatch");
    const retMov = movs.movements.find((m: { type: string }) => m.type === "customer_return");
    expect(despMov).toBeTruthy();
    expect(despMov.reference).toBeNull();
    expect(retMov).toBeTruthy();
    expect(retMov.reference).toBeNull();

    const retLot = await okJson(req(member, "GET", `/stock/lots/${returnLotId}`));
    expect(retLot.returnedFrom).toBeNull();
    expect(
      retLot.movements.find((m: { type: string }) => m.type === "customer_return")?.reference,
    ).toBeNull();

    // All-facilities owner still sees the reference and returnedFrom.
    const ownerRetLot = await okJson(req(owner, "GET", `/stock/lots/${returnLotId}`));
    expect(ownerRetLot.returnedFrom).toMatchObject({ lotId: lotMove });
    expect(ownerRetLot.movements.find((m: { type: string }) => m.type === "customer_return")?.reference).toBe(
      confirmed.reference,
    );
  });

  it("scopes sales fulfilments, customer invoicing from despatches, and order-status customer links", async () => {
    await setScope("all");
    // Create and confirm a sales order for 10 units.
    const order = await okJson(
      req(owner, "POST", "/sales/orders", {
        commandId: newId(),
        kind: "order",
        document: {
          customerId,
          currency: "GBP",
          lines: [{ itemId, quantity: 10, unit: "each", unitPrice: 5, dueOn: DAY }],
        },
      }),
      201,
    );
    const confirmedOrder = await okJson(
      req(owner, "POST", `/sales/orders/${order.id}/confirm`, {
        commandId: newId(),
        expectedRevision: order.revision,
        reason: "Confirmed",
      }),
    );
    const orderLineId = confirmedOrder.lines[0].id as string;

    // Create & confirm despatches at A (linked) and B (linked + standalone).
    const dA = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotA, locationId: locA, quantity: 3, unit: "each" }],
      }),
      201,
    );
    const { despatch: confA } = await prepareAndConfirm(owner, dA.id);
    const dB = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotB, locationId: locB, quantity: 4, unit: "each" }],
      }),
      201,
    );
    const { despatch: confB } = await prepareAndConfirm(owner, dB.id);
    const dBStandalone = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotB, locationId: locB, quantity: 2, unit: "each" }],
      }),
      201,
    );
    const { despatch: confBStandalone } = await prepareAndConfirm(owner, dBStandalone.id);

    // Owner links A and B to the sales order.
    const linked1 = await okJson(
      req(owner, "POST", `/sales/orders/${order.id}/fulfilments`, {
        commandId: newId(),
        expectedRevision: confirmedOrder.revision,
        orderLineId,
        despatchLineId: confA.lines[0].id,
        reason: "Shipped from North",
      }),
    );
    const linked2 = await okJson(
      req(owner, "POST", `/sales/orders/${order.id}/fulfilments`, {
        commandId: newId(),
        expectedRevision: linked1.revision,
        orderLineId,
        despatchLineId: confB.lines[0].id,
        reason: "Shipped from South",
      }),
    );
    const ownerFulf = await okJson(req(owner, "GET", `/sales/orders/${order.id}/fulfilments`));
    const linkBId = ownerFulf.links.find((l: { despatchId: string }) => l.despatchId === confB.id)
      .id as string;

    // Restrict member to A only.
    await setScope("selected", [{ facilityId: facA, cap: "full" }]);

    // Sales fulfilments hide B's link and B's shipped total.
    const memberFulf = await okJson(req(member, "GET", `/sales/orders/${order.id}/fulfilments`));
    expect(memberFulf.links.map((l: { despatchId: string }) => l.despatchId)).toEqual([confA.id]);
    expect(memberFulf.total).toBe(1);
    expect(memberFulf.lines[0].shipped).toBe(3);

    // Member cannot link B's standalone despatch line or void B's link.
    expect(
      (
        await req(member, "POST", `/sales/orders/${order.id}/fulfilments`, {
          commandId: newId(),
          expectedRevision: linked2.revision,
          orderLineId,
          despatchLineId: confBStandalone.lines[0].id,
          reason: "Probe B",
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req(member, "POST", `/sales/orders/${order.id}/fulfilments/${linkBId}/void`, {
          commandId: newId(),
          expectedRevision: linked2.revision,
          reason: "Probe void B",
        })
      ).status,
    ).toBe(404);

    // Customer invoicing can bill deliveries at visible facilities only.
    expect(
      (
        await req(member, "POST", "/invoicing", {
          commandId: newId(),
          kind: "despatch",
          sourceId: confBStandalone.id,
          date: DAY,
          dueDate: DAY,
        })
      ).status,
    ).toBe(404);
    const salesInput = { commandId: newId(), kind: "sales", sourceId: order.id, date: DAY, dueDate: DAY };
    const salesInv = await okJson(req(member, "POST", "/invoicing", salesInput), 201);
    expect(salesInv.lines.map((l: { sourceLineId: string }) => l.sourceLineId)).toEqual([confA.lines[0].id]);
    await setScope("selected", [{ facilityId: facB }]);
    expect((await req(member, "POST", "/invoicing", salesInput)).status).toBe(404);
    await setScope("selected", [{ facilityId: facA }]);

    // Invoicing replay after losing access to A's despatch returns 404 (not cached draft).
    const dAStandalone = await okJson(
      req(owner, "POST", "/despatch", {
        customerId,
        despatchedOn: DAY,
        lines: [{ lotId: lotA, locationId: locA, quantity: 1, unit: "each" }],
      }),
      201,
    );
    const { despatch: confAStandalone } = await prepareAndConfirm(owner, dAStandalone.id);
    const invCmd = newId();
    const invoice = await okJson(
      req(member, "POST", "/invoicing", {
        commandId: invCmd,
        kind: "despatch",
        sourceId: confAStandalone.id,
        date: DAY,
        dueDate: DAY,
      }),
      201,
    );
    await setScope("selected", [{ facilityId: facB, cap: "full" }]);
    expect(
      (
        await req(member, "POST", "/invoicing", {
          commandId: invCmd,
          kind: "despatch",
          sourceId: confAStandalone.id,
          date: DAY,
          dueDate: DAY,
        })
      ).status,
    ).toBe(404);

    expect((await req(member, "GET", `/invoicing/${invoice.id}`)).status).toBe(404);
    expect((await req(member, "GET", `/invoicing/${invoice.id}/pdf`)).status).toBe(404);
    const invoices = await okJson(req(member, "GET", "/invoicing"));
    expect(invoices.documents.map((row: { id: string }) => row.id)).not.toContain(invoice.id);
    await setScope("selected", [{ facilityId: facA }]);
    expect((await req(member, "GET", `/invoicing/${invoice.id}`)).status).toBe(200);
    await setScope("selected", [{ facilityId: facB }]);

    // Order-status customer link issued by restricted member omits cross-site delivery summary.
    const linkRes = await okJson(
      req(member, "POST", `/customer-links/order-status/${order.id}`, {
        expectedRevision: linked2.revision,
        expiresInHours: 24,
      }),
      201,
    );
    const token = new URL(linkRes.url).hash.slice(1);
    const pub = await okJson(
      ctx.req("/v1/public/customer-links/view", {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(pub.view.delivery).toBeNull();
  });
});
