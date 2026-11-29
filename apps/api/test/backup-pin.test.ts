import test from "node:test";
import assert from "node:assert/strict";
import { isWeakPin, lockDurationMs, setPin, verifyPin } from "../src/modules/backup/backup-pin.service.js";

// In-memory fake of the one table the service touches.
function fakeDb() {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    async query(sql: string, p: unknown[] = []) {
      const uid = String(p[0]);
      if (sql.startsWith("INSERT")) { rows.set(uid, { pin_hash: p[1], salt: p[2], failed_count: 0, lock_level: 0, locked_until: null }); return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("SELECT")) { const r = rows.get(uid); return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }; }
      const r = rows.get(uid)!;
      if (sql.includes("failed_count=0,lock_level=0,locked_until=NULL")) Object.assign(r, { failed_count: 0, lock_level: 0, locked_until: null });
      else if (sql.includes("lock_level=$2")) Object.assign(r, { failed_count: 0, lock_level: p[1], locked_until: p[2] });
      else Object.assign(r, { failed_count: p[1] });
      return { rows: [], rowCount: 1 };
    }
  };
}

test("weak pins are rejected and lock time doubles up to a day", () => {
  assert.equal(isWeakPin("111111"), true);
  assert.equal(isWeakPin("123456"), true);
  assert.equal(isWeakPin("483920"), false);
  assert.equal(lockDurationMs(0), 15 * 60 * 1000);
  assert.equal(lockDurationMs(1), 30 * 60 * 1000);
  assert.equal(lockDurationMs(20), 24 * 60 * 60 * 1000);
});

test("pin set, verify, lockout after 5 failures, and per-user isolation", async () => {
  const db = fakeDb();
  assert.equal((await setPin(db, "u1", "12345")).ok, false);
  assert.equal((await setPin(db, "u1", "111111")).ok, false);
  assert.equal((await setPin(db, "u1", "483920")).ok, true);
  assert.equal((await setPin(db, "u2", "902817")).ok, true);
  assert.equal((await verifyPin(db, "u1", "483920")).ok, true);
  assert.equal((await verifyPin(db, "u1", "902817")).ok, false, "another manager's PIN does not work");
  assert.equal((await verifyPin(db, "u3", "483920")).ok, false);
  for (let i = 0; i < 3; i++) await verifyPin(db, "u1", "000001");
  const fifth = await verifyPin(db, "u1", "000002");
  assert.equal(fifth.ok === false && fifth.code, "LOCKED");
  const locked = await verifyPin(db, "u1", "483920");
  assert.equal(locked.ok === false && locked.code, "LOCKED", "correct PIN is refused while locked");
});
