import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const routes = readFileSync(
  new URL("../src/modules/warehouse/warehouse.routes.ts", import.meta.url),
  "utf8",
);

function issueSource() {
  const start = routes.indexOf('app.post("/api/warehouse/orders/:orderId/issue"');
  assert.notEqual(start, -1, "one-step order issue endpoint must exist");
  const end = routes.indexOf('app.patch("/api/warehouse/stock/cost"', start);
  assert.notEqual(end, -1, "the stock cost endpoint must follow the issue endpoint");
  return routes.slice(start, end);
}

test("issuing stock to an order needs the warehouse move permission", () => {
  assert.match(issueSource(), /requirePermission\("warehouse\.move"\)/);
});

test("a repeated request key returns the recorded movements instead of issuing twice", () => {
  const source = issueSource();
  assert.match(source, /pg_advisory_xact_lock\(hashtextextended\(\$1,0\)\)/);
  assert.match(source, /reference_type='ORDER_ISSUE' AND reference_id=\$1/);
  assert.match(source, /replay:true/);
  assert.match(source, /IDEMPOTENCY_KEY_REUSED/);
});

test("a closed or missing order is refused on the server", () => {
  const source = issueSource();
  assert.match(source, /ORDER_NOT_FOUND/);
  assert.match(source, /ORDER_CANCELLED/);
  assert.match(source, /ORDER_COMPLETED/);
});

test("the material leaves its warehouse and enters the production warehouse in one transaction", () => {
  const source = issueSource();
  assert.match(source, /changeBalance\(client,line\.productId,line\.warehouseId,sourceLocationId,-line\.quantity/);
  assert.match(source, /changeBalance\(client,line\.productId,targetId,targetLocationId,line\.quantity,consumed\.unitCost\)/);
  assert.match(source, /'OUT'/);
  assert.match(source, /'TRANSFER_IN'/);
  // Both movements carry the order, so the issue shows up against the order and its cost.
  assert.equal((source.match(/order_id,reference_type,reference_id\)/g) ?? []).length, 2);
  assert.match(source, /SAME_WAREHOUSE_TRANSFER/);
});

test("the cost comes from the stored lots, not from the average price alone", () => {
  const source = issueSource();
  assert.match(source, /consumeInventoryLots\(/);
  assert.match(source, /adjustStockValueAfterLotConsumption\(/);
  assert.match(source, /createInventoryLot\(/);
  assert.match(source, /sourceType:"ORDER_ISSUE"/);
});
