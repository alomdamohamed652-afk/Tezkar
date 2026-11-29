import test from "node:test";
import assert from "node:assert/strict";
import { isWeakPin, setPin, verifyPin } from "../src/modules/backup/backup-pin.service.js";

// In-memory fake of the one table the service touches.
function fakeDb() {
  const rows = new Map<string, Record<string, unknown>>();
  const notes: string[] = [], logs: string[] = [];
  return {
    rows, notes, logs,
    async query(sql: string, p: unknown[] = []) {
      if (sql.includes("FROM users u JOIN user_roles")) return { rows: [{ id: "m1" }, { id: "m2" }], rowCount: 2 };
      if (sql.startsWith("SELECT username")) return { rows: [{ username: "ali" }], rowCount: 1 };
      if (sql.startsWith("INSERT INTO user_notifications")) { notes.push(String(p[0])); return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("INSERT INTO backup_runs")) { logs.push(sql); return { rows: [], rowCount: 1 }; }
      const uid = String(p[0]);
      if (sql.startsWith("INSERT")) { rows.set(uid, { pin_hash: p[1], salt: p[2], failed_count: 0, lock_level: 0, locked_until: null }); return { rows: [], rowCount: 1 }; }
      if (sql.startsWith("SELECT")) { const r = rows.get(uid); return { rows: r ? [r] : [], rowCount: r ? 1 : 0 }; }
      const r = rows.get(uid)!;
      if (sql.includes("failed_count=0,lock_level=0,locked_until=NULL")) Object.assign(r, { failed_count: 0, lock_level: 0, locked_until: null });
      else if (sql.includes("lock_level=lock_level+1")) Object.assign(r, { failed_count: p[1], locked_until: p[2] });
      else Object.assign(r, { failed_count: p[1] });
      return { rows: [], rowCount: 1 };
    }
  };
}

test("weak pins are rejected", () => {
  assert.equal(isWeakPin("111111"), true);
  assert.equal(isWeakPin("123456"), true);
  assert.equal(isWeakPin("483920"), false);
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
  assert.equal((await verifyPin(db, "u1", "483920")).ok, true, "a correct PIN resets the counter");
  assert.equal((await verifyPin(db, "u1", "000001")).ok, false);
  assert.equal(db.notes.length, 0, "no notification on the first wrong PIN");
  const second = await verifyPin(db, "u1", "000002");
  assert.equal(second.ok === false && second.code, "LOCKED", "second wrong PIN locks");
  assert.deepEqual(db.notes, ["m1", "m2"], "every system manager is notified");
  assert.equal(db.logs.length, 1);
  const locked = await verifyPin(db, "u1", "483920");
  assert.equal(locked.ok === false && locked.code, "LOCKED", "correct PIN is refused while locked");
});
