import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
const s = (id: string, at: number, verified = true) => ({ id, createdAt: h(at), verified });
test("A@0, B@36, C@72 then A dropped, D@108 then B dropped", () => {
  const A = s("A", 0), B = s("B", 36), C = s("C", 72), D = s("D", 108);
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(35)).action, "none");
  assert.equal(nextStep(true, [A], h(36)).action, "create");
  assert.equal(nextStep(true, [A, B], h(71)).action, "none");
  assert.equal(nextStep(true, [A, B], h(72)).action, "create", "third is built before the oldest is dropped");
  const drop = nextStep(true, [A, B, C], h(72));
  assert.equal(drop.action === "drop_old" && drop.oldId, "A");
  assert.equal(nextStep(true, [B, C], h(107)).action, "none");
  assert.equal(nextStep(true, [B, C], h(108)).action, "create");
  const drop2 = nextStep(true, [B, C, D], h(108));
  assert.equal(drop2.action === "drop_old" && drop2.oldId, "B");
});
test("unverified newest: nothing dropped, notification; no room: blocked", () => {
  const r = nextStep(true, [s("A", 0), s("B", 36), s("C", 72, false)], h(72));
  assert.equal(r.action, "blocked");
  assert.equal(r.action === "blocked" && r.notify, true);
  assert.equal(nextStep(true, [s("A", 0), s("B", 36)], h(72), 100, 100).action, "blocked");
  assert.equal(nextStep(true, [s("A", 0), s("B", 36)], h(72), 300, 100).action, "create");
});
