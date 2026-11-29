import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
test("A@0, B@48, drop A one hour before C, create C at B+48h", () => {
  const A = { id: "A", createdAt: h(0), verified: true }, B = { id: "B", createdAt: h(48), verified: true };
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(47)).action, "none");
  assert.equal(nextStep(true, [A], h(48)).action, "create");
  assert.equal(nextStep(true, [A, B], h(94)).action, "none");
  const drop = nextStep(true, [A, B], h(95));
  assert.equal(drop.action, "drop_oldest");
  assert.equal(drop.action === "drop_oldest" && drop.oldestId, "A");
  assert.equal(nextStep(true, [A, { ...B, verified: false }], h(95)).action, "blocked", "never drop when newest is unverified");
  assert.equal(nextStep(true, [A, B], h(96)).action, "blocked", "no create while two snapshots exist");
  assert.equal(nextStep(true, [B], h(96)).action, "create");
  assert.equal(nextStep(true, [A], h(48), 100, 100).action, "blocked", "not enough free space");
});
