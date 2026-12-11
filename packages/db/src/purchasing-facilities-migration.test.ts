import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { notifications, purchaseInvoices, purchaseOrders, syncChanges } from "./schema";

it("assigns purchase orders and invoice families to their facility, keeps mixed/unmatched invoices group-only, and backfills stamps", async () => {
  const tag = "0166_purchasing_facilities";
  const handle = await createDbBeforeMigration(tag);
  try {
    const single = newId(),
      multi = newId(),
      singleMain = newId(),
      multiMain = newId(),
      outlet = newId();
    const userId = newId();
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
      outletInvV2 = newId(),
      mixedInv = newId(),
      splitRevV1 = newId(),
      splitRevV2 = newId(),
      chargeInv = newId();
    const poAttachmentId = newId();
    const notifId = newId();

    await handle.db.execute(
      sql`insert into users (id, email, name) values (${userId}, 'ada@test.local', 'Ada')`,
    );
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
      (id, workspace_id, supplier_id, invoice_number, version, supersedes_id, invoice_date, status) values
      (${singleInv}, ${single}, ${singleSupplier}, 'INV-1', 1, null, '2026-01-01', 'draft'),
      (${outletInv}, ${multi}, ${multiSupplier}, 'INV-2', 1, null, '2026-01-01', 'approved'),
      (${outletInvV2}, ${multi}, ${multiSupplier}, 'INV-2', 2, ${outletInv}, '2026-01-02', 'draft'),
      (${mixedInv}, ${multi}, ${multiSupplier}, 'INV-3', 1, null, '2026-01-01', 'draft'),
      (${splitRevV1}, ${multi}, ${multiSupplier}, 'INV-SPLIT', 1, null, '2026-01-01', 'approved'),
      (${splitRevV2}, ${multi}, ${multiSupplier}, 'INV-SPLIT', 2, ${splitRevV1}, '2026-01-02', 'draft'),
      (${chargeInv}, ${multi}, ${multiSupplier}, 'INV-4', 1, null, '2026-01-01', 'draft')`);
    await handle.db.execute(sql`insert into purchase_invoice_lines
      (id, workspace_id, invoice_id, line_no, kind, purchase_order_id, order_line_id, quantity, unit_price, description) values
      (${newId()}, ${multi}, ${outletInv}, 1, 'order', ${outletPo}, ${outletLine}, 1, 10, 'Outlet'),
      (${newId()}, ${multi}, ${outletInvV2}, 1, 'charge', null, null, 1, 2, 'Adjusted charge'),
      (${newId()}, ${multi}, ${mixedInv}, 1, 'order', ${outletPo}, ${outletLine}, 1, 10, 'Outlet'),
      (${newId()}, ${multi}, ${mixedInv}, 2, 'order', ${mainPo}, ${mainLine}, 1, 10, 'Main'),
      (${newId()}, ${multi}, ${splitRevV1}, 1, 'order', ${mainPo}, ${mainLine}, 1, 10, 'Main v1'),
      (${newId()}, ${multi}, ${splitRevV2}, 1, 'order', ${outletPo}, ${outletLine}, 1, 10, 'Outlet v2'),
      (${newId()}, ${multi}, ${chargeInv}, 1, 'charge', null, null, 1, 5, 'Carriage')`);
    // Historical PO attachment + sync change + approval notification with null facility_id.
    await handle.db.execute(sql`insert into attachments
      (id, workspace_id, entity_type, entity_id, filename, content_type, size, storage_key) values
      (${poAttachmentId}, ${multi}, 'purchase_order', ${outletPo}, 'po.pdf', 'application/pdf', 12, 'k/po.pdf')`);
    await handle.db.execute(sql`insert into sync_changes
      (workspace_id, entity, entity_id, action, data) values
      (${multi}, 'attachment', ${poAttachmentId}, 'upsert', ${JSON.stringify({ id: poAttachmentId, entityType: "purchase_order", entityId: outletPo })}::jsonb)`);
    await handle.db.execute(sql`insert into notifications
      (id, workspace_id, user_id, type, module, data) values
      (${notifId}, ${multi}, ${userId}, 'purchase_order_approval_needed', 'purchasing', ${JSON.stringify({ subjectId: outletPo })}::jsonb)`);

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
        { id: singleInv, site: null, review: false },
        { id: outletInv, site: outlet, review: false },
        { id: outletInvV2, site: outlet, review: false },
        { id: mixedInv, site: null, review: true },
        { id: splitRevV1, site: null, review: true },
        { id: splitRevV2, site: null, review: true },
        { id: chargeInv, site: null, review: false },
      ]),
    );

    const [stampedSync] = await handle.db.select().from(syncChanges);
    expect(stampedSync?.facilityId).toBe(outlet);
    const [stampedNotif] = await handle.db.select().from(notifications);
    expect(stampedNotif?.facilityId).toBe(outlet);

    // Trigger fills omitted purchase_orders.facility_id; purchase_invoices keeps null for unmatched.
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

    const [invUnmatched] = await handle.db
      .insert(purchaseInvoices)
      .values({
        workspaceId: single,
        supplierId: singleSupplier,
        invoiceNumber: "INV-5",
        invoiceDate: "2026-01-02",
      })
      .returning();
    expect(invUnmatched?.facilityId).toBeNull();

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
