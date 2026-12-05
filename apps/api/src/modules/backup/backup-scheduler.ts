import type pg from "pg";
import { nextStep, MAX_RETRIES, type Snap } from "./backup-schedule.js";
import { createSnapshot, dropSnapshot } from "./backup-snapshot.service.js";

// Runs the 48h / 24h cycle. OFF unless backup_settings 'scheduler' has enabled=true (set by a manager with the PIN).
// Writes only to the backup DB (copy) plus the metadata tables of the main DB. Never touches business data.
export type SchedulerDeps = { main: pg.Pool; backup: () => pg.Pool; now?: () => Date; freeBytes?: () => Promise<number | undefined> };
export type TickResult = { action: string; detail?: string };

async function managers(main: pg.Pool): Promise<string[]> {
  const r = await main.query(`SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE p.code='system.backup.restore' AND u.is_active=TRUE`);
  return r.rows.map(x => String(x.id));
}
async function notify(main: pg.Pool, title: string, message: string): Promise<void> {
  for (const id of await managers(main)) await main.query("INSERT INTO user_notifications(user_id,type,title,message,entity_type) VALUES($1,'BACKUP_SCHEDULE',$2,$3,'system_backup')", [id, title, message]);
}
async function run(main: pg.Pool, op: string, status: string, summary: object, error?: string): Promise<void> {
  await main.query("INSERT INTO backup_runs(operation,mode,status,summary,error) VALUES($1,'AUTO',$2,$3::jsonb,$4)", [op, status, JSON.stringify(summary), error ?? null]);
}

export async function schedulerTick(d: SchedulerDeps): Promise<TickResult> {
  const now = (d.now ?? (() => new Date()))();
  const set = await d.main.query("SELECT value FROM backup_settings WHERE key='scheduler'");
  const cfg = (set.rows[0]?.value ?? {}) as { enabled?: boolean; failures?: number; retryAt?: string };
  const enabled = cfg.enabled === true;
  if (enabled && cfg.retryAt && new Date(cfg.retryAt) > now) return { action: "none", detail: "بانتظار إعادة المحاولة" };
  const pts = await d.main.query("SELECT id, schema_name, created_at, verified_at, row_count FROM backup_points ORDER BY created_at");
  const snaps: Snap[] = pts.rows.map(r => ({ id: String(r.id), createdAt: new Date(String(r.created_at)), verified: !!r.verified_at }));
  const last = pts.rows[pts.rows.length - 1];
  const free = await d.freeBytes?.();
  const step = nextStep(enabled, snaps, now, free, last ? Number(last.row_count) : undefined);
  const saveCfg = (v: object) => d.main.query("INSERT INTO backup_settings(key,value,updated_at) VALUES('scheduler',$1::jsonb,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()", [JSON.stringify({ ...cfg, ...v })]);
  if (step.action === "none") return { action: "none", detail: step.reason };
  if (step.action === "blocked") {
    if (step.notify && cfg.retryAt !== "notified:" + step.reason) {
      await notify(d.main, "تنبيه: النسخ الاحتياطي التلقائي متوقف", step.reason);
      await run(d.main, "AUTO_BLOCKED", "FAILED", { reason: step.reason });
      await saveCfg({ retryAt: undefined });
    }
    return { action: "blocked", detail: step.reason };
  }
  if (step.action === "drop_old") {
    const p = pts.rows.find(r => String(r.id) === step.oldId)!;
    await dropSnapshot(d.backup(), String(p.schema_name));
    await d.main.query("DELETE FROM backup_points WHERE id=$1", [step.oldId]);
    await run(d.main, "AUTO_DROP", "SUCCEEDED", { schema: p.schema_name });
    return { action: "drop_old", detail: String(p.schema_name) };
  }
  // create
  await run(d.main, "AUTO_SNAPSHOT", "STARTED", {});
  try {
    const target = d.backup();
    const r = await createSnapshot(d.main, target, now);
    const ins = await d.main.query("INSERT INTO backup_points(schema_name,table_count,row_count) VALUES($1,$2,$3) RETURNING id", [r.schemaName, r.tables.length, r.totalRows]);
    let ok = true;
    for (const t of r.tables) {
      const c = await target.query(`SELECT count(*)::int n FROM "${r.schemaName}"."${t.name.replace(/"/g, '""')}"`);
      if (Number(c.rows[0].n) !== t.rows) { ok = false; break; }
    }
    if (ok) await d.main.query("UPDATE backup_points SET verified_at=now() WHERE id=$1", [ins.rows[0].id]);
    await run(d.main, "AUTO_SNAPSHOT", ok ? "SUCCEEDED" : "FAILED", { schema: r.schemaName, rows: r.totalRows, verified: ok });
    await saveCfg({ failures: 0, retryAt: undefined });
    if (!ok) await notify(d.main, "تنبيه: نسخة غير مطابقة", "النسخة الأخيرة لم تجتز الفحص، ولن يُحذف الأقدم.");
    return { action: "create", detail: r.schemaName };
  } catch (e) {
    const failures = (cfg.failures ?? 0) + 1;
    await run(d.main, "AUTO_SNAPSHOT", "FAILED", { attempt: failures }, e instanceof Error ? e.message : String(e));
    if (failures >= MAX_RETRIES) {
      await notify(d.main, "تنبيه: فشل النسخ الاحتياطي التلقائي", "فشلت المحاولة " + failures + " مرات متتالية. راجع سجل النسخ الاحتياطي.");
      await saveCfg({ failures: 0, retryAt: new Date(now.getTime() + 6 * 3600 * 1000).toISOString() });
    } else await saveCfg({ failures, retryAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString() });
    return { action: "failed", detail: "retry" };
  }
}
