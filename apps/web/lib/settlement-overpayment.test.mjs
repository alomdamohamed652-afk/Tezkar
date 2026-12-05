import test from "node:test";
import assert from "node:assert/strict";
import { distributeProportionally, orderBornePreview } from "./settlement-overpayment.mjs";

const orders = [
  { orderId: "o1", orderCode: "ORD-1", orderName: "طلبية أولى", remaining: 1000 },
  { orderId: "o2", orderCode: "ORD-2", orderName: "طلبية ثانية", remaining: 200 },
  { orderId: "o3", orderCode: "ORD-3", orderName: "طلبية ثالثة", remaining: 150 }
];

test("preview splits the excess the same way the API does", () => {
  const preview = orderBornePreview({ amount: 1400, limit: 1350, orders });
  assert.equal(preview.covered, 1350);
  assert.equal(preview.excess, 50);
  assert.equal(preview.canDistribute, true);
  const total = Math.round(preview.parts.reduce((sum, part) => sum + part.amount, 0) * 100) / 100;
  assert.equal(total, 50);
  assert.equal(preview.parts[0].orderCode, "ORD-1");
  assert.ok(preview.parts[0].amount > preview.parts[1].amount);
});

test("no excess when the amount fits the limit", () => {
  const preview = orderBornePreview({ amount: 900, limit: 1350, orders });
  assert.equal(preview.excess, 0);
  assert.deepEqual(preview.parts, []);
});

test("preview without orders cannot distribute", () => {
  const preview = orderBornePreview({ amount: 1400, limit: 1000, orders: [] });
  assert.equal(preview.excess, 400);
  assert.equal(preview.canDistribute, false);
});

test("split closes on the total for awkward weights", () => {
  const parts = distributeProportionally(7.77, [{ key: "a", value: 1 }, { key: "b", value: 1 }, { key: "c", value: 1 }]);
  assert.equal(Math.round(parts.reduce((sum, part) => sum + part.amount, 0) * 100) / 100, 7.77);
});
