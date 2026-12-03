import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import { z } from "zod";
import { pool } from "../../db/pool.js";
import { AppError } from "../../http/errors.js";
import { authenticateRequest } from "../auth/auth.middleware.js";
import { requirePermission } from "../rbac/permission.guard.js";
import { assertSafeBackupTarget, maskedTarget } from "./backup-guard.js";
import { requireAdminGate } from "./admin-gate.routes.js";
import { setPin, verifyPin } from "./backup-pin.service.js";
import { requestPinReset, completePinReset } from "./backup-pin-reset.js";
import { restoreFromSnapshot, type RestoreMode } from "./backup-snapshot-restore.service.js";
import { schedulerTick } from "./backup-scheduler.js";
import { createSnapshot, dropSnapshot, tableChecksums } from "./backup-snapshot.service.js";

// Every operation on the backup page needs: system.backup.restore permission + the manager's own PIN
// + the exact typed confirmation word of that operation. All writes go to the backup DB only.
export const CONFIRM = { snapshot: "نسخ", drop: "حذف", compare: "مقارنة", restore: "استرجاع", enable: "تفعيل", disable: "إيقاف", fullMatch: "مطابقة كاملة وحذف" } as const;

let backupPool: pg.Pool | null = null;
let backupPoolUrl: string | undefined;
export async function closeBackupPool(): Promise<void> { const p = backupPool; backupPool = null; backupPoolUrl = undefined; if (p) await p.end().catch(() => undefined); }
function getBackupPool(): pg.Pool {
  const url = process.env.BACKUP_DATABASE_URL;
  try { assertSafeBackupTarget(process.env.DATABASE_URL, url); } catch (e) { throw new AppError("BACKUP_TARGET_UNSAFE", e instanceof Error ? e.message : "قاعدة الباكاب غير صالحة", 409); }
  if (backupPool && backupPoolUrl !== url) { void closeBackupPool(); }
  if (!backupPool) {
    backupPool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 });
    backupPool.on("error", () => undefined);
    backupPoolUrl = url;
  }
  return backupPool;
}

async function log(op: string, status: "STARTED" | "SUCCEEDED" | "FAILED" | "DENIED", userId: string, summary: object, ip: string, error?: string, mode?: string): Promise<void> {
  await pool.query("INSERT INTO backup_runs(operation,mode,status,actor_user_id,summary,error,ip_address) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)", [op, mode ?? null, status, userId, JSON.stringify(summary), error ?? null, ip]);
}

// Verifies the PIN in its own committed transaction so wrong attempts are always counted.
async function requirePin(userId: string, pin: string, op: string, ip: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await verifyPin(c, userId, pin);
    await c.query("COMMIT");
    if (!r.ok) {
      await log(op, "DENIED", userId, { reason: r.code }, ip);
      throw new AppError("BACKUP_PIN_" + r.code, r.message, r.code === "LOCKED" ? 423 : 403);
    }
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { c.release(); }
}

function needConfirm(given: string | undefined, expected: string): void {
  if (given?.trim() !== expected) throw new AppError("CONFIRMATION_REQUIRED", `اكتب كلمة «${expected}» للتأكيد`, 422);
}

const pinBody = z.object({ pin: z.string(), confirm: z.string().optional() });

export async function backupSystemRoutes(app: FastifyInstance): Promise<void> {
  const pre = [authenticateRequest, requirePermission("system.backup.restore")];
  const gated = [...pre, requireAdminGate];
  const uid = (r: FastifyRequest) => r.user!.userId;

  app.get("/api/backup-system/status", { preHandler: gated }, async request => {
    let target: string | null = null; let configured = true; let problem: string | null = null;
    try { target = maskedTarget(assertSafeBackupTarget(process.env.DATABASE_URL, process.env.BACKUP_DATABASE_URL)); } catch (e) { configured = false; problem = e instanceof Error ? e.message : String(e); }
    const pin = await pool.query("SELECT locked_until, reset_requested_at FROM backup_pins WHERE user_id=$1", [uid(request)]);
    const points = await pool.query("SELECT id, schema_name, row_count, table_count, created_at FROM backup_points ORDER BY created_at DESC");
    const sch = await pool.query("SELECT value FROM backup_settings WHERE key='scheduler'");
    return { scheduler: { enabled: sch.rows[0]?.value?.enabled === true }, configured, problem, target, hasPin: !!pin.rowCount, locked: !!pin.rows[0]?.locked_until && new Date(String(pin.rows[0].locked_until)) > new Date(), points: points.rows };
  });

  app.post("/api/backup-system/pin", { preHandler: pre }, async request => {
    const b = z.object({ pin: z.string(), currentPin: z.string().optional() }).parse(request.body);
    const has = await pool.query("SELECT 1 FROM backup_pins WHERE user_id=$1", [uid(request)]);
    if (has.rowCount) {
      if (!b.currentPin) throw new AppError("BACKUP_PIN_REQUIRED", "اكتب الرمز الحالي لتغييره", 422);
      await requirePin(uid(request), b.currentPin, "PIN_CHANGE", request.ip);
    }
    const r = await setPin(pool, uid(request), b.pin);
    if (!r.ok) throw new AppError("BACKUP_PIN_" + r.code, r.message, 422);
    await log(has.rowCount ? "PIN_CHANGED" : "PIN_SET", "SUCCEEDED", uid(request), {}, request.ip);
    return { ok: true };
  });

  app.post("/api/backup-system/pin-reset/request", { preHandler: pre }, async request => {
    const b = z.object({ token: z.string() }).parse(request.body);
    const r = await requestPinReset(pool, uid(request), b.token, process.env.BACKUP_PIN_RESET_TOKEN);
    if (!r.ok) throw new AppError("BACKUP_RESET_" + r.code, r.message, 403);
    return { ok: true, availableAt: r.availableAt };
  });
  app.post("/api/backup-system/pin-reset/complete", { preHandler: pre }, async request => {
    const b = z.object({ token: z.string(), newPin: z.string() }).parse(request.body);
    const r = await completePinReset(pool, uid(request), b.token, process.env.BACKUP_PIN_RESET_TOKEN, b.newPin);
    if (!r.ok) throw new AppError("BACKUP_RESET_" + r.code, r.message, 403);
    return { ok: true };
  });

  app.post("/api/backup-system/snapshots", { preHandler: gated }, async request => {
    const b = pinBody.parse(request.body);
    await requirePin(uid(request), b.pin, "SNAPSHOT_CREATE", request.ip);
    needConfirm(b.confirm, CONFIRM.snapshot);
    const target = getBackupPool();
    await log("SNAPSHOT_CREATE", "STARTED", uid(request), {}, request.ip);
    try {
      const r = await createSnapshot(pool, target);
      await pool.query("INSERT INTO backup_points(schema_name,table_count,row_count,created_by,verified_at) VALUES($1,$2,$3,$4,now())", [r.schemaName, r.tables.length, r.totalRows, uid(request)]);
      await log("SNAPSHOT_CREATE", "SUCCEEDED", uid(request), { schema: r.schemaName, tables: r.tables.length, rows: r.totalRows }, request.ip);
      return { ok: true, schemaName: r.schemaName, tables: r.tables.length, rows: r.totalRows };
    } catch (e) {
      await log("SNAPSHOT_CREATE", "FAILED", uid(request), {}, request.ip, e instanceof Error ? e.message : String(e));
      throw new AppError("SNAPSHOT_FAILED", "تعذر إنشاء النسخة، لم يتم المساس بقاعدة الإنتاج", 500);
    }
  });

  app.post("/api/backup-system/snapshots/:id/compare", { preHandler: gated }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const b = pinBody.parse(request.body);
    await requirePin(uid(request), b.pin, "SNAPSHOT_COMPARE", request.ip);
    needConfirm(b.confirm, CONFIRM.compare);
    const p = await pool.query("SELECT schema_name FROM backup_points WHERE id=$1", [id]);
    if (!p.rowCount) throw new AppError("NOT_FOUND", "النسخة غير موجودة", 404);
    const schema = String(p.rows[0].schema_name);
    const [main, snap] = await Promise.all([tableChecksums(pool, "public"), tableChecksums(getBackupPool(), schema)]);
    const names = [...new Set([...Object.keys(main), ...Object.keys(snap)])].sort();
    const rows = names.map(t => ({ table: t, mainRows: main[t]?.rows ?? null, snapshotRows: snap[t]?.rows ?? null, identical: !!main[t] && !!snap[t] && main[t]!.checksum === snap[t]!.checksum }));
    await log("SNAPSHOT_COMPARE", "SUCCEEDED", uid(request), { schema, different: rows.filter(r => !r.identical).length }, request.ip);
    return { schemaName: schema, tables: rows, identicalCount: rows.filter(r => r.identical).length, differentCount: rows.filter(r => !r.identical).length };
  });

  app.delete("/api/backup-system/snapshots/:id", { preHandler: gated }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const b = pinBody.parse(request.body);
    await requirePin(uid(request), b.pin, "SNAPSHOT_DROP", request.ip);
    needConfirm(b.confirm, CONFIRM.drop);
    const p = await pool.query("SELECT schema_name FROM backup_points WHERE id=$1", [id]);
    if (!p.rowCount) throw new AppError("NOT_FOUND", "النسخة غير موجودة", 404);
    const total = Number((await pool.query("SELECT count(*)::int n FROM backup_points")).rows[0].n);
    if (total < 2) throw new AppError("LAST_SNAPSHOT", "لا يمكن حذف آخر نسخة موجودة", 409);
    await dropSnapshot(getBackupPool(), String(p.rows[0].schema_name));
    await pool.query("DELETE FROM backup_points WHERE id=$1", [id]);
    await log("SNAPSHOT_DROP", "SUCCEEDED", uid(request), { schema: p.rows[0].schema_name }, request.ip);
    return { ok: true };
  });

  // Restore. Preview is always allowed with PIN + confirmation. Applying needs a preview-sized confirmation word.
  // FULL (delete everything that is not in the snapshot) is disabled unless BACKUP_ALLOW_FULL_MATCH=true is set
  // on the server AND the manager types the exact snapshot name plus the full-match phrase.
  const restoreBody = z.object({ pin: z.string(), confirm: z.string().optional(), mode: z.enum(["ADD", "UPDATE", "FULL"]), apply: z.boolean().default(false), snapshotName: z.string().optional() });
  app.post("/api/backup-system/snapshots/:id/restore", { preHandler: gated }, async request => {
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const b = restoreBody.parse(request.body);
    const mode = b.mode as RestoreMode;
    const op = b.apply ? "RESTORE_APPLY" : "RESTORE_PREVIEW";
    await requirePin(uid(request), b.pin, op, request.ip);
    needConfirm(b.confirm, mode === "FULL" && b.apply ? CONFIRM.fullMatch : CONFIRM.restore);
    const p = await pool.query("SELECT schema_name FROM backup_points WHERE id=$1", [id]);
    if (!p.rowCount) throw new AppError("NOT_FOUND", "النسخة غير موجودة", 404);
    const schema = String(p.rows[0].schema_name);
    if (mode === "FULL" && b.apply) {
      if (process.env.BACKUP_ALLOW_FULL_MATCH !== "true") throw new AppError("FULL_MATCH_DISABLED", "المطابقة الكاملة مع الحذف معطّلة على هذا الخادم", 403);
      if (b.snapshotName !== schema) throw new AppError("CONFIRMATION_REQUIRED", "اكتب اسم النسخة بالكامل لتأكيد المطابقة الكاملة", 422);
    }
    const target = getBackupPool();
    await log(op, "STARTED", uid(request), { schema }, request.ip, undefined, mode);
    try {
      const report = await restoreFromSnapshot(pool, target, schema, mode, !b.apply, async (client, rep) => {
        await client.query("INSERT INTO backup_runs(operation,mode,status,actor_user_id,summary,ip_address) VALUES('RESTORE_APPLY',$1,'SUCCEEDED',$2,$3::jsonb,$4)", [mode, uid(request), JSON.stringify({ schema, totals: rep.totals }), request.ip]);
      });
      if (!b.apply) await log(op, "SUCCEEDED", uid(request), { schema, tables: report.tables.length }, request.ip, undefined, mode);
      return report;
    } catch (e) {
      await log(op, "FAILED", uid(request), { schema }, request.ip, e instanceof Error ? e.message : String(e), mode);
      throw new AppError("RESTORE_FAILED", "فشل الاسترجاع وتم التراجع عن كل التغييرات", 500);
    }
  });

  app.post("/api/backup-system/scheduler", { preHandler: gated }, async request => {
    const b = z.object({ pin: z.string(), confirm: z.string().optional(), enabled: z.boolean() }).parse(request.body);
    await requirePin(uid(request), b.pin, "SCHEDULER_SET", request.ip);
    needConfirm(b.confirm, b.enabled ? CONFIRM.enable : CONFIRM.disable);
    if (b.enabled) getBackupPool(); // refuses an unsafe or missing backup target before turning anything on
    await pool.query("INSERT INTO backup_settings(key,value,updated_by,updated_at) VALUES('scheduler',$1::jsonb,$2,now()) ON CONFLICT(key) DO UPDATE SET value=jsonb_set(COALESCE(backup_settings.value,'{}'::jsonb),'{enabled}',to_jsonb($3::boolean)), updated_by=$2, updated_at=now()", [JSON.stringify({ enabled: b.enabled }), uid(request), b.enabled]);
    await log("SCHEDULER_SET", "SUCCEEDED", uid(request), { enabled: b.enabled }, request.ip);
    return { ok: true, enabled: b.enabled };
  });

  app.get("/api/backup-system/logs", { preHandler: gated }, async request => {
    const q = z.object({ userId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(request.query);
    const r = await pool.query(
      `SELECT r.id, r.operation, r.mode, r.status, r.summary, r.error, r.created_at, u.username
         FROM backup_runs r LEFT JOIN users u ON u.id=r.actor_user_id
        WHERE ($1::uuid IS NULL OR r.actor_user_id=$1) ORDER BY r.created_at DESC LIMIT $2`, [q.userId ?? null, q.limit]);
    return { logs: r.rows };
  });
}

const TICK_MS = 10 * 60 * 1000;
export function startBackupScheduler(): void {
  if (!process.env.BACKUP_DATABASE_URL) return;
  const timer = setInterval(() => {
    void (async () => {
      try { await schedulerTick({ main: pool, backup: getBackupPool }); } catch (e) { console.error("backup scheduler tick failed", e instanceof Error ? e.message : e); }
    })();
  }, TICK_MS);
  timer.unref();
}
