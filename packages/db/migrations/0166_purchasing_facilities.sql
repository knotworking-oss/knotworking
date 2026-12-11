-- A purchase order delivers to one facility: its delivery location's, else the workspace primary
-- (flagged for review when the workspace has other facilities).
ALTER TABLE purchase_orders ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE purchase_orders ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE purchase_orders AS o
SET facility_id = l.facility_id
FROM stock_locations AS l
WHERE l.id = o.delivery_location_id AND l.workspace_id = o.workspace_id;
--> statement-breakpoint
UPDATE purchase_orders AS o
SET facility_id = w.primary_facility_id, facility_defaulted = EXISTS (SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id)
FROM workspaces AS w
WHERE o.workspace_id = w.id AND o.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE purchase_orders ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT purchase_orders_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX purchase_orders_facility_idx ON purchase_orders (workspace_id, facility_id, status);
--> statement-breakpoint
-- A supplier invoice is for the facility of the orders matched across its version family
-- (workspace, supplier, lower(invoice_number)). Unmatched invoices and legacy invoices matching
-- orders across multiple facilities stay null (group-only: visible only with all-facilities access).
ALTER TABLE purchase_invoices ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE purchase_invoices AS i
SET facility_id = CASE WHEN m.facility_count = 1 THEN m.single_facility_id ELSE NULL END,
    facility_defaulted = (m.facility_count > 1)
FROM (
  SELECT
    i2.workspace_id,
    i2.supplier_id,
    lower(i2.invoice_number) AS norm_number,
    count(DISTINCT o.facility_id) AS facility_count,
    min(o.facility_id::text)::uuid AS single_facility_id
  FROM purchase_invoices i2
  JOIN purchase_invoice_lines l
    ON l.invoice_id = i2.id
   AND l.workspace_id = i2.workspace_id
   AND l.purchase_order_id IS NOT NULL
   AND l.deleted_at IS NULL
  JOIN purchase_orders o
    ON o.id = l.purchase_order_id
   AND o.workspace_id = i2.workspace_id
  GROUP BY i2.workspace_id, i2.supplier_id, lower(i2.invoice_number)
) AS m
WHERE m.workspace_id = i.workspace_id
  AND m.supplier_id = i.supplier_id
  AND m.norm_number = lower(i.invoice_number);
--> statement-breakpoint
ALTER TABLE purchase_invoices
  ADD CONSTRAINT purchase_invoices_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX purchase_invoices_facility_idx ON purchase_invoices (workspace_id, facility_id, status);
--> statement-breakpoint
-- Backfill historical purchasing attachment sync stamps so restricted viewers don't replay them.
UPDATE sync_changes AS sc
SET facility_id = o.facility_id
FROM attachments AS a
JOIN purchase_orders AS o ON o.id = a.entity_id AND o.workspace_id = a.workspace_id
WHERE sc.entity = 'attachment'
  AND sc.facility_id IS NULL
  AND sc.entity_id = a.id
  AND sc.workspace_id = a.workspace_id
  AND a.entity_type = 'purchase_order';
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = i.facility_id
FROM attachments AS a
JOIN purchase_invoices AS i ON i.id = a.entity_id AND i.workspace_id = a.workspace_id
WHERE sc.entity = 'attachment'
  AND sc.facility_id IS NULL
  AND sc.entity_id = a.id
  AND sc.workspace_id = a.workspace_id
  AND a.entity_type = 'purchase_invoice'
  AND i.facility_id IS NOT NULL;
--> statement-breakpoint
UPDATE sync_changes AS sc
SET facility_id = o.facility_id
FROM attachments AS a
JOIN purchase_receipts AS r ON r.id = a.entity_id AND r.workspace_id = a.workspace_id
JOIN purchase_orders AS o ON o.id = r.purchase_order_id AND o.workspace_id = r.workspace_id
WHERE sc.entity = 'attachment'
  AND sc.facility_id IS NULL
  AND sc.entity_id = a.id
  AND sc.workspace_id = a.workspace_id
  AND a.entity_type IN ('purchase_receipt', 'purchase_receipt_line');
--> statement-breakpoint
-- Backfill historical purchase-order approval notifications with their order's facility.
UPDATE notifications AS n
SET facility_id = o.facility_id
FROM purchase_orders AS o
WHERE n.type = 'purchase_order_approval_needed'
  AND n.facility_id IS NULL
  AND n.workspace_id = o.workspace_id
  AND (n.data->>'subjectId') ~ '^[0-9a-fA-F-]{36}$'
  AND o.id = (n.data->>'subjectId')::uuid;
--> statement-breakpoint
CREATE FUNCTION default_purchase_order_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.facility_id := coalesce(
    (SELECT facility_id FROM stock_locations WHERE id = NEW.delivery_location_id AND workspace_id = NEW.workspace_id),
    (SELECT primary_facility_id FROM workspaces WHERE id = NEW.workspace_id)
  );
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER purchase_order_facility BEFORE INSERT ON purchase_orders
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_purchase_order_facility();
