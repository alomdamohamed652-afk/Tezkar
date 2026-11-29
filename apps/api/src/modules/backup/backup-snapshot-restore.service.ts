import type pg from "pg";

// Restore from a snapshot schema (in the backup DB) into the main DB. Three modes, chosen per restore:
//  ADD     (a) insert rows that exist only in the snapshot. Nothing else changes.
//  UPDATE  (b) ADD + overwrite rows whose values differ from the snapshot. Rows that are new in main are kept.
//  FULL    (c) UPDATE + DELETE rows that are not in the snapshot. Destructive. Gated separately by the route.
// Everything runs in ONE transaction on main. dryRun=true computes the same counts and rolls back.
export type RestoreMode = "ADD" | "UPDATE" | "FULL";
export type TableRestoreReport = { table: string; snapshotRows: number; toInsert: number; toUpdate: number; toDelete: number; skipped?: string };
export type RestoreReport = { mode: RestoreMode; dryRun: boolean; tables: TableRestoreReport[]; totals: { inserted: number; updated: number; deleted: number } };

// backup_* tables are never restored: rolling back PIN lock state, settings or the backup log would defeat their purpose.
const EXCLUDED = new Set(["schema_migrations", "user_sessions", "password_reset_requests", "auth_login_attempts", "backup_pins", "backup_runs", "backup_points", "backup_settings"]);
const BATCH = 500;
const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';

type Deferred = Map<string, Set<string>>;
// Orders tables parents-first. Where foreign keys form a cycle, an edge whose columns are all nullable is
// "deferred": those columns are left NULL on insert and filled in a second pass, so no constraint is ever disabled.
async function orderedTables(main: pg.PoolClient, names: string[]): Promise<{ order: string[]; deferred: Deferred }> {
  const set = new Set(names);
  const edges = (await main.query<{ child: string; parent: string; cols: string[]; nullable: boolean }>(
    `SELECT c.relname AS child, p.relname AS parent,
            (SELECT array_agg(a.attname::text) FROM pg_attribute a WHERE a.attrelid=k.conrelid AND a.attnum=ANY(k.conkey)) AS cols,
            (SELECT bool_and(NOT a.attnotnull) FROM pg_attribute a WHERE a.attrelid=k.conrelid AND a.attnum=ANY(k.conkey)) AS nullable
       FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_class p ON p.oid=k.confrelid
       JOIN pg_namespace n ON n.oid=c.relnamespace WHERE k.contype='f' AND n.nspname='public'`)).rows.filter(e => e.child !== e.parent && set.has(e.child) && set.has(e.parent));
  const live = [...edges];
  const deferred: Deferred = new Map();
  const out: string[] = []; const left = new Set(names);
  while (left.size) {
    const ready = [...left].filter(n => live.every(e => e.child !== n || !left.has(e.parent))).sort();
    if (ready.length) { for (const r of ready) { out.push(r); left.delete(r); } continue; }
    const cut = live.find(e => left.has(e.child) && left.has(e.parent) && e.nullable);
    if (!cut) throw new Error("توجد دورة علاقات إلزامية بين الجداول، تم إيقاف الاسترجاع لحماية البيانات");
    live.splice(live.indexOf(cut), 1);
    const d = deferred.get(cut.child) ?? new Set<string>();
    for (const col of cut.cols) d.add(col);
    deferred.set(cut.child, d);
  }
  return { order: out, deferred };
}

export async function restoreFromSnapshot(main: pg.Pool, backup: pg.Pool, schema: string, mode: RestoreMode, dryRun: boolean, afterApply?: (c: pg.PoolClient, r: RestoreReport) => Promise<void>): Promise<RestoreReport> {
  if (!/^snapshot_\d{8}_\d{6}$/.test(schema)) throw new Error("اسم النسخة غير صالح");
  const snapTables = (await backup.query<{ t: string }>("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=$1 AND table_type='BASE TABLE'", [schema])).rows.map(r => r.t).filter(t => !EXCLUDED.has(t));
  const bc = await backup.connect();
  const c = await main.connect();
  const tables: TableRestoreReport[] = [];
  try {
    await bc.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await c.query("BEGIN");
    const mainTables = new Set((await c.query<{ t: string }>("SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')")).rows.map(r => r.t));
    const usable = snapTables.filter(t => mainTables.has(t));
    const { order, deferred } = await orderedTables(c, usable);
    const reports = new Map<string, TableRestoreReport>();
    for (const t of snapTables) if (!mainTables.has(t)) tables.push({ table: t, snapshotRows: 0, toInsert: 0, toUpdate: 0, toDelete: 0, skipped: "الجدول غير موجود في قاعدة الإنتاج الحالية" });
    const pkOf = async (t: string) => (await c.query<{ a: string }>(
      `SELECT a.attname AS a FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey) WHERE i.indrelid=('public.'||quote_ident($1))::regclass AND i.indisprimary`, [t])).rows.map(r => r.a);
    const colsOf = async (t: string) => (await c.query<{ a: string }>(
      `SELECT attname AS a FROM pg_attribute WHERE attrelid=('public.'||quote_ident($1))::regclass AND attnum>0 AND NOT attisdropped AND attgenerated=''`, [t])).rows.map(r => r.a);

    const work: { t: string; pk: string[]; cols: string[]; tmp: string }[] = [];
    let i = 0;
    for (const t of order) {
      const pk = await pkOf(t);
      const mainCols = new Set(await colsOf(t));
      const snapCols = (await bc.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position", [schema, t])).rows.map(r => r.c).filter(x => mainCols.has(x));
      const rep: TableRestoreReport = { table: t, snapshotRows: 0, toInsert: 0, toUpdate: 0, toDelete: 0 };
      reports.set(t, rep);
      if (!pk.length || !pk.every(k => snapCols.includes(k))) { rep.skipped = "بدون مفتاح أساسي، لا يمكن مطابقة الصفوف"; continue; }
      const tmp = "_snap_" + (i++);
      await c.query(`CREATE TEMP TABLE ${q(tmp)} ON COMMIT DROP AS SELECT ${snapCols.map(x => q(x)).join(", ")} FROM public.${q(t)} WITH NO DATA`);
      const cur = "cur_" + i;
      await bc.query(`DECLARE ${cur} NO SCROLL CURSOR FOR SELECT ${snapCols.map(x => q(x)).join(", ")} FROM ${q(schema)}.${q(t)}`);
      for (;;) {
        const { rows } = await bc.query(`FETCH ${BATCH} FROM ${cur}`);
        if (!rows.length) break;
        const params: (string | null)[] = [];
        const tuples = rows.map(r => "(" + snapCols.map(x => { params.push(r[x] as string | null); return "$" + params.length; }).join(",") + ")");
        await c.query(`INSERT INTO ${q(tmp)} (${snapCols.map(x => q(x)).join(",")}) VALUES ${tuples.join(",")}`, params);
        rep.snapshotRows += rows.length;
      }
      await bc.query(`CLOSE ${cur}`);
      const on = pk.map(k => `m.${q(k)}=s.${q(k)}`).join(" AND ");
      const nonPk = snapCols.filter(x => !pk.includes(x));
      const differs = nonPk.length ? `(${nonPk.map(x => `m.${q(x)}`).join(",")}) IS DISTINCT FROM (${nonPk.map(x => `s.${q(x)}`).join(",")})` : "FALSE";
      rep.toInsert = Number((await c.query(`SELECT count(*) n FROM ${q(tmp)} s WHERE NOT EXISTS (SELECT 1 FROM public.${q(t)} m WHERE ${on})`)).rows[0].n);
      rep.toUpdate = Number((await c.query(`SELECT count(*) n FROM ${q(tmp)} s JOIN public.${q(t)} m ON ${on} WHERE ${differs}`)).rows[0].n);
      rep.toDelete = Number((await c.query(`SELECT count(*) n FROM public.${q(t)} m WHERE NOT EXISTS (SELECT 1 FROM ${q(tmp)} s WHERE ${on})`)).rows[0].n);
      work.push({ t, pk, cols: snapCols, tmp });
    }
    const totals = { inserted: 0, updated: 0, deleted: 0 };
    if (!dryRun) {
      const colsNow = (w: { cols: string[]; t: string }) => w.cols.filter(x => !deferred.get(w.t)?.has(x));
      for (const w of work) {
        const on = w.pk.map(k => `m.${q(k)}=s.${q(k)}`).join(" AND ");
        const ic = colsNow(w);
        const nonPk = ic.filter(x => !w.pk.includes(x));
        totals.inserted += (await c.query(`INSERT INTO public.${q(w.t)} (${ic.map(x => q(x)).join(",")}) SELECT ${ic.map(x => "s." + q(x)).join(",")} FROM ${q(w.tmp)} s WHERE NOT EXISTS (SELECT 1 FROM public.${q(w.t)} m WHERE ${on})`)).rowCount ?? 0;
        if (mode !== "ADD" && nonPk.length) {
          totals.updated += (await c.query(`UPDATE public.${q(w.t)} m SET ${nonPk.map(x => `${q(x)}=s.${q(x)}`).join(",")} FROM ${q(w.tmp)} s WHERE ${on} AND (${nonPk.map(x => `m.${q(x)}`).join(",")}) IS DISTINCT FROM (${nonPk.map(x => `s.${q(x)}`).join(",")})`)).rowCount ?? 0;
        }
      }
      // second pass: columns left out because of foreign-key cycles. ADD only fills them on rows inserted now.
      for (const w of work) {
        const dc = w.cols.filter(x => deferred.get(w.t)?.has(x));
        if (!dc.length) continue;
        const on = w.pk.map(k => `m.${q(k)}=s.${q(k)}`).join(" AND ");
        const cond = mode === "ADD" ? dc.map(x => `m.${q(x)} IS NULL`).join(" AND ") : `(${dc.map(x => `m.${q(x)}`).join(",")}) IS DISTINCT FROM (${dc.map(x => `s.${q(x)}`).join(",")})`;
        await c.query(`UPDATE public.${q(w.t)} m SET ${dc.map(x => `${q(x)}=s.${q(x)}`).join(",")} FROM ${q(w.tmp)} s WHERE ${on} AND ${cond}`);
      }
      if (mode === "FULL") {
        for (const w of work) {
          const dc = [...(deferred.get(w.t) ?? [])];
          if (!dc.length) continue;
          const on = w.pk.map(k => `m.${q(k)}=s.${q(k)}`).join(" AND ");
          await c.query(`UPDATE public.${q(w.t)} m SET ${dc.map(x => `${q(x)}=NULL`).join(",")} WHERE NOT EXISTS (SELECT 1 FROM ${q(w.tmp)} s WHERE ${on})`);
        }
        for (const w of [...work].reverse()) {
          const on = w.pk.map(k => `m.${q(k)}=s.${q(k)}`).join(" AND ");
          totals.deleted += (await c.query(`DELETE FROM public.${q(w.t)} m WHERE NOT EXISTS (SELECT 1 FROM ${q(w.tmp)} s WHERE ${on})`)).rowCount ?? 0;
        }
      }
      // keep serial sequences ahead of restored ids
      const seqs = (await c.query<{ t: string; col: string; seq: string }>(
        `SELECT c.relname t, a.attname col, pg_get_serial_sequence('public.'||quote_ident(c.relname), a.attname) seq FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped WHERE n.nspname='public' AND c.relkind='r'`)).rows.filter(r => r.seq);
      for (const s of seqs) if (work.some(w => w.t === s.t)) await c.query(`SELECT setval($1, GREATEST((SELECT COALESCE(MAX(${q(s.col)}),0) FROM public.${q(s.t)}),(SELECT last_value FROM ${s.seq})), true)`, [s.seq]);
    }
    for (const w of work) tables.push(reports.get(w.t)!);
    for (const r of reports.values()) if (r.skipped && !tables.includes(r)) tables.push(r);
    const report: RestoreReport = { mode, dryRun, tables: tables.sort((a, b) => a.table.localeCompare(b.table)), totals };
    if (!dryRun && afterApply) await afterApply(c, report);
    await (dryRun ? c.query("ROLLBACK") : c.query("COMMIT"));
    await bc.query("ROLLBACK");
    return report;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    await bc.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { c.release(); bc.release(); }
}
