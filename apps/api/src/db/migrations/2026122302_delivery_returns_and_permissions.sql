-- Returns against a delivery note or a receipt note, plus the permissions the two note types were
-- missing (print, cancel, raise a return, approve a return).
--
-- Returns are QUANTITY ONLY. There is no price, no price difference and no money movement here: a
-- return never reads or writes delivery_value, unit_cost, custody, accounting or a customer balance.
-- Inventory value is kept correct by the stock ledger itself (the original movement's unit cost is
-- reused), which is bookkeeping, not a price on the return.
--
-- Additive only: two new tables, a new sequence, four new columns on warehouse_receipts (all with a
-- default so every existing row stays valid and the current behaviour is unchanged), indexes and
-- permission grants. Nothing is dropped, truncated or rewritten.
--
-- Safe to run twice: every object is guarded.

CREATE SEQUENCE IF NOT EXISTS stock_return_code_seq START 1;

-- Receipt notes had no state at all, so they could not be cancelled. POSTED is the state every
-- existing receipt is in, which is exactly what it did before this migration.
ALTER TABLE warehouse_receipts
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','CANCELLED'));
ALTER TABLE warehouse_receipts
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE warehouse_receipts
  ADD COLUMN IF NOT EXISTS cancelled_by UUID REFERENCES users(id);
ALTER TABLE warehouse_receipts
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

CREATE TABLE IF NOT EXISTS stock_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE DEFAULT ('RET-' || lpad(nextval('stock_return_code_seq')::TEXT,8,'0')),
  note_type TEXT NOT NULL CHECK (note_type IN ('DELIVERY','RECEIPT')),
  -- The note the return belongs to. The note itself is never edited by a return.
  delivery_permission_id UUID REFERENCES delivery_permissions(id),
  warehouse_receipt_id UUID REFERENCES warehouse_receipts(id),
  order_id UUID REFERENCES production_orders(id),
  customer_id UUID REFERENCES customers(id),
  -- A delivery that went to the wrong customer records where it should have gone.
  destination_customer_id UUID REFERENCES customers(id),
  destination_order_id UUID REFERENCES production_orders(id),
  reason_code TEXT NOT NULL CHECK (reason_code IN ('WRONG_CUSTOMER','QUALITY','DAMAGED','WRONG_ITEM','WRONG_SUPPLIER')),
  reason_note TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  CONSTRAINT stock_returns_note_chk CHECK (
    (note_type = 'DELIVERY' AND delivery_permission_id IS NOT NULL AND warehouse_receipt_id IS NULL)
    OR (note_type = 'RECEIPT' AND warehouse_receipt_id IS NOT NULL AND delivery_permission_id IS NULL)
  ),
  CONSTRAINT stock_returns_reason_note_chk CHECK (reason_note IS NULL OR length(btrim(reason_note)) BETWEEN 1 AND 1000),
  CONSTRAINT stock_returns_decision_note_chk CHECK (decision_note IS NULL OR length(btrim(decision_note)) BETWEEN 1 AND 1000)
);

CREATE TABLE IF NOT EXISTS stock_return_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_id UUID NOT NULL REFERENCES stock_returns(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id),
  -- The warehouse the goods come from: for a delivery it is the note's warehouse, for a receipt it
  -- is the warehouse that received them.
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  location_id UUID NOT NULL REFERENCES warehouse_locations(id),
  quantity NUMERIC(24,6) NOT NULL CHECK (quantity > 0),
  unit_id UUID NOT NULL REFERENCES units(id),
  -- RESTOCK: back into stock (delivery only). SUPPLIER: back out of stock (receipt only).
  -- SCRAP: out of the source warehouse and into the scrap warehouse.
  disposition TEXT NOT NULL CHECK (disposition IN ('RESTOCK','SUPPLIER','SCRAP')),
  scrap_warehouse_id UUID REFERENCES warehouses(id),
  scrap_location_id UUID REFERENCES warehouse_locations(id),
  -- An exchange: the replacement that enters stock instead of the returned item.
  replacement_product_id UUID REFERENCES products(id),
  replacement_quantity NUMERIC(24,6) CHECK (replacement_quantity IS NULL OR replacement_quantity > 0),
  replacement_warehouse_id UUID REFERENCES warehouses(id),
  replacement_location_id UUID REFERENCES warehouse_locations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT stock_return_lines_scrap_chk CHECK (
    (disposition = 'SCRAP' AND scrap_warehouse_id IS NOT NULL AND scrap_location_id IS NOT NULL)
    OR (disposition <> 'SCRAP' AND scrap_warehouse_id IS NULL AND scrap_location_id IS NULL)
  ),
  CONSTRAINT stock_return_lines_replacement_chk CHECK (
    (replacement_product_id IS NULL AND replacement_quantity IS NULL AND replacement_warehouse_id IS NULL AND replacement_location_id IS NULL)
    OR (replacement_product_id IS NOT NULL AND replacement_quantity IS NOT NULL AND replacement_warehouse_id IS NOT NULL AND replacement_location_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_stock_returns_delivery ON stock_returns(delivery_permission_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_returns_receipt ON stock_returns(warehouse_receipt_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_returns_status ON stock_returns(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_returns_note_type ON stock_returns(note_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_return_lines_return ON stock_return_lines(return_id);
CREATE INDEX IF NOT EXISTS idx_stock_return_lines_product ON stock_return_lines(product_id, warehouse_id);

ALTER TABLE stock_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_return_lines ENABLE ROW LEVEL SECURITY;

INSERT INTO permissions(code,module,entity,action,scope) VALUES
  ('deliveries.print','warehouse','delivery','print','all'),
  ('deliveries.cancel','warehouse','delivery','cancel','all'),
  ('deliveries.return.create','warehouse','delivery_return','create','all'),
  ('deliveries.return.approve','warehouse','delivery_return','approve','all'),
  ('warehouse.receipt.print','warehouse','receipt','print','all'),
  ('warehouse.receipt.cancel','warehouse','receipt','cancel','all'),
  ('warehouse.receipt.return.create','warehouse','receipt_return','create','all'),
  ('warehouse.receipt.return.approve','warehouse','receipt_return','approve','all')
ON CONFLICT(code) DO NOTHING;

-- Printing and raising a return follow whoever can already create that kind of note today, so no
-- new audience is opened for them.
INSERT INTO role_permissions(role_id,permission_id)
SELECT DISTINCT rp.role_id, target.id
  FROM role_permissions rp
  JOIN permissions source ON source.id = rp.permission_id
  CROSS JOIN permissions target
 WHERE source.code = 'deliveries.create'
   AND target.code IN ('deliveries.print','deliveries.return.create')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT DISTINCT rp.role_id, target.id
  FROM role_permissions rp
  JOIN permissions source ON source.id = rp.permission_id
  CROSS JOIN permissions target
 WHERE source.code IN ('warehouse.move','warehouse.receipt.create')
   AND target.code IN ('warehouse.receipt.print','warehouse.receipt.return.create')
ON CONFLICT DO NOTHING;

-- Cancelling a note and approving a return both change stock, so they stay with the two roles that
-- already release deliveries.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager','warehouse_manager')
   AND p.code IN ('deliveries.cancel','deliveries.return.approve','warehouse.receipt.cancel','warehouse.receipt.return.approve')
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('2026122302_delivery_returns_and_permissions') ON CONFLICT DO NOTHING;
