-- Tezkar warehouse stock count (inventory count). Additive only: new tables, no change to existing tables.
-- A shortage is posted as a normal OUT stock movement charged to the chosen order.
-- A surplus enters stock as an ADJUSTMENT IN lot and is recorded here as a SURPLUS_REVERSAL
-- allocation, which order cost queries subtract from the chosen order's material cost.

CREATE SEQUENCE IF NOT EXISTS stock_count_code_seq START WITH 1;

CREATE TABLE IF NOT EXISTS stock_counts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE DEFAULT ('CNT-' || lpad(nextval('stock_count_code_seq')::TEXT,6,'0')),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  count_date DATE NOT NULL DEFAULT current_date,
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_count_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id UUID NOT NULL REFERENCES stock_counts(id) ON DELETE RESTRICT,
  product_id UUID NOT NULL REFERENCES products(id),
  location_id UUID NOT NULL REFERENCES warehouse_locations(id),
  system_qty NUMERIC(24,6) NOT NULL CHECK (system_qty >= 0),
  counted_qty NUMERIC(24,6) NOT NULL CHECK (counted_qty >= 0),
  diff_qty NUMERIC(24,6) NOT NULL,
  CHECK (diff_qty = counted_qty - system_qty)
);
CREATE INDEX IF NOT EXISTS idx_stock_count_lines_count ON stock_count_lines(count_id);

CREATE TABLE IF NOT EXISTS stock_count_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  count_id UUID NOT NULL REFERENCES stock_counts(id) ON DELETE RESTRICT,
  line_id UUID NOT NULL REFERENCES stock_count_lines(id) ON DELETE RESTRICT,
  order_id UUID NOT NULL REFERENCES production_orders(id),
  kind TEXT NOT NULL CHECK (kind IN ('SHORTAGE','SURPLUS_REVERSAL')),
  quantity NUMERIC(24,6) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(24,8) NOT NULL CHECK (unit_price >= 0),
  lot_cost NUMERIC(24,8) NOT NULL CHECK (lot_cost >= 0),
  stock_movement_id UUID REFERENCES stock_movements(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_count_alloc_order ON stock_count_allocations(order_id, kind);
CREATE INDEX IF NOT EXISTS idx_stock_count_alloc_count ON stock_count_allocations(count_id);
