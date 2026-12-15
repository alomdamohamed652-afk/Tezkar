import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pagePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "production", "page.tsx");
const source = await readFile(pagePath, "utf8");

test("no form action blocks on the full reference-data reload", () => {
  assert.equal(/await load\(\)/.test(source), false,
    "saving, reversing, deleting and editing must not wait for the whole page to reload");
});

test("each action refreshes the record list in the background instead", () => {
  assert.ok(source.includes('setDeductionReason("");void refreshProductionData(false);'),
    "saving refreshes the list without blocking the button");
  assert.ok(source.includes('void refreshProductionData(false);void loadAdjustments();'),
    "reversing refreshes the list and the adjustments in the background");
  assert.ok(source.includes('setDeletePassword("");void refreshProductionData(false)}'),
    "deleting refreshes the list in the background");
  assert.ok(source.includes('setEditTarget(null);void refreshProductionData(false);void loadAdjustments();'),
    "editing refreshes the list and the adjustments in the background");
});

test("the saved preferences are applied through the once-only planner", () => {
  assert.ok(source.includes("planPreferenceApplication({"),
    "the form must decide preference application through the tested planner");
  assert.ok(source.includes("preferencesApplied.current=preferencePlan.applied"));
  assert.ok(source.includes("employeeTouched.current") && source.includes("shiftTouched.current") && source.includes("productionTypeTouched.current"),
    "the three preference fields must record that the user chose a value");
});
