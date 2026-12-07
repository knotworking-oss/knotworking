import { newId } from "@knotworking/core";
import { expect, it } from "vitest";
import {
  purchaseCreditNotes,
  purchaseInvoiceLines,
  purchaseInvoices,
  purchaseOrders,
  suppliers,
  workspaces,
} from "./schema";
import { createTestDb } from "./testing";

it("enforces purchasing workspace references in the database", async () => {
  const handle = await createTestDb();
  try {
    const { db } = handle;
    const workspaceId = newId();
    const anotherWorkspaceId = newId();
    const supplierId = newId();
    const anotherSupplierId = newId();
    const invoiceId = newId();
    const anotherInvoiceId = newId();
    await db.insert(workspaces).values([
      { id: workspaceId, slug: "purchasing-one", name: "One" },
      { id: anotherWorkspaceId, slug: "purchasing-two", name: "Two" },
    ]);
    await db.insert(suppliers).values([
      { id: supplierId, workspaceId, name: "Supplier one" },
      { id: anotherSupplierId, workspaceId: anotherWorkspaceId, name: "Supplier two" },
    ]);
    await db.insert(purchaseInvoices).values([
      { id: invoiceId, workspaceId, supplierId, invoiceNumber: "INV-1", invoiceDate: "2026-01-01" },
      {
        id: anotherInvoiceId,
        workspaceId: anotherWorkspaceId,
        supplierId: anotherSupplierId,
        invoiceNumber: "INV-1",
        invoiceDate: "2026-01-01",
      },
    ]);

    const order = { workspaceId, reference: "PO-1", supplierId };
    const charge = { workspaceId, invoiceId, lineNo: 1, kind: "charge", quantity: 1, unitPrice: 5 } as const;
    const credit = { workspaceId, supplierId, invoiceId, creditNoteNumber: "CR-1", creditDate: "2026-01-02" };

    await expect(
      db.insert(purchaseOrders).values({ ...order, supplierId: anotherSupplierId }),
    ).rejects.toMatchObject({
      cause: { code: "23503", constraint: "purchase_orders_supplier_id_workspace_fk" },
    });
    await expect(
      db.insert(purchaseInvoiceLines).values({ ...charge, invoiceId: anotherInvoiceId }),
    ).rejects.toMatchObject({
      cause: { code: "23503", constraint: "purchase_invoice_lines_invoice_id_workspace_fk" },
    });
    await expect(
      db.insert(purchaseCreditNotes).values({ ...credit, invoiceId: anotherInvoiceId }),
    ).rejects.toMatchObject({
      cause: { code: "23503", constraint: "purchase_credit_notes_invoice_id_workspace_fk" },
    });

    await db.insert(purchaseOrders).values(order);
    await db.insert(purchaseInvoiceLines).values(charge);
    await db.insert(purchaseCreditNotes).values(credit);
    expect(await db.select().from(purchaseCreditNotes)).toHaveLength(1);
  } finally {
    await handle.close();
  }
}, 60_000);
