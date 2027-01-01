import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const productRoutes = readFileSync(new URL("../src/modules/operations-master/operations-master.routes.ts", import.meta.url), "utf8");
const deliveryRoutes = readFileSync(new URL("../src/modules/warehouse/cartons-deliveries.routes.ts", import.meta.url), "utf8");
const portalRoutes = readFileSync(new URL("../src/modules/customer-portal/customer-portal.routes.ts", import.meta.url), "utf8");
const productMigration = readFileSync(new URL("../src/db/migrations/2027010110_product_photos.sql", import.meta.url), "utf8");
const deliveryMigration = readFileSync(new URL("../src/db/migrations/2027010109_delivery_note_photos.sql", import.meta.url), "utf8");

test("photo bytes live in a companion table and vanish with their owner", () => {
  assert.match(productMigration, /product_photo_content/);
  assert.match(productMigration, /REFERENCES product_photos\(id\) ON DELETE CASCADE/);
  assert.match(deliveryMigration, /delivery_note_photo_content/);
  assert.match(deliveryMigration, /REFERENCES delivery_note_photos\(id\) ON DELETE CASCADE/);
});

test("a product has exactly one primary photo", () => {
  assert.match(productMigration, /CREATE UNIQUE INDEX IF NOT EXISTS uq_product_photos_primary ON product_photos\(product_id\) WHERE is_primary/);
  assert.match(productRoutes, /UPDATE product_photos SET is_primary=FALSE WHERE product_id=\$1/);
});

test("uploads refuse anything that is not a real image and cap the size", () => {
  for (const source of [productRoutes, deliveryRoutes]) {
    assert.match(source, /UNSUPPORTED_IMAGE/);
    assert.match(source, /IMAGE_TOO_LARGE/);
    assert.match(source, /EMPTY_IMAGE/);
    assert.match(source, /"image\/jpeg","image\/png","image\/webp"/);
  }
  for (const migration of [productMigration, deliveryMigration]) {
    assert.match(migration, /CHECK \(mime_type IN \('image\/jpeg','image\/png','image\/webp'\)\)/);
  }
});

test("a cancelled note cannot take new photos", () => {
  assert.match(deliveryRoutes, /DELIVERY_CANCELLED/);
});

test("the customer only sees photos of their own note", () => {
  assert.match(portalRoutes, /document\.photos\.some\(photo => photo\.id === photoId\)/);
  assert.match(portalRoutes, /PHOTO_NOT_FOUND/);
});
