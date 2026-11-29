import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
const s = (id: string, at: number, verified = true) => ({ id, createdAt: h(at), verified });
test("single snapshot, replaced every 48h only after the new one is verified", () => {
  const A = s("A", 0);
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(47)).action, "none");
  assert.equal(nextStep(true, [A], h(48)).action, "create");
  assert.equal(nextStep(true, [A], h(48), 100, 100).action, "blocked", "not enough free space for the temporary second copy");
  assert.equal(nextStep(true, [A], h(48), 500, 100).action, "create");
  assert.equal(nextStep(true, [A, s("B", 48, false)], h(49)).action, "blocked", "never drop the old one while the new is unverified");
  const drop = nextStep(true, [A, s("B", 48)], h(49));
  assert.equal(drop.action === "drop_old" && drop.oldId, "A");
});
