import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
const s = (id: string, at: number, verified = true) => ({ id, createdAt: h(at), verified });
test("A@0, B@48, drop A@71, C@72, drop B@119, D@120", () => {
  const A = s("A", 0), B = s("B", 48), C = s("C", 72);
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(47)).action, "none");
  assert.equal(nextStep(true, [A], h(48), undefined, undefined, 1).action, "create");
  assert.equal(nextStep(true, [A, B], h(70)).action, "none");
  const drop = nextStep(true, [A, B], h(71));
  assert.equal(drop.action, "drop_oldest");
  assert.equal(drop.action === "drop_oldest" && drop.oldestId, "A");
  assert.equal(nextStep(true, [A, s("B", 48, false)], h(71)).action, "blocked", "never drop when newest is unverified");
  assert.equal(nextStep(true, [A, B], h(72)).action, "blocked", "no create while two snapshots exist");
  assert.equal(nextStep(true, [B], h(72), undefined, undefined, 2).action, "create");
  assert.equal(nextStep(true, [B, C], h(118), undefined, undefined, 3).action, "none");
  const drop2 = nextStep(true, [B, C], h(119), undefined, undefined, 3);
  assert.equal(drop2.action === "drop_oldest" && drop2.oldestId, "B");
  assert.equal(nextStep(true, [C], h(120), undefined, undefined, 3).action, "create");
  assert.equal(nextStep(true, [A], h(48), 100, 100, 1).action, "blocked", "not enough free space");
});
