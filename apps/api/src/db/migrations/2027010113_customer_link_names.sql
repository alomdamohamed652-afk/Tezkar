-- Customer links become something the staff manages instead of re-creating: every link carries a
-- name, the raw token is kept so the copy button can hand the same link out again, and a link
-- with no order covers all of that customer's orders.

ALTER TABLE order_access_tokens ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE order_access_tokens ADD COLUMN IF NOT EXISTS token_plain TEXT;

CREATE INDEX IF NOT EXISTS order_access_tokens_customer_idx ON order_access_tokens (customer_id, created_at DESC);
