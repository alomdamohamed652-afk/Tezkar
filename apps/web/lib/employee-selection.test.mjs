import { test } from "node:test";
import assert from "node:assert/strict";
import { filterEmployees, normalizeEmployeeSearch, toggleEmployeeId } from "./employee-selection.mjs";

const employees = [
  { id: "e3", code: "EMP-000003", full_name: "محمد أحمد" },
  { id: "e4", code: "EMP-000004", full_name: "جاد أسامه" },
  { id: "e5", code: "EMP-000005", full_name: "محمد وافي" },
  { id: "e9", code: "EMP-000009", full_name: "مصطفي أيمن" }
];

test("an empty search keeps every employee in the list", () => {
  assert.deepEqual(filterEmployees(employees, ""), employees);
  assert.deepEqual(filterEmployees(employees, "   "), employees);
  assert.deepEqual(filterEmployees(undefined, ""), []);
});

test("the search matches the name and ignores alef and ya variants", () => {
  assert.deepEqual(filterEmployees(employees, "احمد").map(x => x.id), ["e3"]);
  assert.deepEqual(filterEmployees(employees, "أسامه").map(x => x.id), ["e4"]);
  assert.deepEqual(filterEmployees(employees, "مصطفي").map(x => x.id), ["e9"]);
});

test("the search matches the employee code whatever the case or the dash", () => {
  assert.deepEqual(filterEmployees(employees, "emp-000005").map(x => x.id), ["e5"]);
  assert.deepEqual(filterEmployees(employees, "EMP-000009").map(x => x.id), ["e9"]);
  assert.deepEqual(filterEmployees(employees, "000003").map(x => x.id), ["e3"]);
});

test("the search ignores tashkeel and tatweel and reports no match honestly", () => {
  assert.equal(normalizeEmployeeSearch("مُحَمَّد"), normalizeEmployeeSearch("محمد"));
  assert.equal(normalizeEmployeeSearch("محـــمد"), normalizeEmployeeSearch("محمد"));
  assert.deepEqual(filterEmployees(employees, "زيد"), []);
});

test("toggling an employee adds or removes only that one", () => {
  assert.deepEqual(toggleEmployeeId(["e3"], "e5"), ["e3", "e5"]);
  assert.deepEqual(toggleEmployeeId(["e3", "e5"], "e3"), ["e5"]);
  assert.deepEqual(toggleEmployeeId([], "e4"), ["e4"]);
});

test("an empty id leaves the selection alone and missing input starts empty", () => {
  assert.deepEqual(toggleEmployeeId(["e3"], ""), ["e3"]);
  assert.deepEqual(toggleEmployeeId(undefined, "e3"), ["e3"]);
  assert.deepEqual(toggleEmployeeId(null, ""), []);
});
