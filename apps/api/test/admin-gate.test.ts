import test from "node:test";
import assert from "node:assert/strict";
import { GATE_IDLE_MS, GATE_LOCK_MS, GATE_MAX_FAILS, clearGateFailures, gateIsOpen, gateLockedUntil, recordGateFailure, resetGateStateForTests, signGate } from "../src/modules/backup/admin-gate.service.js";

process.env.SESSION_SECRET = process.env.SESSION_SECRET ?? "x".repeat(40);

test("gate cookie opens for the same user until the idle window ends", () => {
  const t0 = 1_000_000;
  const { value } = signGate("u1", t0);
  assert.equal(gateIsOpen(value, "u1", t0 + 1000), true);
  assert.equal(gateIsOpen(value, "u1", t0 + GATE_IDLE_MS + 1), false);
  assert.equal(gateIsOpen(value, "u2", t0 + 1000), false);
  assert.equal(gateIsOpen(undefined, "u1", t0), false);
  assert.equal(gateIsOpen(value.replace(/.$/, c => (c === "0" ? "1" : "0")), "u1", t0 + 1000), false);
  assert.equal(gateIsOpen("garbage", "u1", t0), false);
});

test("five wrong PINs lock the gate for 15 minutes, then it frees", () => {
  resetGateStateForTests();
  const t0 = 5_000_000;
  for (let i = 1; i < GATE_MAX_FAILS; i++) {
    const r = recordGateFailure("u1", t0 + i);
    assert.equal(r.locked, false);
    assert.equal(r.remaining, GATE_MAX_FAILS - i);
  }
  const last = recordGateFailure("u1", t0 + 10);
  assert.equal(last.locked, true);
  assert.equal(gateLockedUntil("u1", t0 + 20), t0 + 10 + GATE_LOCK_MS);
  assert.equal(gateLockedUntil("u1", t0 + 10 + GATE_LOCK_MS + 1), null);
  clearGateFailures("u1");
  assert.equal(gateLockedUntil("u1", t0 + 20), null);
  assert.equal(gateLockedUntil("u2", t0 + 20), null);
});
