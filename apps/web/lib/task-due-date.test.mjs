import { test } from "node:test";
import assert from "node:assert/strict";
import { dueDateKey, localDateKey, formatDueDate, isOverdue } from "./task-due-date.mjs";

test("a DATE column sent as an ISO timestamp keeps its calendar day", () => {
  assert.equal(dueDateKey("2026-12-25T00:00:00.000Z"), "2026-12-25");
  assert.equal(dueDateKey("2026-12-25T22:00:00.000+02:00"), "2026-12-25");
});

test("a plain date from the API passes through unchanged", () => {
  assert.equal(dueDateKey("2026-12-25"), "2026-12-25");
});

test("a task without a due date has no key", () => {
  assert.equal(dueDateKey(null), "");
  assert.equal(dueDateKey(undefined), "");
  assert.equal(dueDateKey(""), "");
  assert.equal(dueDateKey("   "), "");
});

test("an unreadable value never renders as Invalid Date", () => {
  assert.equal(dueDateKey("not-a-date"), "");
  assert.equal(formatDueDate("not-a-date"), "");
  assert.ok(!formatDueDate("2026-12-25T00:00:00.000Z").includes("Invalid"));
});

test("the display date is the same day in Arabic, not shifted by the timezone", () => {
  const shown = formatDueDate("2026-12-25T00:00:00.000Z");
  const expected = new Date(2026, 11, 25).toLocaleDateString("ar-EG", { day: "numeric", month: "long", year: "numeric" });
  assert.equal(shown, expected);
  assert.ok(shown.includes("٢٥"), shown);
});

test("today is the local calendar day, not the UTC one", () => {
  const lateEvening = new Date(2026, 11, 24, 23, 30);
  assert.equal(localDateKey(lateEvening), "2026-12-24");
});

test("an open task with a past due date is late", () => {
  assert.equal(isOverdue("2026-12-20", "OPEN", "2026-12-21"), true);
  assert.equal(isOverdue("2026-12-20T00:00:00.000Z", "IN_PROGRESS", "2026-12-21"), true);
  assert.equal(isOverdue("2026-12-20", "BLOCKED", "2026-12-21"), true);
});

test("a task due today, in the future, or without a date is not late", () => {
  assert.equal(isOverdue("2026-12-21", "OPEN", "2026-12-21"), false);
  assert.equal(isOverdue("2026-12-22", "OPEN", "2026-12-21"), false);
  assert.equal(isOverdue(null, "OPEN", "2026-12-21"), false);
});

test("completed and cancelled tasks are never marked late", () => {
  assert.equal(isOverdue("2026-12-01", "COMPLETED", "2026-12-21"), false);
  assert.equal(isOverdue("2026-12-01", "CANCELLED", "2026-12-21"), false);
});
