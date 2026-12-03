import test from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "../src/modules/backup/backup-schedule.js";

const h = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 3600 * 1000);
const s = (id: string, at: number, verified = true) => ({ id, createdAt: h(at), verified });
test("A@0, B@48, drop A@72, C@96, drop B@120", () => {
  const A = s("A", 0), B = s("B", 48), C = s("C", 96);
  assert.equal(nextStep(false, [], h(0)).action, "none", "off by default");
  assert.equal(nextStep(true, [], h(0)).action, "create");
  assert.equal(nextStep(true, [A], h(47)).action, "none");
  assert.equal(nextStep(true, [A], h(48)).action, "create");
  assert.equal(nextStep(true, [A, B], h(71)).action, "none");
  const drop = nextStep(true, [A, B], h(72));
  assert.equal(drop.action === "drop_old" && drop.oldId, "A");
  assert.equal(nextStep(true, [B], h(95)).action, "none");
  assert.equal(nextStep(true, [B], h(96)).action, "create");
  assert.equal(nextStep(true, [B, C], h(119)).action, "none");
  const drop2 = nextStep(true, [B, C], h(120));
  assert.equal(drop2.action === "drop_old" && drop2.oldId, "B");
});
test("unverified newest: nothing dropped, notification; no room: blocked", () => {
  const r = nextStep(true, [s("A", 0), s("B", 48, false)], h(72));
  assert.equal(r.action, "blocked");
  assert.equal(r.action === "blocked" && r.notify, true);
  assert.equal(nextStep(true, [s("A", 0)], h(48), 100, 100).action, "blocked");
  assert.equal(nextStep(true, [s("A", 0)], h(48), 300, 100).action, "create");
});
