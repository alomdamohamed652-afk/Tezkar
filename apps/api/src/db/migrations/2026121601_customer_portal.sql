-- Customer portal: a customer is an entity of its own, one login account belongs to exactly one
-- customer, and a single order can be shared by a signed link without any login.
--
-- This file is written to be run by the owner from his own machine. It is idempotent: running it
-- twice changes nothing the second time. Order to run: this file alone, before deploying the API
-- build that expects it.

CREATE SEQUENCE IF NOT EXISTS customer_code_seq START 1;

CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE DEFAULT ('CUS-' || lpad(nextval('customer_code_seq')::TEXT,6,'0')),
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);

-- Orders carry the customer they belong to. customer_name stays as the free-text label the
-- screens already print; customer_id is what scoping and the portal use.
ALTER TABLE production_orders ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES customers(id);
CREATE INDEX IF NOT EXISTS idx_production_orders_customer ON production_orders(customer_id);

-- One login account belongs to at most one customer. A customer account is a users row like any
-- other (same login, same password reset), linked here instead of to an employee.
ALTER TABLE users ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES customers(id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_customer ON users(customer_id) WHERE customer_id IS NOT NULL;

-- Signed, revocable links that open one order for its customer without signing in.
-- Only the hash of the token is stored, so a database read cannot rebuild a working link.
CREATE TABLE IF NOT EXISTS order_access_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES production_orders(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES customers(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_order_access_tokens_order ON order_access_tokens(order_id);
CREATE INDEX IF NOT EXISTS idx_order_access_tokens_live
  ON order_access_tokens(order_id, expires_at) WHERE revoked_at IS NULL;

INSERT INTO permissions(code,module,entity,action,scope) VALUES
  ('customer_portal.view_own','customer_portal','order','view','own'),
  ('customer_portal.view','customer_portal','order','view','all'),
  ('customer_portal.manage','customer_portal','customer','manage','all'),
  ('customer_portal.link.create','customer_portal','order_link','create','all')
ON CONFLICT(code) DO NOTHING;

INSERT INTO roles(code,name,is_system,is_active)
VALUES ('customer','عميل',TRUE,TRUE)
ON CONFLICT(code) DO NOTHING;

-- The customer role only ever sees its own orders; nothing here reaches production, money or staff data.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code='customer' AND p.code IN ('customer_portal.view_own')
ON CONFLICT DO NOTHING;

-- Staff who already work with customers keep today's admin screens and can issue links.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager') AND p.code IN ('customer_portal.view','customer_portal.manage','customer_portal.link.create')
ON CONFLICT DO NOTHING;

-- Backfill: one customer per distinct order label, so existing orders have an owner to scope to.
-- Orders with no customer name stay unassigned and are simply not visible to any customer account.
INSERT INTO customers(name)
SELECT btrim(o.customer_name)
  FROM production_orders o
 WHERE o.customer_name IS NOT NULL
   AND btrim(o.customer_name) <> ''
   AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.name = btrim(o.customer_name))
 GROUP BY btrim(o.customer_name);

UPDATE production_orders o
   SET customer_id = c.id
  FROM customers c
 WHERE o.customer_id IS NULL
   AND o.customer_name IS NOT NULL
   AND c.name = btrim(o.customer_name);
