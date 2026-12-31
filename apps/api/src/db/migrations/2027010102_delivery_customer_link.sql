-- A delivery note belongs to a customer, and a hand-written note may exist with no order
-- at all (an item the system does not track, delivered straight to the customer).
-- The note still has to reach that customer in the portal, so the customer is what the
-- note hangs on.

ALTER TABLE delivery_permissions
  ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES customers(id);

UPDATE delivery_permissions d
SET customer_id = o.customer_id
FROM production_orders o
WHERE d.order_id = o.id
  AND d.customer_id IS NULL
  AND o.customer_id IS NOT NULL;

ALTER TABLE delivery_permissions ALTER COLUMN order_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_delivery_permissions_customer
  ON delivery_permissions(customer_id, created_at DESC);
