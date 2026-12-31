-- One link per customer instead of one link per order.
-- A token may now be scoped to a customer alone; the portal then opens every order and
-- every delivery note of that customer. Order-scoped tokens keep working unchanged.

ALTER TABLE order_access_tokens ALTER COLUMN order_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'order_access_tokens_scope_chk'
  ) THEN
    ALTER TABLE order_access_tokens
      ADD CONSTRAINT order_access_tokens_scope_chk
      CHECK (order_id IS NOT NULL OR customer_id IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_order_access_tokens_customer
  ON order_access_tokens(customer_id)
  WHERE customer_id IS NOT NULL AND revoked_at IS NULL;
