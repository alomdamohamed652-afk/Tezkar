import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

// Per-manager 6-digit PIN for every backup-page operation. A 6-digit PIN is weak by nature
// (1,000,000 values), so safety comes from the 2-attempt lock, notifications and logging, not from the PIN.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export const PIN_PATTERN = /^\d{6}$/;
const MAX_FAILS = 2;
// Two wrong PINs lock the account until the hard reset procedure (no ordinary reset).
export const PERMANENT_LOCK = new Date('9999-12-31T00:00:00Z');

export type PinResult = { ok: true } | { ok: false; code: "NO_PIN" | "BAD_PIN" | "LOCKED" | "WEAK_PIN"; message: string; lockedUntil?: Date };

function derive(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCallback(pin, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));
}

export function isWeakPin(pin: string): boolean {
  if (/^(\d)\1{5}$/.test(pin)) return true;
  return ["123456", "654321", "012345", "123123", "121212", "000123"].includes(pin);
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
    await db.query("UPDATE backup_pins SET failed_count=$2,lock_level=lock_level+1,locked_until=$3,updated_at=now() WHERE user_id=$1", [userId, fails, PERMANENT_LOCK]);
    await notifyManagersOfLock(db, userId);
    return { ok: false, code: "LOCKED", message: "تم قفل الحساب بعد محاولتين خاطئتين. لا توجد إعادة تعيين عادية.", lockedUntil: PERMANENT_LOCK };
  }
  await db.query("UPDATE backup_pins SET failed_count=$2,updated_at=now() WHERE user_id=$1", [userId, fails]);
  return { ok: false, code: "BAD_PIN", message: "الرمز غير صحيح (متبقي محاولة واحدة قبل القفل)" };
}

// Important notification to every system manager (holders of system.backup.restore) plus a log row.
export async function notifyManagersOfLock(db: Q, lockedUserId: string): Promise<void> {
  const who = await db.query("SELECT username FROM users WHERE id=$1", [lockedUserId]);
  const name = String(who.rows[0]?.username ?? "غير معروف");
  const mgrs = await db.query(
    `SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id
       JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id
      WHERE p.code='system.backup.restore' AND u.is_active=TRUE`);
  for (const m of mgrs.rows) {
    await db.query(
      "INSERT INTO user_notifications(user_id,type,title,message,entity_type) VALUES($1,'BACKUP_ACCESS_ATTEMPT',$2,$3,'system_backup')",
      [m.id, "تنبيه مهم: محاولة دخول على نظام بيانات الشركة", "تم قفل حساب «" + name + "» في نظام النسخ الاحتياطي بعد محاولتين خاطئتين. راجع سجل النسخ الاحتياطي فورًا."]);
  }
  await db.query(
    "INSERT INTO backup_runs(operation,status,actor_user_id,summary) VALUES('PIN_LOCKED','DENIED',$1,$2::jsonb)",
    [lockedUserId, JSON.stringify({ reason: "two_wrong_pins", notified: mgrs.rows.length })]);
}

// Read-only PIN check for the page gate: never changes the failed counter or the permanent lock.
export async function checkPinOnly(db: Q, userId: string, pin: string): Promise<PinResult> {
  const r = await db.query("SELECT pin_hash,salt,locked_until FROM backup_pins WHERE user_id=$1", [userId]);
  const row = r.rows[0];
  if (!row) return { ok: false, code: "NO_PIN", message: "لم يتم تعيين رمز النسخ الاحتياطي لهذا الحساب" };
  const lockedUntil = row.locked_until ? new Date(String(row.locked_until)) : null;
  if (lockedUntil && lockedUntil.getTime() > Date.now()) return { ok: false, code: "LOCKED", message: "الحساب مقفول في نظام النسخ الاحتياطي", lockedUntil };
  const derived = await derive(PIN_PATTERN.test(pin) ? pin : "000000x", Buffer.from(String(row.salt), "hex"));
  const good = PIN_PATTERN.test(pin) && timingSafeEqual(derived, Buffer.from(String(row.pin_hash), "hex"));
  return good ? { ok: true } : { ok: false, code: "BAD_PIN", message: "الرمز غير صحيح" };
}
