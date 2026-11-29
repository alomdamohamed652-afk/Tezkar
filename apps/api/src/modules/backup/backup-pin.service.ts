import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

// Per-manager 6-digit PIN for every backup-page operation. A 6-digit PIN is weak by nature
// (1,000,000 values), so safety comes from escalating lockouts and logging, not from the PIN.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export const PIN_PATTERN = /^\d{6}$/;
const MAX_FAILS = 5;
const BASE_LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_MS = 24 * 60 * 60 * 1000;

export type PinResult = { ok: true } | { ok: false; code: "NO_PIN" | "BAD_PIN" | "LOCKED" | "WEAK_PIN"; message: string; lockedUntil?: Date };

function derive(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCallback(pin, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));
}

export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1{5}$/.test(pin)) return true;
  return ["123456", "654321", "012345", "123123", "121212", "000123"].includes(pin);
}

export function lockDurationMs(level: number): number {
  return Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** Math.max(0, level));
}

export async function setPin(db: Q, userId: string, pin: string): Promise<PinResult> {
  if (!PIN_PATTERN.test(pin)) return { ok: false, code: "WEAK_PIN", message: "الرمز لازم يكون 6 أرقام" };
  if (isWeakPin(pin)) return { ok: false, code: "WEAK_PIN", message: "الرمز سهل التخمين، اختر رمزًا آخر" };
  const salt = randomBytes(16);
  const hash = await derive(pin, salt);
  await db.query(
    `INSERT INTO backup_pins(user_id,pin_hash,salt) VALUES($1,$2,$3)
     ON CONFLICT(user_id) DO UPDATE SET pin_hash=EXCLUDED.pin_hash,salt=EXCLUDED.salt,failed_count=0,lock_level=0,locked_until=NULL,reset_requested_at=NULL,updated_at=now()`,
    [userId, hash.toString("hex"), salt.toString("hex")]);
  return { ok: true };
}

export async function verifyPin(db: Q, userId: string, pin: string): Promise<PinResult> {
  const r = await db.query("SELECT pin_hash,salt,failed_count,lock_level,locked_until FROM backup_pins WHERE user_id=$1 FOR UPDATE", [userId]);
  const row = r.rows[0];
  if (!row) return { ok: false, code: "NO_PIN", message: "لم يتم تعيين رمز النسخ الاحتياطي لهذا الحساب" };
  const lockedUntil = row.locked_until ? new Date(String(row.locked_until)) : null;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) return { ok: false, code: "LOCKED", message: "الحساب مقفول مؤقتًا بسبب محاولات خاطئة", lockedUntil };
  const derived = await derive(PIN_PATTERN.test(pin) ? pin : "000000x", Buffer.from(String(row.salt), "hex"));
  const good = PIN_PATTERN.test(pin) && timingSafeEqual(derived, Buffer.from(String(row.pin_hash), "hex"));
  if (good) {
    await db.query("UPDATE backup_pins SET failed_count=0,lock_level=0,locked_until=NULL,updated_at=now() WHERE user_id=$1", [userId]);
    return { ok: true };
  }
  const fails = Number(row.failed_count) + 1;
  if (fails >= MAX_FAILS) {
    const level = Number(row.lock_level);
    const until = new Date(Date.now() + lockDurationMs(level));
    await db.query("UPDATE backup_pins SET failed_count=0,lock_level=$2,locked_until=$3,updated_at=now() WHERE user_id=$1", [userId, level + 1, until]);
    return { ok: false, code: "LOCKED", message: "تم قفل الحساب مؤقتًا بعد محاولات خاطئة", lockedUntil: until };
  }
  await db.query("UPDATE backup_pins SET failed_count=$2,updated_at=now() WHERE user_id=$1", [userId, fails]);
  return { ok: false, code: "BAD_PIN", message: "الرمز غير صحيح (متبقي " + (MAX_FAILS - fails) + " محاولات)" };
}
