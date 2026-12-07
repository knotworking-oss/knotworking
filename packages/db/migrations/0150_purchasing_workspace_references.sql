-- Scope purchasing references to the owning workspace. Build referenced keys first.
CREATE UNIQUE INDEX "items_workspace_id_key" ON "items" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_workspace_id_key" ON "suppliers" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_locations_workspace_id_key" ON "stock_locations" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_lots_workspace_id_key" ON "stock_lots" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "stock_movements_workspace_id_key" ON "stock_movements" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_credit_notes_workspace_id_key" ON "purchase_credit_notes" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_invoice_lines_workspace_id_key" ON "purchase_invoice_lines" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_invoices_workspace_id_key" ON "purchase_invoices" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_order_lines_workspace_id_key" ON "purchase_order_lines" USING btree ("workspace_id","id");
--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_orders_workspace_id_key" ON "purchase_orders" USING btree ("workspace_id","id");
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" DROP CONSTRAINT "purchase_credit_note_lines_credit_note_id_purchase_credit_notes_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" DROP CONSTRAINT "purchase_credit_note_lines_invoice_line_id_purchase_invoice_lines_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" DROP CONSTRAINT "purchase_credit_note_lines_order_line_id_purchase_order_lines_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_credit_notes" DROP CONSTRAINT "purchase_credit_notes_supplier_id_suppliers_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_credit_notes" DROP CONSTRAINT "purchase_credit_notes_invoice_id_purchase_invoices_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" DROP CONSTRAINT "purchase_invoice_lines_invoice_id_purchase_invoices_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" DROP CONSTRAINT "purchase_invoice_lines_order_line_id_purchase_order_lines_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" DROP CONSTRAINT "purchase_invoice_lines_purchase_order_id_purchase_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" DROP CONSTRAINT "purchase_invoice_lines_item_id_items_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoices" DROP CONSTRAINT "purchase_invoices_supplier_id_suppliers_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoices" DROP CONSTRAINT "purchase_invoices_supersedes_id_purchase_invoices_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_invoices" DROP CONSTRAINT "purchase_invoices_superseded_by_id_purchase_invoices_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_order_emails" DROP CONSTRAINT "purchase_order_emails_purchase_order_id_purchase_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" DROP CONSTRAINT "purchase_order_lines_purchase_order_id_purchase_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" DROP CONSTRAINT "purchase_order_lines_item_id_items_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_orders" DROP CONSTRAINT "purchase_orders_supplier_id_suppliers_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_orders" DROP CONSTRAINT "purchase_orders_delivery_location_id_stock_locations_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_receipts" DROP CONSTRAINT "purchase_receipts_purchase_order_id_purchase_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_receipts" DROP CONSTRAINT "purchase_receipts_line_id_purchase_order_lines_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_receipts" DROP CONSTRAINT "purchase_receipts_item_id_items_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_receipts" DROP CONSTRAINT "purchase_receipts_lot_id_stock_lots_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_receipts" DROP CONSTRAINT "purchase_receipts_stock_movement_id_stock_movements_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_supplier_prices" DROP CONSTRAINT "purchase_supplier_prices_supplier_id_suppliers_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_supplier_prices" DROP CONSTRAINT "purchase_supplier_prices_item_id_items_id_fk";
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" ADD CONSTRAINT "purchase_credit_note_lines_credit_note_id_workspace_fk" FOREIGN KEY ("workspace_id","credit_note_id") REFERENCES "public"."purchase_credit_notes"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" ADD CONSTRAINT "purchase_credit_note_lines_invoice_line_id_workspace_fk" FOREIGN KEY ("workspace_id","invoice_line_id") REFERENCES "public"."purchase_invoice_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_credit_note_lines" ADD CONSTRAINT "purchase_credit_note_lines_order_line_id_workspace_fk" FOREIGN KEY ("workspace_id","order_line_id") REFERENCES "public"."purchase_order_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_credit_notes" ADD CONSTRAINT "purchase_credit_notes_supplier_id_workspace_fk" FOREIGN KEY ("workspace_id","supplier_id") REFERENCES "public"."suppliers"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_credit_notes" ADD CONSTRAINT "purchase_credit_notes_invoice_id_workspace_fk" FOREIGN KEY ("workspace_id","invoice_id") REFERENCES "public"."purchase_invoices"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_invoice_id_workspace_fk" FOREIGN KEY ("workspace_id","invoice_id") REFERENCES "public"."purchase_invoices"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_order_line_id_workspace_fk" FOREIGN KEY ("workspace_id","order_line_id") REFERENCES "public"."purchase_order_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_purchase_order_id_workspace_fk" FOREIGN KEY ("workspace_id","purchase_order_id") REFERENCES "public"."purchase_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_item_id_workspace_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."items"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_supplier_id_workspace_fk" FOREIGN KEY ("workspace_id","supplier_id") REFERENCES "public"."suppliers"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_supersedes_id_workspace_fk" FOREIGN KEY ("workspace_id","supersedes_id") REFERENCES "public"."purchase_invoices"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_superseded_by_id_workspace_fk" FOREIGN KEY ("workspace_id","superseded_by_id") REFERENCES "public"."purchase_invoices"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_order_emails" ADD CONSTRAINT "purchase_order_emails_purchase_order_id_workspace_fk" FOREIGN KEY ("workspace_id","purchase_order_id") REFERENCES "public"."purchase_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_purchase_order_id_workspace_fk" FOREIGN KEY ("workspace_id","purchase_order_id") REFERENCES "public"."purchase_orders"("workspace_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_item_id_workspace_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."items"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_supplier_id_workspace_fk" FOREIGN KEY ("workspace_id","supplier_id") REFERENCES "public"."suppliers"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_delivery_location_id_workspace_fk" FOREIGN KEY ("workspace_id","delivery_location_id") REFERENCES "public"."stock_locations"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_purchase_order_id_workspace_fk" FOREIGN KEY ("workspace_id","purchase_order_id") REFERENCES "public"."purchase_orders"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_line_id_workspace_fk" FOREIGN KEY ("workspace_id","line_id") REFERENCES "public"."purchase_order_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_item_id_workspace_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."items"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_lot_id_workspace_fk" FOREIGN KEY ("workspace_id","lot_id") REFERENCES "public"."stock_lots"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_stock_movement_id_workspace_fk" FOREIGN KEY ("workspace_id","stock_movement_id") REFERENCES "public"."stock_movements"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_supplier_prices" ADD CONSTRAINT "purchase_supplier_prices_supplier_id_workspace_fk" FOREIGN KEY ("workspace_id","supplier_id") REFERENCES "public"."suppliers"("workspace_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "purchase_supplier_prices" ADD CONSTRAINT "purchase_supplier_prices_item_id_workspace_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."items"("workspace_id","id") ON DELETE no action ON UPDATE no action;
