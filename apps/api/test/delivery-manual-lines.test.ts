import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const routes = readFileSync(
  new URL("../src/modules/warehouse/cartons-deliveries.routes.ts", import.meta.url),
  "utf8",
);
const migration = readFileSync(
  new URL("../src/db/migrations/2026123102_delivery_manual_lines.sql", import.meta.url),
  "utf8",
);
const locationMigration = readFileSync(
  new URL("../src/db/migrations/2026123103_delivery_manual_lines_optional_location.sql", import.meta.url),
  "utf8",
);

function createRouteSource() {
  const start = routes.indexOf('app.post("/api/delivery-permissions",');
  assert.notEqual(start, -1, "delivery create endpoint must exist");
  const end = routes.indexOf('app.post("/api/delivery-permissions/:id/release"', start);
  assert.notEqual(end, -1, "release endpoint must follow the create endpoint");
  return routes.slice(start, end);
}

function releaseRouteSource() {
  const start = routes.indexOf('app.post("/api/delivery-permissions/:id/release"');
  assert.notEqual(start, -1, "release endpoint must exist");
  return routes.slice(start, routes.indexOf("return {data:redactDeliveryValue(row,canViewFinancials)}", start));
}

test("the migration allows a hand-written line, a printed name and a recorded shortfall", () => {
  assert.match(migration, /ALTER COLUMN product_id DROP NOT NULL/);
  assert.match(migration, /ALTER COLUMN unit_id DROP NOT NULL/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS manual_item_name TEXT/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS display_name TEXT/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS shortfall_quantity NUMERIC\(14,3\) NOT NULL DEFAULT 0/);
  // A line is either a real product or a hand-written item, never both and never neither.
  assert.match(migration, /delivery_lines_product_or_manual_check/);
  assert.match(migration, /product_id IS NOT NULL AND manual_item_name IS NULL/);
  assert.match(migration, /product_id IS NULL AND manual_item_name IS NOT NULL/);
  assert.match(migration, /INSERT INTO schema_migrations\(version\)/);
  // A hand-written line has no place, so the line cannot require one.
  assert.match(locationMigration, /delivery_permission_lines ALTER COLUMN warehouse_id DROP NOT NULL/);
  assert.match(locationMigration, /delivery_permission_lines ALTER COLUMN location_id DROP NOT NULL/);
});

test("a delivery note accepts a manual line with a typed name", () => {
  const endpoint = createRouteSource();
  // The request schema lives above the route; it is what accepts a manual line.
  assert.match(routes, /productId:z\.string\(\)\.uuid\(\)\.optional\(\)/);
  assert.match(routes, /itemName:z\.string\(\)\.trim\(\)\.min\(1\)\.max\(200\)\.optional\(\)/);
  assert.match(endpoint, /if\(!line\.productId\)\{/);
  assert.match(endpoint, /MANUAL_ITEM_NAME_REQUIRED/);
  assert.match(endpoint, /INSERT INTO delivery_permission_lines\([^)]*manual_item_name,display_name\)/);
});

test("the note is not refused when the delivered quantity is above what the system knows", () => {
  const endpoint = createRouteSource();
  // The old hard stop on the entitlement is gone; the gap is recorded instead.
  assert.doesNotMatch(endpoint, /DELIVERY_EXCEEDS_PRODUCTION/);
  // The gap never goes negative and never exceeds what the note delivers.
  assert.match(endpoint, /const shortfallQuantity=Math\.min\(Number\(line\.quantity\),Math\.max\(0,Number\(line\.quantity\)-Math\.max\(0,deliverableAvailable\)\)\)/);
  assert.match(endpoint, /display_name,shortfall_quantity\)/);
  // Physical stock is still protected: the stock and order guards stay in place.
  assert.match(endpoint, /DELIVERY_EXCEEDS_STOCK/);
  assert.match(endpoint, /DELIVERY_EXCEEDS_ORDER/);
});

test("a printed name changes the note only, and a manual line moves no stock", () => {
  const release = releaseRouteSource();
  assert.match(release, /if\(!line\.product_id\) continue;/);
  assert.match(release, /filter\(Boolean\)\)\]\.map\(String\)/);
  // The product name itself is never rewritten.
  assert.doesNotMatch(routes, /UPDATE products SET name=/);
  assert.match(routes, /'display_name',l\.display_name/);
  assert.match(routes, /'shortfall_quantity',l\.shortfall_quantity/);
});
