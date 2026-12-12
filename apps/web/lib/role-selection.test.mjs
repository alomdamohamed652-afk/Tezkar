import { test } from "node:test";
import assert from "node:assert/strict";
import { toggleRoleCode, roleSelectionSummary, normalizedRoleCodes } from "./role-selection.mjs";

const roles = [
  { code: "shift_leader", name: "رئيس وردية" },
  { code: "accountant", name: "محاسب" },
  { code: "worker", name: "عامل" }
];

test("toggling a role adds it without touching the roles already assigned", () => {
  assert.deepEqual(toggleRoleCode(["shift_leader"], "accountant"), ["shift_leader", "accountant"]);
  assert.deepEqual(toggleRoleCode([], "worker"), ["worker"]);
});

test("toggling an assigned role removes only that role", () => {
  assert.deepEqual(toggleRoleCode(["shift_leader", "accountant"], "shift_leader"), ["accountant"]);
});

test("an empty or missing code leaves the assignment alone", () => {
  assert.deepEqual(toggleRoleCode(["worker"], ""), ["worker"]);
  assert.deepEqual(toggleRoleCode(undefined, "worker"), ["worker"]);
  assert.deepEqual(toggleRoleCode(null, ""), []);
});

test("the summary shows role names and falls back to the code", () => {
  assert.equal(roleSelectionSummary(["shift_leader", "accountant"], roles), "رئيس وردية، محاسب");
  assert.equal(roleSelectionSummary(["shift_leader", "ghost_role"], roles), "رئيس وردية، ghost_role");
  assert.equal(roleSelectionSummary([], roles), "");
});

test("the update payload is de-duplicated and sorted", () => {
  assert.deepEqual(normalizedRoleCodes(["worker", "accountant", "worker"]), ["accountant", "worker"]);
  assert.deepEqual(normalizedRoleCodes(undefined), []);
});
