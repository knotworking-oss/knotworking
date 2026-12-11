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
-- A supplier invoice is for the facility of the orders it matches. One that matches orders at
-- several facilities, or none, goes to the primary (flagged for review when there are others).
ALTER TABLE purchase_invoices ADD COLUMN facility_id uuid;
--> statement-breakpoint
ALTER TABLE purchase_invoices ADD COLUMN facility_defaulted boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE purchase_invoices AS i
SET facility_id = m.facility_id
FROM (
  SELECT l.invoice_id, min(o.facility_id::text)::uuid AS facility_id
  FROM purchase_invoice_lines l
  JOIN purchase_orders o ON o.id = l.purchase_order_id
  WHERE l.purchase_order_id IS NOT NULL AND l.deleted_at IS NULL
  GROUP BY l.invoice_id
  HAVING count(DISTINCT o.facility_id) = 1
) AS m
WHERE m.invoice_id = i.id;
--> statement-breakpoint
UPDATE purchase_invoices AS i
SET facility_id = w.primary_facility_id, facility_defaulted = EXISTS (SELECT 1 FROM facilities f WHERE f.workspace_id = w.id AND f.id <> w.primary_facility_id)
FROM workspaces AS w
WHERE i.workspace_id = w.id AND i.facility_id IS NULL;
--> statement-breakpoint
ALTER TABLE purchase_invoices ALTER COLUMN facility_id SET NOT NULL,
  ADD CONSTRAINT purchase_invoices_workspace_facility_fk FOREIGN KEY (workspace_id, facility_id)
  REFERENCES facilities (workspace_id, id);
--> statement-breakpoint
CREATE INDEX purchase_invoices_facility_idx ON purchase_invoices (workspace_id, facility_id, status);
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
--> statement-breakpoint
CREATE FUNCTION default_purchase_invoice_facility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT primary_facility_id INTO NEW.facility_id FROM workspaces WHERE id = NEW.workspace_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER purchase_invoice_facility BEFORE INSERT ON purchase_invoices
FOR EACH ROW WHEN (NEW.facility_id IS NULL) EXECUTE FUNCTION default_purchase_invoice_facility();
