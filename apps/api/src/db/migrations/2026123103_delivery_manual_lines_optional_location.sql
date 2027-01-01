-- A hand-written delivery line records a typed item name and a quantity; it is not
-- tied to a warehouse place and it moves no stock. The warehouse and the place are
-- therefore optional on a line. A product line still requires both, enforced in the
-- create route (LINE_LOCATION_REQUIRED).
ALTER TABLE delivery_permission_lines ALTER COLUMN warehouse_id DROP NOT NULL;
ALTER TABLE delivery_permission_lines ALTER COLUMN location_id DROP NOT NULL;
