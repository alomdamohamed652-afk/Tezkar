import pg from "pg";
import { snapshotSchemaName } from "./backup-points.js";

// Copies the whole public schema of the main DB into a new schema of the backup DB.
// The source is read in ONE REPEATABLE READ READ ONLY transaction (a consistent snapshot, no locks that
// block writers). Nothing is ever written to the source. The target is the backup DB only.
const EXCLUDED = new Set(["schema_migrations", "user_sessions", "password_reset_requests", "auth_login_attempts"]);
const COMPARE_SKIP = new Set(["backup_pins", "backup_runs", "backup_points", "backup_settings"]);
const BATCH = 1000;
const q = (s: string) => '"' + s.replace(/"/g, '""') + '"';

export type SnapshotResult = { schemaName: string; tables: { name: string; rows: number }[]; totalRows: number };

export async function createSnapshot(source: pg.Pool, target: pg.Pool, now = new Date()): Promise<SnapshotResult> {
  const schemaName = snapshotSchemaName(now);
  const src = await source.connect();
  const dst = await target.connect();
  try {
    await src.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = (await src.query<{ t: string }>(
      "SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p') ORDER BY 1"
    )).rows.map(r => r.t).filter(t => !EXCLUDED.has(t));
    await dst.query("BEGIN");
    await dst.query(`CREATE SCHEMA ${q(schemaName)}`);
    const out: SnapshotResult["tables"] = [];
    for (const t of tables) {
      const cols = (await src.query<{ name: string; type: string }>(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
          WHERE a.attrelid = ('public.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY a.attnum`, [t]
      )).rows;
      if (!cols.length) continue;
      await dst.query(`CREATE TABLE ${q(schemaName)}.${q(t)} (${cols.map(c => `${q(c.name)} text`).join(", ")})`);
      // Values are stored as text (cast on read) so any type round-trips; restore casts back using the main schema.
      const sel = cols.map(c => `${q(c.name)}::text AS ${q(c.name)}`).join(", ");
      const cursor = `snap_${out.length}`;
      await src.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${sel} FROM public.${q(t)}`);
      let n = 0;
      for (;;) {
        const { rows } = await src.query(`FETCH ${BATCH} FROM ${cursor}`);
        if (!rows.length) break;
        const params: (string | null)[] = [];
        const tuples = rows.map(r => "(" + cols.map(c => { params.push(r[c.name] as string | null); return "$" + params.length; }).join(",") + ")");
        await dst.query(`INSERT INTO ${q(schemaName)}.${q(t)} VALUES ${tuples.join(",")}`, params);
        n += rows.length;
      }
      await src.query(`CLOSE ${cursor}`);
      out.push({ name: t, rows: n });
    }
    await dst.query("COMMIT");
    await src.query("ROLLBACK");
    return { schemaName, tables: out, totalRows: out.reduce((a, b) => a + b.rows, 0) };
  } catch (e) {
    await dst.query("ROLLBACK").catch(() => undefined);
    await src.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    src.release();
    dst.release();
  }
}

/** Per-table row counts and an order-independent checksum, for comparing main vs a snapshot. */
export async function tableChecksums(client: pg.Pool, schema: string): Promise<Record<string, { rows: number; checksum: string }>> {
  const tables = (await client.query<{ t: string }>(
    "SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='r' ORDER BY 1", [schema]
  )).rows.map(r => r.t).filter(t => !EXCLUDED.has(t) && !COMPARE_SKIP.has(t));
  const res: Record<string, { rows: number; checksum: string }> = {};
  for (const t of tables) {
    const r = await client.query<{ n: string; h: string }>(
      `SELECT count(*)::text AS n, COALESCE(md5(string_agg(md5(x::text), '' ORDER BY md5(x::text))), '') AS h FROM ${q(schema)}.${q(t)} x`
    );
    res[t] = { rows: Number(r.rows[0]!.n), checksum: r.rows[0]!.h };
  }
  return res;
}

export async function dropSnapshot(target: pg.Pool, schemaName: string): Promise<void> {
  if (!/^snapshot_\d{8}_\d{6}$/.test(schemaName)) throw new Error("اسم النسخة غير صالح");
  await target.query(`DROP SCHEMA ${q(schemaName)} CASCADE`);
}
