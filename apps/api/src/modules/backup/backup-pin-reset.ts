import { timingSafeEqual } from "node:crypto";
import { setPin, type PinResult } from "./backup-pin.service.js";

// Hard reset of a locked backup PIN. No email step. Two things are required:
//  1) the secret code from the BACKUP_PIN_RESET_TOKEN environment variable (set temporarily on Railway), and
//  2) an exact 24 hour wait after the request. Every system manager is notified at request time.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };
export const RESET_WAIT_MS = 24 * 60 * 60 * 1000;

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && x.length >= 16 && timingSafeEqual(x, y);
}

export type ResetResult = { ok: true; availableAt?: Date } | { ok: false; code: "NOT_CONFIGURED" | "BAD_TOKEN" | "NO_REQUEST" | "TOO_EARLY" | "NO_PIN" | "WEAK_PIN"; message: string; availableAt?: Date };

export async function requestPinReset(db: Q, userId: string, token: string, envToken: string | undefined, now = new Date()): Promise<ResetResult> {
  if (!envToken || envToken.length < 16) return { ok: false, code: "NOT_CONFIGURED", message: "كود الريسيت غير مفعّل على الخادم" };
  if (!sameToken(token, envToken)) return { ok: false, code: "BAD_TOKEN", message: "الكود غير صحيح" };
  const r = await db.query("UPDATE backup_pins SET reset_requested_at=$2,updated_at=now() WHERE user_id=$1 RETURNING user_id", [userId, now]);
  if (!r.rowCount) return { ok: false, code: "NO_PIN", message: "لا يوجد رمز لهذا الحساب" };
  const who = await db.query("SELECT username FROM users WHERE id=$1", [userId]);
  const mgrs = await db.query(
    `SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id
       JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id
      WHERE p.code='system.backup.restore' AND u.is_active=TRUE`);
  for (const m of mgrs.rows) {
    await db.query("INSERT INTO user_notifications(user_id,type,title,message,entity_type) VALUES($1,'BACKUP_PIN_RESET_REQUESTED',$2,$3,'system_backup')",
      [m.id, "تنبيه مهم: طلب فك قفل نظام بيانات الشركة", "تم طلب إعادة تعيين رمز النسخ الاحتياطي لحساب «" + String(who.rows[0]?.username ?? "") + "». سيصبح ممكنًا بعد 24 ساعة. لو لم تطلبه، غيّر كود الريسيت في Railway فورًا."]);
  }
  await db.query("INSERT INTO backup_runs(operation,status,actor_user_id,summary) VALUES('PIN_RESET_REQUESTED','STARTED',$1,$2::jsonb)", [userId, JSON.stringify({ notified: mgrs.rows.length })]);
  return { ok: true, availableAt: new Date(now.getTime() + RESET_WAIT_MS) };
}

export async function completePinReset(db: Q, userId: string, token: string, envToken: string | undefined, newPin: string, now = new Date()): Promise<ResetResult> {
  if (!envToken || envToken.length < 16) return { ok: false, code: "NOT_CONFIGURED", message: "كود الريسيت غير مفعّل على الخادم" };
  if (!sameToken(token, envToken)) return { ok: false, code: "BAD_TOKEN", message: "الكود غير صحيح" };
  const r = await db.query("SELECT reset_requested_at FROM backup_pins WHERE user_id=$1", [userId]);
  const at = r.rows[0]?.reset_requested_at ? new Date(String(r.rows[0].reset_requested_at)) : null;
  if (!at) return { ok: false, code: "NO_REQUEST", message: "لم يتم طلب إعادة تعيين" };
  const availableAt = new Date(at.getTime() + RESET_WAIT_MS);
  if (now.getTime() < availableAt.getTime()) return { ok: false, code: "TOO_EARLY", message: "لم تمر 24 ساعة بعد", availableAt };
  const set: PinResult = await setPin(db, userId, newPin);
  if (!set.ok) return { ok: false, code: "WEAK_PIN", message: set.message };
  await db.query("INSERT INTO backup_runs(operation,status,actor_user_id,summary) VALUES('PIN_RESET_COMPLETED','SUCCEEDED',$1,'{}'::jsonb)", [userId]);
  return { ok: true };
}
