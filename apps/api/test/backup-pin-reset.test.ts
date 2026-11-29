import test from "node:test";
import assert from "node:assert/strict";
import { completePinReset, requestPinReset, RESET_WAIT_MS } from "../src/modules/backup/backup-pin-reset.js";
import { verifyPin } from "../src/modules/backup/backup-pin.service.js";

function fakeDb() {
  let pin: Record<string, unknown> | null = { pin_hash: "00", salt: "00", failed_count: 2, lock_level: 1, locked_until: new Date("9999-12-31"), reset_requested_at: null };
  const notes: string[] = [];
  return {
    notes, get pin() { return pin; },
    async query(sql: string, p: unknown[] = []) {
      if (sql.startsWith("UPDATE backup_pins SET reset_requested_at")) { if (!pin) return { rows: [], rowCount: 0 }; pin.reset_requested_at = p[1]; return { rows: [{}], rowCount: 1 }; }
      if (sql.startsWith("SELECT username")) return { rows: [{ username: "ali" }], rowCount: 1 };
      if (sql.includes("FROM users u JOIN user_roles")) return { rows: [{ id: "m1" }, { id: "m2" }], rowCount: 2 };
      if (sql.startsWith("INSERT INTO user_notifications")) { notes.push(String(p[0])); return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("INSERT INTO backup_runs")) return { rows: [], rowCount: 1 };
      if (sql.startsWith("SELECT reset_requested_at")) return { rows: pin ? [{ reset_requested_at: pin.reset_requested_at }] : [], rowCount: 1 };
      if (sql.startsWith("INSERT INTO backup_pins")) { pin = { pin_hash: p[1], salt: p[2], failed_count: 0, lock_level: 0, locked_until: null, reset_requested_at: null }; return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("SELECT pin_hash")) return { rows: pin ? [pin] : [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }
  };
}
const TOKEN = "a-long-secret-token-1234";

test("hard reset: secret code, 24h wait, managers notified, no email step", async () => {
  const db = fakeDb(), t0 = new Date("2026-11-30T00:00:00Z");
  assert.equal((await requestPinReset(db, "u1", "wrong-wrong-wrong-1", TOKEN, t0)).ok, false);
  assert.equal((await requestPinReset(db, "u1", TOKEN, undefined, t0)).ok, false, "disabled without the env code");
  assert.equal((await requestPinReset(db, "u1", "short", "short", t0)).ok, false, "too short env code is refused");
  const req = await requestPinReset(db, "u1", TOKEN, TOKEN, t0);
  assert.equal(req.ok, true);
  assert.deepEqual(db.notes, ["m1", "m2"]);
  const early = await completePinReset(db, "u1", TOKEN, TOKEN, "483920", new Date(t0.getTime() + RESET_WAIT_MS - 1000));
  assert.equal(early.ok === false && early.code, "TOO_EARLY");
  assert.equal((await completePinReset(db, "u1", "bad-bad-bad-bad-bad", TOKEN, "483920", new Date(t0.getTime() + RESET_WAIT_MS))).ok, false);
  assert.equal((await completePinReset(db, "u1", TOKEN, TOKEN, "111111", new Date(t0.getTime() + RESET_WAIT_MS))).ok, false, "weak new PIN refused");
  assert.equal((await completePinReset(db, "u1", TOKEN, TOKEN, "483920", new Date(t0.getTime() + RESET_WAIT_MS))).ok, true);
  assert.equal((await verifyPin(db, "u1", "483920")).ok, true, "new PIN works and the lock is cleared");
});
