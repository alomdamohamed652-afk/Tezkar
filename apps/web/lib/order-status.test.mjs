import { test } from "node:test";
import assert from "node:assert/strict";
import { ORDER_STATUS_TRANSITIONS, allowedStatusTargets, canChangeStatus, statusOptionsFor, ORDER_STATUS_OPTIONS } from "./order-status.mjs";

test("a draft order can be planned or started directly, but not completed", () => {
  assert.deepEqual(allowedStatusTargets("DRAFT"), ["PLANNED", "IN_PROGRESS"]);
});

test("a planned order can start production, fall back to draft, or be completed once its stages are done", () => {
  assert.deepEqual(allowedStatusTargets("PLANNED"), ["DRAFT", "IN_PROGRESS", "COMPLETED"]);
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

test("the picker lists every status the screen supports, so it never shrinks to two entries", () => {
  for (const status of Object.keys(ORDER_STATUS_TRANSITIONS)) {
    assert.equal(statusOptionsFor(status).length, ORDER_STATUS_OPTIONS.length, `${status} must list every status`);
  }
});

test("a status the API would refuse is listed but disabled", () => {
  const options = statusOptionsFor("IN_PROGRESS");
  const byValue = new Map(options.map(option => [option.value, option]));
  assert.equal(byValue.get("DRAFT").disabled, true, "draft is not reachable from in-progress");
  assert.equal(byValue.get("PLANNED").disabled, false);
  assert.equal(byValue.get("COMPLETED").disabled, false);
  assert.equal(byValue.get("IN_PROGRESS").disabled, false, "the current status stays selectable as a no-op");
});

test("a completed order can only move back to in-progress", () => {
  const options = statusOptionsFor("COMPLETED");
  const enabled = options.filter(option => !option.disabled).map(option => option.value);
  assert.deepEqual(enabled, ["IN_PROGRESS", "COMPLETED"]);
});
