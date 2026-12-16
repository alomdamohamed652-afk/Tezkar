import { test } from "node:test";
import assert from "node:assert/strict";
import { ORDER_STATUS_TRANSITIONS, allowedStatusTargets, canChangeStatus } from "./order-status.mjs";

test("a draft order cannot jump straight to in-progress or completed, which is what the API rejects", () => {
  assert.deepEqual(allowedStatusTargets("DRAFT"), ["PLANNED"]);
});

test("a planned order can start production or fall back to draft, but cannot be completed in one step", () => {
  assert.deepEqual(allowedStatusTargets("PLANNED"), ["DRAFT", "IN_PROGRESS"]);
});

test("an in-progress order can be completed or moved back to planned", () => {
  assert.deepEqual(allowedStatusTargets("IN_PROGRESS"), ["COMPLETED", "PLANNED"]);
});

test("a completed order can only be reopened to in-progress", () => {
  assert.deepEqual(allowedStatusTargets("COMPLETED"), ["IN_PROGRESS"]);
});

test("the picker never offers cancellation, which the table handles through its own delete flow", () => {
  for (const status of Object.keys(ORDER_STATUS_TRANSITIONS)) {
    assert.ok(!allowedStatusTargets(status).includes("CANCELLED"), `${status} must not offer cancellation`);
  }
});

test("a cancelled order has no next status, so the row shows plain text instead of a picker", () => {
  assert.deepEqual(allowedStatusTargets("CANCELLED"), []);
  assert.equal(canChangeStatus("CANCELLED"), false);
});

test("every offered target is a real status that the API accepts in its enum", () => {
  const known = new Set(["DRAFT", "PLANNED", "IN_PROGRESS", "COMPLETED", "CANCELLED"]);
  for (const status of Object.keys(ORDER_STATUS_TRANSITIONS)) {
    for (const target of allowedStatusTargets(status)) {
      assert.ok(known.has(target), `${status} offers unknown status ${target}`);
      assert.notEqual(target, status, `${status} must not offer itself`);
    }
  }
});

test("an unknown status coming from an old record offers nothing instead of throwing", () => {
  assert.deepEqual(allowedStatusTargets("SOMETHING_OLD"), []);
  assert.equal(canChangeStatus("SOMETHING_OLD"), false);
});
