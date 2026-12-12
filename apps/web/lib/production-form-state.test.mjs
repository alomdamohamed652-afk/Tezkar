import { test } from "node:test";
import assert from "node:assert/strict";
import { planPreferenceApplication } from "./production-form-state.mjs";

const saved = { employeeId: "emp-1", shiftId: "shift-1", productionTypeId: "type-1" };

test("the saved worker, shift and production type are applied the first time the page opens", () => {
  const plan = planPreferenceApplication({ applied: false, touched: {}, preferences: saved, fallbackProductionTypeId: "type-0" });
  assert.equal(plan.applied, true);
  assert.deepEqual(plan.patch, { employeeId: "emp-1", shiftId: "shift-1", productionTypeId: "type-1" });
});

test("a later load never re-applies the preferences, so a reload after saving keeps the new choice", () => {
  const plan = planPreferenceApplication({ applied: true, touched: {}, preferences: saved, fallbackProductionTypeId: "type-0" });
  assert.deepEqual(plan.patch, {}, "nothing may be overwritten after the first application");
  assert.equal(plan.applied, true);
});

test("a field the user touched before the first load finished keeps the user's value", () => {
  const plan = planPreferenceApplication({
    applied: false,
    touched: { employeeId: true },
    preferences: saved,
    fallbackProductionTypeId: "type-0"
  });
  assert.equal("employeeId" in plan.patch, false, "the worker chosen before the load finished wins");
  assert.equal(plan.patch.shiftId, "shift-1", "the untouched fields still take the saved values");
  assert.equal(plan.patch.productionTypeId, "type-1");
});

test("every touched field is left alone, even on the first load", () => {
  const plan = planPreferenceApplication({
    applied: false,
    touched: { employeeId: true, shiftId: true, productionTypeId: true },
    preferences: saved,
    fallbackProductionTypeId: "type-0"
  });
  assert.deepEqual(plan.patch, {});
  assert.equal(plan.applied, true);
});

test("without saved preferences the form starts empty and falls back to the first production type", () => {
  const plan = planPreferenceApplication({ applied: false, touched: {}, preferences: {}, fallbackProductionTypeId: "type-0" });
  assert.deepEqual(plan.patch, { employeeId: "", shiftId: "", productionTypeId: "type-0" });
});
