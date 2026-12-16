-- Customer messages: the customer writes from the portal, and only staff who hold the messaging
-- permission can read or answer. Nothing else in the portal is reachable from a message.
--
-- Safe to run twice: table, indexes, permissions and grants are all guarded.

CREATE TABLE IF NOT EXISTS customer_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  order_id UUID REFERENCES production_orders(id) ON DELETE SET NULL,
  author_user_id UUID NOT NULL REFERENCES users(id),
  author_kind TEXT NOT NULL CHECK (author_kind IN ('CUSTOMER','STAFF')),
  body TEXT NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  staff_read_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_customer_messages_customer ON customer_messages(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_messages_unread
  ON customer_messages(customer_id) WHERE staff_read_at IS NULL AND author_kind = 'CUSTOMER';

INSERT INTO permissions(code,module,entity,action,scope) VALUES
  ('customer_portal.message.send_own','customer_portal','customer_message','send','own'),
  ('customer_portal.message.view','customer_portal','customer_message','view','all'),
  ('customer_portal.message.reply','customer_portal','customer_message','reply','all')
ON CONFLICT(code) DO NOTHING;

-- The customer only sends and reads their own thread.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code='customer' AND p.code IN ('customer_portal.message.send_own')
ON CONFLICT DO NOTHING;

-- Staff who already manage customers can read and answer the messages.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager') AND p.code IN ('customer_portal.message.view','customer_portal.message.reply')
ON CONFLICT DO NOTHING;
