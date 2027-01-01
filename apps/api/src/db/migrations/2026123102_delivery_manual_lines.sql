-- Manual delivery note: a note that can carry hand-written items and a printed
-- display name, and that records the shortfall instead of refusing to be created.
--
-- Three things the note needs that the schema cannot express today:
--   1. A line that is not a warehouse product: the name and quantity are typed by
--      hand, so product_id and unit_id must be allowed to be empty. The name lives
--      in manual_item_name.
--   2. A printed name that differs from the product's own name. display_name is what
--      the note prints; products.name is never touched.
--   3. The gap between what was delivered and what the system had available. It is
--      stored per line as shortfall_quantity (positive = delivered above the
--      available quantity, 0 = within it) so the difference is explicit rather than
--      inferred later from a changing stock balance.
--
-- Existing rows are untouched: every current line has a product and a unit, no
-- display name and a zero shortfall, which reproduces today's behaviour exactly.
--
-- Safe to run twice: every change is guarded.

ALTER TABLE delivery_permission_lines
  ALTER COLUMN product_id DROP NOT NULL;

ALTER TABLE delivery_permission_lines
  ALTER COLUMN unit_id DROP NOT NULL;

ALTER TABLE delivery_permission_lines
  ADD COLUMN IF NOT EXISTS manual_item_name TEXT;

ALTER TABLE delivery_permission_lines
  ADD COLUMN IF NOT EXISTS display_name TEXT;

ALTER TABLE delivery_permission_lines
  ADD COLUMN IF NOT EXISTS shortfall_quantity NUMERIC(14,3) NOT NULL DEFAULT 0;

-- A line is either a real product or a hand-written item, never both and never neither.
ALTER TABLE delivery_permission_lines
  DROP CONSTRAINT IF EXISTS delivery_lines_product_or_manual_check;

ALTER TABLE delivery_permission_lines
  ADD CONSTRAINT delivery_lines_product_or_manual_check
  CHECK (
    (product_id IS NOT NULL AND manual_item_name IS NULL)
    OR (product_id IS NULL AND manual_item_name IS NOT NULL AND btrim(manual_item_name) <> '')
  );

ALTER TABLE delivery_permission_lines
  DROP CONSTRAINT IF EXISTS delivery_lines_shortfall_nonnegative_check;

ALTER TABLE delivery_permission_lines
  ADD CONSTRAINT delivery_lines_shortfall_nonnegative_check
  CHECK (shortfall_quantity >= 0);

INSERT INTO schema_migrations(version)
VALUES ('2026123102_delivery_manual_lines')
ON CONFLICT (version) DO NOTHING;
