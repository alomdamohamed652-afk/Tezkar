import test from "node:test";
import assert from "node:assert/strict";
import { isPrivateIp, nextLevel, ipExempt, LOCK_LEVEL_MINUTES } from "../src/modules/security/security.service.js";

test("private and proxy addresses are not treated as a real client", () => {
  assert.equal(isPrivateIp("10.252.1.4"), true);
  assert.equal(isPrivateIp("::ffff:100.64.0.9"), true);
  assert.equal(isPrivateIp("41.34.1.1"), false);
  assert.equal(ipExempt("10.0.0.1"), true);
  assert.equal(ipExempt("41.34.1.1"), false);
});

test("lock level grows on repeats inside 24 hours and resets after", () => {
  const now = Date.now();
  assert.equal(nextLevel(0, null, now), 1);
  assert.equal(nextLevel(1, new Date(now - 3600_000), now), 2);
  assert.equal(nextLevel(2, new Date(now - 3600_000), now), 3);
  assert.equal(nextLevel(3, new Date(now - 3600_000), now), 3);
  assert.equal(nextLevel(3, new Date(now - 25 * 3600_000), now), 1);
  assert.deepEqual([...LOCK_LEVEL_MINUTES], [15, 60, 1440]);
});
