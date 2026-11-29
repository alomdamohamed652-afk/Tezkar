import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
const s = (id: string, at: number, verified = true) => ({ id, createdAt: h(at), verified });
test("two snapshots, a new one every 48h, oldest dropped only after the new one is verified", () => {
  const A = s("A", 0), B = s("B", 48);
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(47)).action, "none");
  assert.equal(nextStep(true, [A], h(48)).action, "create");
  assert.equal(nextStep(true, [A, B], h(95)).action, "none");
  assert.equal(nextStep(true, [A, B], h(96)).action, "create");
  assert.equal(nextStep(true, [A, B], h(96), 100, 100).action, "blocked", "needs free room for a third temporary copy");
  assert.equal(nextStep(true, [A, B], h(96), 400, 100).action, "create");
  assert.equal(nextStep(true, [A, B, s("C", 96, false)], h(97)).action, "blocked", "never drop while the new one is unverified");
  const drop = nextStep(true, [A, B, s("C", 96)], h(97));
  assert.equal(drop.action === "drop_old" && drop.oldId, "A");
});
