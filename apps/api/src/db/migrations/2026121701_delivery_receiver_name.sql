-- Receiver name on the delivery note: printed next to the warehouse officer's
-- name, in the same style. Nullable on purpose: every document issued before
-- this column keeps its blank signature line, exactly as it was printed.
ALTER TABLE delivery_permissions
  ADD COLUMN IF NOT EXISTS receiver_name TEXT;

INSERT INTO schema_migrations(version)
VALUES ('2026121701_delivery_receiver_name')
ON CONFLICT (version) DO NOTHING;
