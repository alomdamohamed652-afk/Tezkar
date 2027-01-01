-- Samples: a customer asks for a sample before there is an order.
-- A sample belongs to a customer, carries a product from the catalogue or a typed
-- item name, and keeps its own produced and ready quantities (both entered by hand).
-- It is internal only: the customer portal never shows a sample; it shows the order
-- it becomes.

CREATE SEQUENCE IF NOT EXISTS sample_code_seq START 1;

CREATE TABLE IF NOT EXISTS samples (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE DEFAULT ('SMP-' || lpad(nextval('sample_code_seq')::TEXT, 8, '0')),
  customer_id UUID NOT NULL REFERENCES customers(id),
  product_id UUID REFERENCES products(id),
  item_name TEXT,
  unit_id UUID REFERENCES units(id),
  quantity NUMERIC(18,3) NOT NULL CHECK (quantity > 0),
  produced_quantity NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (produced_quantity >= 0),
  ready_quantity NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (ready_quantity >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
    CHECK (status IN ('PENDING_APPROVAL','IN_PROGRESS','DELIVERED','CANCELLED')),
  requested_at DATE NOT NULL DEFAULT CURRENT_DATE,
  due_date DATE,
  delivered_at TIMESTAMPTZ,
  notes TEXT,
  converted_order_id UUID REFERENCES production_orders(id),
  converted_at TIMESTAMPTZ,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT samples_item_chk CHECK (
    product_id IS NOT NULL OR (item_name IS NOT NULL AND length(btrim(item_name)) > 0)
  ),
  CONSTRAINT samples_ready_lte_produced_chk CHECK (ready_quantity <= produced_quantity)
);

CREATE INDEX IF NOT EXISTS idx_samples_customer ON samples(customer_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_samples_status ON samples(status, requested_at DESC);

-- Who made the sample: a worker on a stage, or a machine on a stage. The unit price is
-- typed by the manager for this sample, not taken from the catalogue rates, and it is
-- what the worker's account is credited with once the line is approved.
CREATE TABLE IF NOT EXISTS sample_production_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sample_id UUID NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id),
  machine_id UUID REFERENCES machines(id),
  stage_id UUID NOT NULL REFERENCES stages(id),
  quantity NUMERIC(18,3) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  work_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED')),
  approved_by UUID REFERENCES users(id),
  approved_at TIMESTAMPTZ,
  notes TEXT,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sample_lines_producer_chk CHECK (employee_id IS NOT NULL OR machine_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_sample_lines_sample ON sample_production_lines(sample_id);
CREATE INDEX IF NOT EXISTS idx_sample_lines_employee ON sample_production_lines(employee_id, work_date DESC);

-- Photos, stored the same way as task attachments: metadata here, bytes in the
-- companion table, compressed on upload by the existing image service.
CREATE TABLE IF NOT EXISTS sample_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sample_id UUID NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
  filename TEXT,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  uploaded_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sample_attachments_sample ON sample_attachments(sample_id);

CREATE TABLE IF NOT EXISTS sample_attachment_content (
  attachment_id UUID PRIMARY KEY REFERENCES sample_attachments(id) ON DELETE CASCADE,
  content BYTEA NOT NULL
);

INSERT INTO permissions (code, module, entity, action, scope)
VALUES
  ('samples.view', 'samples', 'sample', 'view', 'all'),
  ('samples.create', 'samples', 'sample', 'create', 'all'),
  ('samples.manage', 'samples', 'sample', 'manage', 'all'),
  ('samples.approve', 'samples', 'sample', 'approve', 'all')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE p.code IN ('samples.view','samples.create','samples.manage','samples.approve')
  AND (
    (r.code IN ('admin','manager') AND p.code IN ('samples.view','samples.create','samples.manage','samples.approve'))
    OR (r.code IN ('production_manager') AND p.code IN ('samples.view','samples.create','samples.manage'))
    OR (r.code IN ('general_manager','read_only','warehouse_manager') AND p.code = 'samples.view')
  )
ON CONFLICT DO NOTHING;
