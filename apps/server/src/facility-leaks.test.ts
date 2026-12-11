import {
  facilityScopedEntities,
  facilityScopeOf,
  isScopedClass,
  platformFacilityScope,
  type SyncEntityType,
} from "@knotworking/core";
import { notifications } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attachmentTargetRegistry } from "./services/attachment-targets";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

/**
 * The facility leak suite (docs/plans/multi-site.md, section 10), generated from the registry.
 *
 * It seeds facilities A and B, a member restricted to A, an all-facilities member and an owner's
 * API token narrowed to A, then creates one record of every scoped entity at each facility through
 * its fixture and asserts that nothing at B reaches the A-only viewers through any surface: list,
 * get (404), write (404), bootstrap and `/sync`, plus the surfaces a fixture declares (search,
 * exports and CSV, BI, MCP) and the platform's notifications and attachments. The all-facilities
 * member sees both, so a fixture can't pass by returning nothing.
 *
 * Every entity a module declares `required`, `optional` or `derived` (core `facilityScope`), and
 * every scoped platform entity, needs a fixture here: the suite fails otherwise. A fixture names
 * every surface, either with a check or with the reason it doesn't apply, so a phase can't skip
 * one by leaving it out.
 */

type Viewer = "restricted" | "token" | "everyone";
interface Harness {
  ctx: TestCtx;
  req(viewer: Viewer | "owner", method: string, path: string, json?: unknown): Promise<Res>;
}
type Surface = ((h: Harness, at: { a: string; b: string }) => Promise<void>) | `n/a: ${string}`;

interface LeakFixture {
  /** Creates one record at `facilityId`, as the owner; returns its id. */
  create(h: Harness, facilityId: string): Promise<string>;
  /** A list route below the workspace whose JSON mentions each visible record's id. */
  list: string | `n/a: ${string}`;
  /** A route reading one record. */
  get: ((id: string) => string) | `n/a: ${string}`;
  /** A write to one record that a restricted member could otherwise make. */
  write: ((id: string) => { method: string; path: string; json?: unknown }) | `n/a: ${string}`;
  /** The bootstrap collection that holds the entity. */
  bootstrap: string | `n/a: ${string}`;
  search: Surface;
  exports: Surface;
  bi: Surface;
  mcp: Surface;
}

const FIXTURES: Partial<Record<SyncEntityType, LeakFixture>> = {
  stock_location: {
    create: async (h, facilityId) => {
      const res = await h.req("owner", "POST", "/stock/locations", { name: "Store", facilityId });
      expect(res.status).toBe(201);
      return (await res.json()).id;
    },
    list: "/stock/locations",
    get: "n/a: locations are read via the list",
    write: (id) => ({ method: "PATCH", path: `/stock/locations/${id}`, json: { name: "Changed" } }),
    bootstrap: "n/a: stock is fetched on demand",
    search: "n/a: stock locations are not indexed for search",
    exports: "n/a: locations have no export",
    bi: async (h, ids) => {
      const spec = {
        dataset: "stock_movements",
        measures: ["movement_count"],
        groupBy: [{ dim: "location" }],
      };
      for (const viewer of ["everyone", "restricted", "token"] as const) {
        const res = await h.req(viewer, "GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`);
        expect(res.status).toBe(200);
        const result = JSON.stringify(await res.json());
        expect(result).toContain(ids.a);
        expect(result.includes(ids.b)).toBe(viewer === "everyone");
      }
    },
    mcp: "n/a: list_stock_locations uses the token list route exercised above",
  },
  stock_movement: {
    create: async (h, facilityId) => {
      const loc = (await (await h.req("owner", "GET", "/stock/locations")).json()).locations.find(
        (l: { facilityId: string }) => l.facilityId === facilityId,
      );
      const item = await h.req("owner", "POST", "/items", {
        code: facilityId.slice(-12),
        name: "Ingredient",
        type: "ingredient",
        unit: "kg",
      });
      const receipt = await h.req("owner", "POST", "/stock/receipts", {
        locationId: loc.id,
        itemId: (await item.json()).id,
        quantity: 1,
        unit: "kg",
        receivedOn: "2026-01-01",
      });
      expect(receipt.status).toBe(201);
      return (await receipt.json()).movements[0].id;
    },
    list: "/stock/movements",
    get: "n/a: movements are read via the ledger",
    write: "n/a: movements are append-only",
    bootstrap: "n/a: stock is fetched on demand",
    search: "n/a: movements are not indexed for search",
    exports: async (h) => {
      expect((await h.req("restricted", "GET", "/costing/export.csv")).status).toBe(403);
    },
    bi: "n/a: stock location fixture checks the grouped movement dataset",
    mcp: "n/a: movement listing goes through the token ledger route exercised above",
  },
  facility: {
    // The facility itself is the record: "at B" is B.
    create: async (_h, facilityId) => facilityId,
    list: "/facilities",
    get: (id) => `/facilities/${id}`,
    write: "n/a: only owners and admins change facilities, and they always see every facility",
    bootstrap: "facilities",
    search: "n/a: facilities aren't a search kind",
    exports: "n/a: the register has no export",
    bi: "n/a: no dataset reads facilities yet",
    mcp: "n/a: MCP reads facilities through GET /facilities (part B), covered by the token viewer",
  },
};

// ─── Production fixtures: one line and its records at each facility ─────────

const DAY = "2026-01-05";
const productionCache = new Map<string, string>();
/** Runs `make` once per key, so fixtures share a facility's line, batches and lots. */
async function once(key: string, make: () => Promise<string>): Promise<string> {
  const hit = productionCache.get(key);
  if (hit) return hit;
  const id = await make();
  productionCache.set(key, id);
  return id;
}
/** A successful response's body (creates answer 200 or 201 by route). */
async function created(res: Promise<Res>) {
  const r = await res;
  const body = await r.json();
  expect(r.ok, JSON.stringify(body)).toBe(true);
  return body;
}
/** The owner's newest sync change of an entity: the id of a record a route doesn't return. */
async function newest(h: Harness, entity: SyncEntityType): Promise<string> {
  let after = "0";
  let id: string | undefined;
  for (;;) {
    const page = await created(h.req("owner", "GET", `/sync?after=${after}&limit=1000`));
    for (const c of page.changes as { entity: string; entityId: string }[])
      if (c.entity === entity) id = c.entityId;
    if (!page.hasMore) break;
    after = page.cursor;
  }
  expect(id, entity).toBeTruthy();
  return id!;
}
const ingredientId = (h: Harness) =>
  once("ingredient", async () => {
    const item = { code: "LEAK-FLOUR", name: "Flour", type: "ingredient", unit: "kg" };
    return (await created(h.req("owner", "POST", "/items", item))).id;
  });
const recipeId = (h: Harness) =>
  once("recipe", async () => {
    const product = await created(
      h.req("owner", "POST", "/items", { code: "LEAK-LOAF", name: "Loaf", type: "finished", unit: "each" }),
    );
    const recipe = await created(
      h.req("owner", "POST", "/recipes", {
        code: "LEAK-LOAF",
        name: "Loaf",
        outputItemId: product.id,
        draft: {
          yieldQuantity: 1,
          yieldUnit: "each",
          lines: [{ itemId: await ingredientId(h), quantity: 1, unit: "kg" }],
        },
      }),
    );
    await created(h.req("owner", "POST", `/recipes/${recipe.id}/draft/approve`));
    return recipe.id;
  });
const storeAt = (h: Harness, facilityId: string) =>
  once(
    `store:${facilityId}`,
    async () =>
      (
        await created(
          h.req("owner", "POST", "/stock/locations", { name: `Bakery ${facilityId.slice(-8)}`, facilityId }),
        )
      ).id,
  );
const lotAt = (h: Harness, facilityId: string) =>
  once(`lot:${facilityId}`, async () => {
    const receipt = await created(
      h.req("owner", "POST", "/stock/receipts", {
        locationId: await storeAt(h, facilityId),
        itemId: await ingredientId(h),
        quantity: 5,
        unit: "kg",
        receivedOn: DAY,
      }),
    );
    return receipt.id;
  });
const lineAt = (h: Harness, facilityId: string) =>
  once(
    `line:${facilityId}`,
    async () =>
      (
        await created(
          h.req("owner", "POST", "/production/lines", { name: `Oven ${facilityId.slice(-8)}`, facilityId }),
        )
      ).id,
  );
const facilityOfBatch = new Map<string, string>();
const planBatch = async (h: Harness, facilityId: string) => {
  const batch = await created(
    h.req("owner", "POST", "/production/batches", {
      recipeId: await recipeId(h),
      batches: 1,
      plannedOn: DAY,
      lineId: await lineAt(h, facilityId),
      outputLocationId: await storeAt(h, facilityId),
    }),
  );
  facilityOfBatch.set(batch.id, facilityId);
  return batch.id as string;
};
const batchAt = (h: Harness, facilityId: string) =>
  once(`batch:${facilityId}`, () => planBatch(h, facilityId));
/** A started batch, for records, rejects, labour and packing. */
const runningAt = (h: Harness, facilityId: string) =>
  once(`running:${facilityId}`, async () => {
    const id = await planBatch(h, facilityId);
    await created(h.req("owner", "POST", `/production/batches/${id}/start`, {}));
    return id;
  });
/** Packing needs the recipe's approved label: drafted by a member, approved by the owner. */
const labelId = (h: Harness) =>
  once("label", async () => {
    const label = await created(
      h.req("restricted", "POST", "/labelling/labels", {
        recipeId: await recipeId(h),
        includeNutrition: false,
      }),
    );
    await created(h.req("owner", "POST", `/labelling/labels/${label.id}/approve`));
    return label.id;
  });
const packingRunAt = (h: Harness, facilityId: string) =>
  once(`packing:${facilityId}`, async () => {
    const batch = await runningAt(h, facilityId);
    await created(
      h.req("owner", "POST", `/production/batches/${batch}/packing`, {
        labelId: await labelId(h),
        expectedDateCode: "BB 01 FEB 2026",
        detectorRequired: false,
      }),
    );
    return newest(h, "production_packing_run");
  });
const deviceAt = (h: Harness, facilityId: string) =>
  once(`device:${facilityId}`, async () => {
    const device = await created(
      h.req("owner", "POST", "/production/devices", {
        code: `SC-${facilityId.slice(-6)}`,
        name: "Scale",
        kind: "scale",
        unit: "g",
        lineId: await lineAt(h, facilityId),
      }),
    );
    return device.id ?? newest(h, "production_device");
  });

/** For a fixture whose records are only read or written through their line or batch. */
const via = (anchor: string) =>
  ({
    list: `n/a: read through their ${anchor}, whose fixture checks the list`,
    get: `n/a: read through their ${anchor}, whose fixture checks the get`,
    bootstrap: "n/a: production is fetched on demand",
    search: "n/a: production is not indexed for search",
    exports: "n/a: production has no export",
    bi: "n/a: the production_batch fixture checks the production_batches dataset",
    mcp: `n/a: MCP reads them through their ${anchor}'s token routes, exercised above`,
  }) as const;
const productionSurfaces = {
  bootstrap: "n/a: production is fetched on demand",
  search: "n/a: production is not indexed for search",
  exports: "n/a: production has no export",
  bi: "n/a: the production_batch fixture checks the production_batches dataset",
} as const;

const PRODUCTION_FIXTURES: Partial<Record<SyncEntityType, LeakFixture>> = {
  production_line: {
    create: lineAt,
    list: "/production/lines",
    get: "n/a: lines are read via the list",
    write: (id) => ({ method: "PATCH", path: `/production/lines/${id}`, json: { name: "Changed" } }),
    ...productionSurfaces,
    mcp: "n/a: list_production_lines calls GET /production/lines, exercised by the token viewer",
  },
  production_batch: {
    create: batchAt,
    list: "/production/batches",
    get: (id) => `/production/batches/${id}`,
    write: (id) => ({ method: "PATCH", path: `/production/batches/${id}`, json: { notes: "Changed" } }),
    ...productionSurfaces,
    bi: async (h, ids) => {
      const spec = {
        dataset: "production_batches",
        measures: ["batch_count"],
        groupBy: [{ dim: "facility" }],
      };
      const [atA, atB] = [facilityOfBatch.get(ids.a)!, facilityOfBatch.get(ids.b)!];
      for (const viewer of ["everyone", "restricted", "token"] as const) {
        const res = await h.req(viewer, "GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`);
        const result = JSON.stringify(await res.json());
        expect(res.status, result).toBe(200);
        expect(result, viewer).toContain(atA);
        expect(result.includes(atB), viewer).toBe(viewer === "everyone");
      }
    },
    mcp: "n/a: list_ and get_production_batch call the token routes exercised above",
  },
  production_record: {
    create: async (h, facilityId) => {
      const batch = await runningAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/batches/${batch}/output`, { quantity: 1, unit: "each" }),
      );
      return newest(h, "production_record");
    },
    ...via("batch"),
    write: "n/a: reversing a record is person-only; see the person-only production writes check",
  },
  production_line_recipe: {
    create: async (h, facilityId) => {
      const line = await lineAt(h, facilityId);
      await created(
        h.req("owner", "PUT", `/production/lines/${line}/recipes/${await recipeId(h)}`, {
          rate: 10,
          unit: "each",
        }),
      );
      return newest(h, "production_line_recipe");
    },
    ...via("line"),
    write: "n/a: rates are set through their line (PUT /production/lines/:id/recipes/:recipeId)",
  },
  production_reservation: {
    create: async (h, facilityId) => {
      const batch = await batchAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/batches/${batch}/reservations`, {
          lines: [
            {
              lotId: await lotAt(h, facilityId),
              locationId: await storeAt(h, facilityId),
              quantity: 1,
              unit: "kg",
            },
          ],
        }),
      );
      return newest(h, "production_reservation");
    },
    ...via("batch"),
    list: "/production/reservations",
    write: (id) => ({ method: "PATCH", path: `/production/reservations/${id}`, json: { expiresOn: null } }),
  },
  production_non_working_day: {
    create: async (h, facilityId) => {
      const lineId = await lineAt(h, facilityId);
      await created(h.req("owner", "POST", "/production/calendar", { from: DAY, lineId }));
      return newest(h, "production_non_working_day");
    },
    ...via("line"),
    list: `/production/calendar?from=${DAY}&to=${DAY}`,
    write: (id) => ({ method: "DELETE", path: `/production/calendar/${id}` }),
  },
  production_line_shift: {
    create: async (h, facilityId) => {
      const line = await lineAt(h, facilityId);
      await created(
        h.req("owner", "PUT", `/production/lines/${line}/shifts`, {
          shifts: [{ name: "Early", weekdays: [1, 2, 3, 4, 5], start: "06:00", end: "14:00" }],
        }),
      );
      return newest(h, "production_line_shift");
    },
    ...via("line"),
    write: "n/a: shifts are replaced through their line (PUT /production/lines/:id/shifts)",
  },
  production_changeover: {
    create: async (h, facilityId) => {
      const line = await lineAt(h, facilityId);
      await created(
        h.req("owner", "PUT", `/production/lines/${line}/changeovers`, {
          rules: [{ fromRecipeId: await recipeId(h), toRecipeId: null, minutes: 15 }],
        }),
      );
      return newest(h, "production_changeover");
    },
    ...via("line"),
    write: "n/a: changeover rules are replaced through their line (PUT /production/lines/:id/changeovers)",
  },
  production_downtime: {
    create: async (h, facilityId) => {
      const lineId = await lineAt(h, facilityId);
      await created(
        h.req("owner", "POST", "/production/downtime", {
          lineId,
          date: DAY,
          minutes: 10,
          reason: "cleaning",
        }),
      );
      return newest(h, "production_downtime");
    },
    ...via("line"),
    list: `/production/downtime?from=${DAY}&to=${DAY}`,
    write: "n/a: voiding is person-only; see the person-only production writes check",
  },
  production_reject: {
    create: async (h, facilityId) => {
      const batch = await runningAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/batches/${batch}/rejects`, {
          quantity: 1,
          unit: "each",
          reason: "setup_waste",
        }),
      );
      return newest(h, "production_reject");
    },
    ...via("batch"),
    write: "n/a: voiding is person-only; see the person-only production writes check",
  },
  production_labour: {
    create: async (h, facilityId) => {
      const batch = await runningAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/batches/${batch}/labour`, { people: 2, minutes: 30 }),
      );
      return newest(h, "production_labour");
    },
    ...via("batch"),
    write: "n/a: voiding is person-only; see the person-only production writes check",
  },
  production_packing_run: {
    create: packingRunAt,
    ...via("batch"),
    write: (id) => ({
      method: "POST",
      path: `/production/packing/${id}/checks`,
      json: { kind: "line_clearance", items: {}, failureAction: "Line cleared again" },
    }),
  },
  production_packing_check: {
    create: async (h, facilityId) => {
      const run = await packingRunAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/packing/${run}/checks`, {
          kind: "line_clearance",
          items: {},
          failureAction: "Line cleared again",
        }),
      );
      return newest(h, "production_packing_check");
    },
    ...via("batch"),
    write: "n/a: voiding is person-only; see the person-only production writes check",
  },
  production_device: {
    create: deviceAt,
    ...via("line"),
    list: "/production/devices",
    write: (id) => ({ method: "PATCH", path: `/production/devices/${id}`, json: { name: "Changed" } }),
  },
  production_device_reading: {
    create: async (h, facilityId) => {
      const device = await deviceAt(h, facilityId);
      await created(
        h.req("owner", "POST", `/production/devices/${device}/readings`, {
          readings: [{ readingId: "1", takenAt: new Date().toISOString(), value: 250, unit: "g" }],
        }),
      );
      return newest(h, "production_device_reading");
    },
    ...via("device"),
    write: "n/a: readings are append-only; the device fixture checks writes to the device",
  },
};

Object.assign(FIXTURES, PRODUCTION_FIXTURES);

// ─── Purchasing fixtures: one sent order, delivery, email, invoice & credit note at each facility ───

const supplierId = (h: Harness) =>
  once("supplier", async () => {
    const s = await created(
      h.req("owner", "POST", "/suppliers", {
        name: "Leak Mill",
        code: "LEAK-MILL",
        email: "orders@leakmill.example",
      }),
    );
    await created(h.req("owner", "POST", `/suppliers/${s.id}/approval`, { status: "approved" }));
    return s.id as string;
  });

const facilityOfOrder = new Map<string, string>();
const orderLineOfOrder = new Map<string, string>();
const orderAt = (h: Harness, facilityId: string) =>
  once(`po:${facilityId}`, async () => {
    const order = await created(
      h.req("owner", "POST", "/purchasing/orders", {
        supplierId: await supplierId(h),
        deliveryLocationId: await storeAt(h, facilityId),
        expectedOn: DAY,
        lines: [{ kind: "stock", itemId: await ingredientId(h), quantity: 10, unit: "kg", unitPrice: 2.5 }],
      }),
    );
    await created(h.req("owner", "POST", `/purchasing/orders/${order.id}/send`, { orderedOn: DAY }));
    facilityOfOrder.set(order.id, facilityId);
    orderLineOfOrder.set(order.id, order.lines[0].id);
    return order.id as string;
  });

const facilityOfInvoice = new Map<string, string>();
const invoiceLineOfInvoice = new Map<string, string>();
const invoiceAt = (h: Harness, facilityId: string) =>
  once(`pi:${facilityId}`, async () => {
    const orderId = await orderAt(h, facilityId);
    const inv = await created(
      h.req("owner", "POST", "/purchasing/invoices", {
        supplierId: await supplierId(h),
        invoiceNumber: `LEAK-INV-${facilityId.slice(-6)}`,
        invoiceDate: DAY,
        lines: [{ kind: "order", orderLineId: orderLineOfOrder.get(orderId)!, quantity: 5, unitPrice: 2.5 }],
      }),
    );
    await created(
      h.req("owner", "POST", `/purchasing/invoices/${inv.id}/approve`, { reason: "Leak suite seed" }),
    );
    facilityOfInvoice.set(inv.id, facilityId);
    invoiceLineOfInvoice.set(inv.id, inv.lines[0].id);
    return inv.id as string;
  });

const creditNoteAt = (h: Harness, facilityId: string) =>
  once(`pcn:${facilityId}`, async () => {
    const invId = await invoiceAt(h, facilityId);
    const cn = await created(
      h.req("owner", "POST", "/purchasing/credit-notes", {
        invoiceId: invId,
        creditNoteNumber: `LEAK-CN-${facilityId.slice(-6)}`,
        creditDate: DAY,
        lines: [
          {
            kind: "invoice_line",
            invoiceLineId: invoiceLineOfInvoice.get(invId)!,
            reason: "price",
            quantity: 1,
            unitPrice: 0.5,
          },
        ],
      }),
    );
    return cn.id as string;
  });

const purchasingSurfaces = {
  bootstrap: "n/a: purchasing is fetched on demand",
  search: "n/a: purchasing is not indexed for search",
  exports: "n/a: purchasing exports go through the scoped list routes",
} as const;

const PURCHASING_FIXTURES: Partial<Record<SyncEntityType, LeakFixture>> = {
  purchase_order: {
    create: orderAt,
    list: "/purchasing/orders?status=all",
    get: (id) => `/purchasing/orders/${id}`,
    write: (id) => ({ method: "PATCH", path: `/purchasing/orders/${id}`, json: { notes: "Changed" } }),
    ...purchasingSurfaces,
    bi: async (h, ids) => {
      const spec = {
        dataset: "purchase_orders",
        measures: ["order_count"],
        groupBy: [{ dim: "facility" }],
      };
      const [atA, atB] = [facilityOfOrder.get(ids.a)!, facilityOfOrder.get(ids.b)!];
      for (const viewer of ["everyone", "restricted", "token"] as const) {
        const res = await h.req(viewer, "GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`);
        const result = JSON.stringify(await res.json());
        expect(res.status, result).toBe(200);
        expect(result, viewer).toContain(atA);
        expect(result.includes(atB), viewer).toBe(viewer === "everyone");
      }
    },
    mcp: "n/a: list_ and get_purchase_order call the token routes exercised above",
  },
  purchase_order_line: {
    create: async (h, facilityId) => {
      const orderId = await orderAt(h, facilityId);
      return orderLineOfOrder.get(orderId)!;
    },
    list: "n/a: read through their purchase order, whose fixture checks the list",
    get: "n/a: read through their purchase order, whose fixture checks the get",
    write: "n/a: lines are edited through their purchase order (PATCH /purchasing/orders/:id)",
    ...purchasingSurfaces,
    bi: "n/a: the purchase_order fixture checks the purchase_orders dataset",
    mcp: "n/a: read through get_purchase_order, exercised above",
  },
  purchase_receipt: {
    create: async (h, facilityId) => {
      const orderId = await orderAt(h, facilityId);
      const res = await created(
        h.req("owner", "POST", `/purchasing/orders/${orderId}/receipts`, {
          receivedOn: DAY,
          lines: [
            {
              lineId: orderLineOfOrder.get(orderId)!,
              outcome: "accepted",
              quantity: 5,
              locationId: await storeAt(h, facilityId),
            },
          ],
        }),
      );
      return res.receipts[0].id as string;
    },
    list: "n/a: read through their purchase order, whose fixture checks the list",
    get: "n/a: read through their purchase order, whose fixture checks the get",
    write: "n/a: receipts are append-only; voiding is person-only and checked in purchasing-facility-access",
    ...purchasingSurfaces,
    bi: "n/a: receipts have no BI dataset of their own",
    mcp: "n/a: receive_purchase_order calls the token order route exercised above",
  },
  purchase_order_email: {
    create: async (h, facilityId) => {
      const orderId = await orderAt(h, facilityId);
      const res = await created(h.req("owner", "POST", `/purchasing/orders/${orderId}/email`, {}));
      return res.email.id as string;
    },
    list: "n/a: read through their purchase order",
    get: "n/a: read through their purchase order",
    write: "n/a: email log entries are append-only",
    ...purchasingSurfaces,
    bi: "n/a: email log entries have no BI dataset",
    mcp: "n/a: read through get_purchase_order",
  },
  purchase_invoice: {
    create: invoiceAt,
    list: "/purchasing/invoices?status=all",
    get: (id) => `/purchasing/invoices/${id}`,
    write: (id) => ({ method: "POST", path: `/purchasing/invoices/${id}/revise` }),
    ...purchasingSurfaces,
    bi: async (h, ids) => {
      const spec = {
        dataset: "purchase_invoices",
        measures: ["invoice_count"],
        groupBy: [{ dim: "facility" }],
      };
      const [atA, atB] = [facilityOfInvoice.get(ids.a)!, facilityOfInvoice.get(ids.b)!];
      for (const viewer of ["everyone", "restricted", "token"] as const) {
        const res = await h.req(viewer, "GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`);
        const result = JSON.stringify(await res.json());
        expect(res.status, result).toBe(200);
        expect(result, viewer).toContain(atA);
        expect(result.includes(atB), viewer).toBe(viewer === "everyone");
      }
    },
    mcp: "n/a: list_ and get_purchase_invoice call the token routes exercised above",
  },
  purchase_invoice_line: {
    create: async (h, facilityId) => {
      const invId = await invoiceAt(h, facilityId);
      return invoiceLineOfInvoice.get(invId)!;
    },
    list: "n/a: read through their supplier invoice",
    get: "n/a: read through their supplier invoice",
    write: "n/a: lines are edited through their supplier invoice",
    ...purchasingSurfaces,
    bi: "n/a: the purchase_invoice fixture checks the purchase_invoices dataset",
    mcp: "n/a: read through get_purchase_invoice",
  },
  purchase_credit_note: {
    create: creditNoteAt,
    list: "/purchasing/credit-notes?status=all",
    get: (id) => `/purchasing/credit-notes/${id}`,
    write: (id) => ({ method: "PATCH", path: `/purchasing/credit-notes/${id}`, json: { notes: "Changed" } }),
    ...purchasingSurfaces,
    bi: "n/a: credit notes have no BI dataset",
    mcp: "n/a: list_purchase_credit_notes calls the token route exercised above",
  },
  purchase_credit_note_line: {
    create: async (h, facilityId) => {
      await creditNoteAt(h, facilityId);
      return newest(h, "purchase_credit_note_line");
    },
    list: "n/a: read through their credit note",
    get: "n/a: read through their credit note",
    write: "n/a: lines are edited through their credit note",
    ...purchasingSurfaces,
    bi: "n/a: credit notes have no BI dataset",
    mcp: "n/a: read through list_purchase_credit_notes",
  },
};

Object.assign(FIXTURES, PURCHASING_FIXTURES);

const workCentreAt = (h: Harness, facilityId: string) =>
  once(
    `centre:${facilityId}`,
    async () =>
      (
        await created(
          h.req("owner", "POST", "/routings/work-centres", {
            code: `WC-${facilityId.slice(-6)}`,
            name: "Assembly",
            facilityId,
          }),
        )
      ).id as string,
  );
const routingSurfaces = {
  bootstrap: "n/a: Routings are fetched on demand",
  search: "n/a: Routings are not indexed for search",
  exports: "n/a: Routings have no export",
  bi: "n/a: Routings have no BI dataset",
} as const;
Object.assign(FIXTURES, {
  work_centre: {
    create: workCentreAt,
    list: "/routings/work-centres",
    get: (id) => `/routings/work-centres/${id}`,
    write: (id) => ({ method: "PATCH", path: `/routings/work-centres/${id}`, json: { name: "Changed" } }),
    ...routingSurfaces,
    mcp: "n/a: list_work_centres calls the token list route exercised above",
  },
  job_card: {
    create: async (h, facilityId) => {
      const workCentreId = await workCentreAt(h, facilityId);
      const operationId = await once("routing-operation", async () => {
        const routing = await created(
          h.req("owner", "POST", "/routings", {
            code: "ASSEMBLY",
            name: "Assembly",
            recipeId: await recipeId(h),
            draft: { operations: [{ name: "Assemble", workCentreId, runMinutes: 15 }] },
          }),
        );
        const approved = await created(h.req("owner", "POST", `/routings/${routing.id}/draft/approve`));
        return approved.versions[0].operations[0].id as string;
      });
      const batchId = await batchAt(h, facilityId);
      const cards = await created(
        h.req("owner", "POST", `/routings/batches/${batchId}/job-cards`, {
          workCentres: { [operationId]: workCentreId },
        }),
      );
      return cards.jobCards[0].id as string;
    },
    list: "/routings/job-cards",
    get: (id) => `/routings/job-cards/${id}`,
    write: (id) => ({
      method: "PUT",
      path: `/routings/job-cards/${id}/schedule`,
      json: { scheduledOn: DAY },
    }),
    ...routingSurfaces,
    mcp: "n/a: list_job_cards and get_job_card call the token routes exercised above",
  },
  despatch: {
    create: async (h, facilityId) => {
      const customerId = await once("despatch-customer", async () => {
        const res = await created(
          h.req("owner", "POST", "/customers", {
            code: "LEAK-CUST",
            name: "Leak Test Customer",
            address: "10 High St",
          }),
        );
        return res.id as string;
      });
      const itemId = await once("despatch-item", async () => {
        const res = await created(
          h.req("owner", "POST", "/items", {
            code: "LEAK-FG",
            name: "Leak Finished Product",
            type: "finished",
            unit: "each",
          }),
        );
        return res.id as string;
      });
      const loc = await storeAt(h, facilityId);
      const receipt = await created(
        h.req("owner", "POST", "/stock/receipts", {
          locationId: loc,
          itemId,
          quantity: 10,
          unit: "each",
          receivedOn: DAY,
          reason: "Opening stock",
        }),
      );
      const lotId = receipt.id as string;
      productionCache.set(`despatch-lot:${facilityId}`, lotId);
      const draft = await created(
        h.req("owner", "POST", "/despatch", {
          facilityId,
          customerId,
          despatchedOn: DAY,
          lines: [{ lotId, locationId: loc, quantity: 2, unit: "each" }],
        }),
      );
      return draft.id as string;
    },
    list: "/despatch",
    get: (id) => `/despatch/${id}`,
    write: (id) => ({
      method: "PUT",
      path: `/despatch/${id}`,
      json: {
        customerId: productionCache.get("despatch-customer")!,
        despatchedOn: DAY,
        lines: [
          {
            lotId: [...productionCache.entries()].find(([k]) => k.startsWith("despatch-lot:"))![1],
            locationId: [...productionCache.entries()].find(([k]) => k.startsWith("store:"))![1],
            quantity: 1,
            unit: "each",
          },
        ],
      },
    }),
    bootstrap: "n/a: despatches are fetched on demand",
    search: "n/a: despatches are not indexed for search",
    exports: async (h) => {
      const lot = [...productionCache.entries()].find(([k]) => k.startsWith("despatch-lot:"))![1];
      expect((await h.req("restricted", "GET", `/despatch/lots/${lot}/impact.csv`)).status).toBe(403);
      expect((await h.req("restricted", "GET", `/despatch/lots/${lot}/impact`)).status).toBe(403);
      expect((await h.req("restricted", "GET", `/despatch/lots/${lot}/recipients`)).status).toBe(403);
    },
    bi: "n/a: despatch movements flow through the stock_movements BI dataset covered above",
    mcp: "n/a: list_despatches, get_despatch and draft_despatch call the token routes exercised above",
  },
} satisfies Partial<Record<SyncEntityType, LeakFixture>>);

/**
 * Platform entities with a test of their own instead of a fixture: attachments take their facility
 * from the record they hang on (the attachments surface), and `facility_scope` changes are about a
 * facility rather than a record (the archive and restore check).
 */
const OWN_CHECK = new Set<SyncEntityType>(["attachment", "facility_scope"]);

/** Entities that need a fixture: every scoped module entity, and every other scoped platform one. */
function entitiesNeedingFixtures(scoped = facilityScopedEntities()): SyncEntityType[] {
  const platform = (Object.entries(platformFacilityScope) as [SyncEntityType, string][])
    .filter(([entity]) => !OWN_CHECK.has(entity) && isScopedClass(facilityScopeOf(entity)))
    .map(([entity]) => entity);
  return [...platform, ...scoped.map((e) => e.entity)];
}

const missingFixtures = (entities: readonly SyncEntityType[]) => entities.filter((e) => !FIXTURES[e]);

describe("facility leak suite", () => {
  let ctx: TestCtx;
  let owner: string;
  let restrictedCookie: string;
  let everyoneCookie: string;
  let narrowedToken: string;
  let restrictedId: string;
  let a: string;
  let b: string;
  const ws = "/v1/workspaces/acme";
  const h: Harness = {
    get ctx() {
      return ctx;
    },
    req(viewer, method, path, json) {
      if (viewer === "token")
        return ctx.req(ws + path, { method, json, headers: { authorization: `Bearer ${narrowedToken}` } });
      const cookie = viewer === "owner" ? owner : viewer === "restricted" ? restrictedCookie : everyoneCookie;
      return ctx.req(ws + path, { method, json, cookie });
    },
  };
  const okJson = async (res: Promise<Res>, status = 200) => {
    const r = await res;
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const records = new Map<SyncEntityType, { a: string; b: string }>();
  /** Every change a viewer can sync, across pages. */
  const fullSync = async (viewer: Viewer) => {
    const changes: unknown[] = [];
    for (let after = "0"; ;) {
      const page = await okJson(h.req(viewer, "GET", `/sync?after=${after}&limit=1000`));
      changes.push(...page.changes);
      if (!page.hasMore) return JSON.stringify(changes);
      after = page.cursor;
    }
  };

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, mailer: { configured: true, async send() {} } });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    restrictedCookie = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    everyoneCookie = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    const boot = await okJson(h.req("owner", "GET", "/bootstrap"));
    restrictedId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    for (const email of ["marcus@knotworking.dev", "priya@knotworking.dev"]) {
      const id = boot.users.find((u: { email: string }) => u.email === email).id;
      for (const module of ["items", "stock", "bi", "customers", "demand"])
        await okJson(h.req("owner", "PUT", `/members/${id}/module-access/${module}`, { level: "write" }));
      for (const module of [
        "recipes",
        "food_items",
        "labels",
        "production",
        "purchasing",
        "routings",
        "despatch",
      ])
        await okJson(h.req("owner", "PUT", `/members/${id}/module-access/${module}`, { level: "manage" }));
    }
    a = (await okJson(h.req("owner", "POST", "/facilities", { code: "A", name: "Facility A" }), 201)).id;
    b = (await okJson(h.req("owner", "POST", "/facilities", { code: "B", name: "Facility B" }), 201)).id;
    await okJson(
      h.req("owner", "PUT", `/members/${restrictedId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: a }],
      }),
    );
    narrowedToken = (
      await okJson(
        ctx.req("/v1/me/api-tokens", {
          method: "POST",
          cookie: owner,
          json: { name: "Outlet A", scope: "write", facilities: [a] },
        }),
        201,
      )
    ).token;
    for (const entity of entitiesNeedingFixtures()) {
      const fixture = FIXTURES[entity];
      if (!fixture) continue;
      records.set(entity, { a: await fixture.create(h, a), b: await fixture.create(h, b) });
    }
  }, 180_000);
  afterAll(() => ctx?.handle.close());

  it("has a fixture for every scoped entity", () => {
    expect(missingFixtures(entitiesNeedingFixtures())).toEqual([]);
    // It bites: a module declaring a scoped entity without a fixture fails here.
    expect(
      missingFixtures(entitiesNeedingFixtures([{ module: "haccp", entity: "haccp_plan", cls: "optional" }])),
    ).toEqual(["haccp_plan"]);
  });

  it("runs against every registered facility fixture", () => {
    expect([...records.keys()]).toEqual(entitiesNeedingFixtures());
  });

  for (const [entity, fixture] of Object.entries(FIXTURES) as [SyncEntityType, LeakFixture][]) {
    describe(entity, () => {
      const ids = () => records.get(entity)!;

      it("lists nothing at B to A-only viewers, and both to everyone", async () => {
        if (typeof fixture.list === "string" && fixture.list.startsWith("n/a:")) return;
        for (const viewer of ["restricted", "token"] as const) {
          const text = JSON.stringify(await okJson(h.req(viewer, "GET", fixture.list)));
          expect(text, viewer).toContain(ids().a);
          expect(text, viewer).not.toContain(ids().b);
        }
        const all = JSON.stringify(await okJson(h.req("everyone", "GET", fixture.list)));
        expect(all).toContain(ids().a);
        expect(all).toContain(ids().b);
      });

      it("answers 404 for B's record on a get and a write", async () => {
        if (typeof fixture.get === "function") {
          for (const viewer of ["restricted", "token"] as const) {
            expect((await h.req(viewer, "GET", fixture.get(ids().b))).status, viewer).toBe(404);
            expect((await h.req(viewer, "GET", fixture.get(ids().a))).status, viewer).toBe(200);
          }
          expect((await h.req("everyone", "GET", fixture.get(ids().b))).status).toBe(200);
        }
        if (typeof fixture.write === "function") {
          const { method, path, json } = fixture.write(ids().b);
          for (const viewer of ["restricted", "token"] as const) {
            expect((await h.req(viewer, method, path, json)).status, viewer).toBe(404);
          }
        }
      });

      it("leaves B's record out of the bootstrap and /sync", async () => {
        for (const viewer of ["restricted", "token"] as const) {
          const boot = await okJson(h.req(viewer, "GET", "/bootstrap"));
          if (!fixture.bootstrap.startsWith("n/a:")) {
            const text = JSON.stringify(boot[fixture.bootstrap]);
            expect(text, viewer).toContain(ids().a);
            expect(text, viewer).not.toContain(ids().b);
          }
          expect(await fullSync(viewer), viewer).not.toContain(ids().b);
        }
        expect(await fullSync("everyone")).toContain(ids().b);
      });

      for (const surface of ["search", "exports", "bi", "mcp"] as const) {
        it(`keeps B's record out of ${surface}`, async () => {
          const check = fixture[surface];
          if (typeof check === "string") {
            expect(check).toMatch(/^n\/a: .+/);
            return;
          }
          await check(h, ids());
        });
      }
    });
  }

  it("refuses B's person-only production writes to the A-only member", async () => {
    const at = (entity: SyncEntityType, site: "a" | "b") => records.get(entity)![site];
    const writes = (site: "a" | "b") => {
      const running = productionCache.get(`running:${site === "a" ? a : b}`)!;
      const reason = { reason: "Recorded in error" };
      return [
        [`/production/batches/${running}/records/${at("production_record", site)}/reverse`, reason],
        [`/production/downtime/${at("production_downtime", site)}/void`, reason],
        [`/production/rejects/${at("production_reject", site)}/void`, reason],
        [`/production/labour/${at("production_labour", site)}/void`, reason],
        [`/production/packing/checks/${at("production_packing_check", site)}/void`, reason],
      ] as const;
    };
    for (const [path, json] of writes("b")) {
      expect((await h.req("restricted", "POST", path, json)).status, path).toBe(404);
    }
    // The same writes at A go through, so the 404s above are about the facility.
    for (const [path, json] of writes("a")) {
      const res = await h.req("restricted", "POST", path, json);
      expect(res.status, `${path}: ${await res.text()}`).toBeLessThan(300);
    }
  });

  it("sends a facility's archive and restore only to its viewers", async () => {
    const scopeChanges = async (viewer: Viewer | "owner", facilityId: string) =>
      (
        (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          entityId: string;
          data: { facilityId?: string; reason?: string } | null;
        }[]
      ).filter((c) => c.entity === "facility_scope" && c.entityId === facilityId);
    for (const id of [a, b]) {
      await okJson(h.req("owner", "PATCH", `/facilities/${id}`, { status: "archived" }));
      await okJson(h.req("owner", "PATCH", `/facilities/${id}`, { status: "active" }));
    }
    for (const viewer of ["restricted", "token", "everyone"] as const) {
      const atA = await scopeChanges(viewer, a);
      expect(
        atA.map((c) => c.data?.reason),
        viewer,
      ).toEqual(["archived", "restored"]);
      const atB = await scopeChanges(viewer, b);
      expect(
        atB.map((c) => c.data?.reason),
        viewer,
      ).toEqual(viewer === "everyone" ? ["archived", "restored"] : []);
    }
  });

  it("sends a member's facility access only to that member and admins", async () => {
    const { users } = await okJson(h.req("owner", "GET", "/bootstrap"));
    const everyoneId = users.find((u: { email: string }) => u.email === "priya@knotworking.dev").id;
    await okJson(h.req("owner", "PUT", `/members/${everyoneId}/facility-access`, { scope: "all" }));
    const accessChanges = async (viewer: Viewer | "owner") =>
      (
        (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          data: { userId?: string } | null;
        }[]
      )
        .filter((c) => c.entity === "facility_access")
        .map((c) => c.data?.userId);
    expect(new Set(await accessChanges("owner"))).toEqual(new Set([restrictedId, everyoneId]));
    expect(new Set(await accessChanges("restricted"))).toEqual(new Set([restrictedId]));
    expect(new Set(await accessChanges("everyone"))).toEqual(new Set([everyoneId]));
  });

  it("never sends B's id as a reference: the primary facility, a team's label and a demand line's label", async () => {
    const boot = await okJson(h.req("owner", "GET", "/bootstrap"));
    const primary = boot.workspace.primaryFacilityId as string;
    const team = boot.teams[0] as { id: string; facilityId: string | null };
    const demandProduct = await okJson(
      h.req("owner", "POST", "/items", {
        code: "LEAK-DEM-1",
        name: "Leak check cake",
        type: "finished",
        unit: "each",
      }),
      201,
    );
    const demandPut = await okJson(
      h.req("owner", "PUT", "/demand/lines", {
        lines: [{ itemId: demandProduct.id, period: "2026-W46", quantity: 12, facilityId: b }],
      }),
    );
    const demandLineId = demandPut.lines[0].line.id as string;
    await okJson(h.req("owner", "PATCH", "/facilities/settings", { primaryFacilityId: b }));
    await okJson(h.req("owner", "PATCH", `/teams/${team.id}`, { facilityId: b }));
    try {
      for (const viewer of ["restricted", "token"] as const) {
        const register = await okJson(h.req(viewer, "GET", "/facilities"));
        expect(register.primaryFacilityId, viewer).toBeNull();
        expect(JSON.stringify(register), viewer).not.toContain(b);
        const snapshot = await okJson(h.req(viewer, "GET", "/bootstrap"));
        expect(snapshot.workspace.primaryFacilityId, viewer).toBeNull();
        expect(snapshot.teams.find((t: { id: string }) => t.id === team.id).facilityId, viewer).toBeNull();
        expect(JSON.stringify(snapshot), viewer).not.toContain(b);
        const demandLinesRes = await okJson(h.req(viewer, "GET", `/demand/lines?itemId=${demandProduct.id}`));
        expect(demandLinesRes.lines, viewer).toHaveLength(1);
        expect(demandLinesRes.lines[0].id, viewer).toBe(demandLineId);
        expect(demandLinesRes.lines[0].facilityId, viewer).toBeNull();
        expect(JSON.stringify(demandLinesRes), viewer).not.toContain(b);
        const changes = (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          entityId: string;
          data: Record<string, unknown> | null;
        }[];
        expect(
          changes.some((c) => c.entity === "team"),
          viewer,
        ).toBe(true);
        expect(
          changes.some((c) => c.entity === "workspace"),
          viewer,
        ).toBe(true);
        expect(
          changes.some((c) => c.entity === "demand_line" && c.entityId === demandLineId),
          viewer,
        ).toBe(true);
        expect(JSON.stringify(changes), viewer).not.toContain(b);
      }
      // The everyone viewer sees B, so the references arrive intact.
      expect((await okJson(h.req("everyone", "GET", "/facilities"))).primaryFacilityId).toBe(b);
      const snapshot = await okJson(h.req("everyone", "GET", "/bootstrap"));
      expect(snapshot.workspace.primaryFacilityId).toBe(b);
      expect(snapshot.teams.find((t: { id: string }) => t.id === team.id).facilityId).toBe(b);
      const everyoneDemand = await okJson(
        h.req("everyone", "GET", `/demand/lines?itemId=${demandProduct.id}`),
      );
      expect(everyoneDemand.lines[0].facilityId).toBe(b);
    } finally {
      await okJson(h.req("owner", "PATCH", "/facilities/settings", { primaryFacilityId: primary }));
      await okJson(h.req("owner", "PATCH", `/teams/${team.id}`, { facilityId: team.facilityId }));
      await h.req("owner", "DELETE", `/demand/lines/${demandLineId}`);
    }
  });

  it("hides notifications about B from the A-only member", async () => {
    const { workspace } = await okJson(h.req("owner", "GET", "/bootstrap"));
    await ctx.handle.db.insert(notifications).values(
      [a, b].map((facilityId) => ({
        workspaceId: workspace.id,
        userId: restrictedId,
        type: "task_assigned" as const,
        data: { title: `Leak check ${facilityId}` },
        facilityId,
      })) as never,
    );
    const list = JSON.stringify(await okJson(h.req("restricted", "GET", "/notifications?limit=50")));
    expect(list).toContain(`Leak check ${a}`);
    expect(list).not.toContain(`Leak check ${b}`);
    const count = await okJson(h.req("restricted", "GET", "/notifications/unread-count"));
    expect(count.unreadCount).toBeGreaterThanOrEqual(1);
    await ctx.handle.db.delete(notifications).where(eq(notifications.userId, restrictedId));
  });

  it("keeps files on a record at B away from A-only viewers, and stamps their sync changes", async () => {
    // No attachment target is facility-scoped yet, so give one a resolver for this check: items
    // whose code ends in "@B" are at B.
    const target = attachmentTargetRegistry.item;
    const facilityOfItem = new Map<string, string>();
    target.facility = async (_db, _ws, id) => {
      const f = facilityOfItem.get(id);
      return f ? { facilityId: f } : null;
    };
    try {
      const itemAt = async (facilityId: string, code: string) => {
        const item = await okJson(
          h.req("owner", "POST", "/items", { code, name: code, type: "ingredient", unit: "kg" }),
          201,
        );
        facilityOfItem.set(item.id, facilityId);
        return item.id as string;
      };
      const [itemA, itemB] = [await itemAt(a, "LEAK-A"), await itemAt(b, "LEAK-B")];
      const { users } = await okJson(h.req("owner", "GET", "/bootstrap"));
      const everyoneId = users.find((u: { email: string }) => u.email === "priya@knotworking.dev").id;
      for (const userId of [restrictedId, everyoneId]) {
        await okJson(h.req("owner", "PUT", `/members/${userId}/module-access/items`, { level: "write" }));
      }
      const upload = async (entityId: string) => {
        const form = new FormData();
        form.set("entityType", "item");
        form.set("entityId", entityId);
        form.set("file", new File(["certificate"], "cert.txt", { type: "text/plain" }));
        const res = await ctx.app.request(`${ws}/attachments`, {
          method: "POST",
          body: form,
          headers: { cookie: owner, origin: "http://localhost:3000" },
        });
        const body = (await res.json()) as { id: string };
        expect(res.status, JSON.stringify(body)).toBe(201);
        return body.id;
      };
      const [fileA, fileB] = [await upload(itemA), await upload(itemB)];
      const list = (entityId: string, viewer: Viewer) =>
        h.req(viewer, "GET", `/attachments?entityType=item&entityId=${entityId}`);
      for (const viewer of ["restricted", "token"] as const) {
        expect((await list(itemA, viewer)).status, viewer).toBe(200);
        expect((await list(itemB, viewer)).status, viewer).toBe(404);
        expect((await h.req(viewer, "GET", `/attachments/${fileB}/content`)).status, viewer).toBe(404);
        expect((await h.req(viewer, "DELETE", `/attachments/${fileB}`)).status, viewer).toBe(404);
        const sync = JSON.stringify(await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000")));
        expect(sync, viewer).toContain(fileA);
        expect(sync, viewer).not.toContain(fileB);
      }
      expect((await list(itemB, "everyone")).status).toBe(200);
    } finally {
      delete target.facility;
    }
  });
});
