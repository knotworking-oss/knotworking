import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { purchaseInvoices, purchaseOrders } from "./schema";

it("assigns purchase orders and invoices to their facility and flags only ambiguous defaults", async () => {
  const tag = "0166_purchasing_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const single = newId(),
      multi = newId(),
      singleMain = newId(),
      multiMain = newId(),
      outlet = newId();
    const singleSupplier = newId(),
      multiSupplier = newId();
    const mainStore = newId(),
      outletStore = newId();
    const singlePo = newId(),
      outletPo = newId(),
      mainPo = newId(),
      nonStockPo = newId();
    const outletLine = newId(),
      mainLine = newId();
    const singleInv = newId(),
      outletInv = newId(),
      mixedInv = newId(),
      chargeInv = newId();

    await handle.db.execute(sql`insert into workspaces (id, slug, name, primary_facility_id) values
      (${single}, 'single', 'Single', ${singleMain}), (${multi}, 'multi', 'Multi', ${multiMain})`);
    await handle.db.execute(
      sql`insert into facilities (id, workspace_id, code, name) values (${outlet}, ${multi}, 'B', 'Outlet B')`,
    );
    await handle.db.execute(sql`insert into suppliers (id, workspace_id, name) values
      (${singleSupplier}, ${single}, 'Single Mill'), (${multiSupplier}, ${multi}, 'Multi Mill')`);
    await handle.db.execute(sql`insert into stock_locations (id, workspace_id, facility_id, name) values
      (${mainStore}, ${multi}, ${multiMain}, 'Main Store'), (${outletStore}, ${multi}, ${outlet}, 'Outlet Store')`);
    await handle.db.execute(sql`insert into purchase_orders
      (id, workspace_id, reference, supplier_id, status, delivery_location_id) values
      (${singlePo}, ${single}, 'PO-2026-001', ${singleSupplier}, 'sent', null),
      (${outletPo}, ${multi}, 'PO-2026-001', ${multiSupplier}, 'sent', ${outletStore}),
      (${mainPo}, ${multi}, 'PO-2026-002', ${multiSupplier}, 'sent', ${mainStore}),
      (${nonStockPo}, ${multi}, 'PO-2026-003', ${multiSupplier}, 'draft', null)`);
    await handle.db.execute(sql`insert into purchase_order_lines
      (id, workspace_id, purchase_order_id, line_no, kind, description, quantity) values
      (${outletLine}, ${multi}, ${outletPo}, 1, 'non_stock', 'Outlet service', 1),
      (${mainLine}, ${multi}, ${mainPo}, 1, 'non_stock', 'Main service', 1)`);
    await handle.db.execute(sql`insert into purchase_invoices
      (id, workspace_id, supplier_id, invoice_number, invoice_date, status) values
      (${singleInv}, ${single}, ${singleSupplier}, 'INV-1', '2026-01-01', 'draft'),
      (${outletInv}, ${multi}, ${multiSupplier}, 'INV-2', '2026-01-01', 'draft'),
      (${mixedInv}, ${multi}, ${multiSupplier}, 'INV-3', '2026-01-01', 'draft'),
      (${chargeInv}, ${multi}, ${multiSupplier}, 'INV-4', '2026-01-01', 'draft')`);
    await handle.db.execute(sql`insert into purchase_invoice_lines
      (id, workspace_id, invoice_id, line_no, kind, purchase_order_id, order_line_id, quantity, unit_price, description) values
      (${newId()}, ${multi}, ${outletInv}, 1, 'order', ${outletPo}, ${outletLine}, 1, 10, 'Outlet'),
      (${newId()}, ${multi}, ${mixedInv}, 1, 'order', ${outletPo}, ${outletLine}, 1, 10, 'Outlet'),
      (${newId()}, ${multi}, ${mixedInv}, 2, 'order', ${mainPo}, ${mainLine}, 1, 10, 'Main'),
      (${newId()}, ${multi}, ${chargeInv}, 1, 'charge', null, null, 1, 5, 'Carriage')`);

    await applyMigration(handle, tag);

    expect(
      await handle.db
        .select({
          id: purchaseOrders.id,
          site: purchaseOrders.facilityId,
          review: purchaseOrders.facilityDefaulted,
        })
        .from(purchaseOrders),
    ).toEqual(
      expect.arrayContaining([
        { id: singlePo, site: singleMain, review: false },
        { id: outletPo, site: outlet, review: false },
        { id: mainPo, site: multiMain, review: false },
        { id: nonStockPo, site: multiMain, review: true },
      ]),
    );
    expect(
      await handle.db
        .select({
          id: purchaseInvoices.id,
          site: purchaseInvoices.facilityId,
          review: purchaseInvoices.facilityDefaulted,
        })
        .from(purchaseInvoices),
    ).toEqual(
      expect.arrayContaining([
        { id: singleInv, site: singleMain, review: false },
        { id: outletInv, site: outlet, review: false },
        { id: mixedInv, site: multiMain, review: true },
        { id: chargeInv, site: multiMain, review: true },
      ]),
    );

    // Triggers fill omitted facility_id; a facility from another workspace is refused.
    const [poAtOutlet] = await handle.db
      .insert(purchaseOrders)
      .values({
        workspaceId: multi,
        reference: "PO-2026-004",
        supplierId: multiSupplier,
        deliveryLocationId: outletStore,
      })
      .returning();
    expect(poAtOutlet?.facilityId).toBe(outlet);

    const [invDefault] = await handle.db
      .insert(purchaseInvoices)
      .values({
        workspaceId: single,
        supplierId: singleSupplier,
        invoiceNumber: "INV-5",
        invoiceDate: "2026-01-02",
      })
      .returning();
    expect(invDefault?.facilityId).toBe(singleMain);

    await expect(
      handle.db.insert(purchaseOrders).values({
        workspaceId: single,
        facilityId: outlet,
        reference: "PO-2026-999",
        supplierId: singleSupplier,
      }),
    ).rejects.toThrow();
  } finally {
    await handle.close();
  }
});
