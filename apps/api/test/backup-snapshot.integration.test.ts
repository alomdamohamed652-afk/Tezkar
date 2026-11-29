import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSnapshot, tableChecksums, dropSnapshot } from "../src/modules/backup/backup-snapshot.service.js";

const base = process.env.TEST_DATABASE_URL;
test("snapshot copies main into a backup DB schema, checksums match, source untouched, drop works", { skip: !base }, async () => {
  const admin = new pg.Pool({ connectionString: base });
  const name = "bk_snap_" + Date.now();
  await admin.query(`CREATE DATABASE ${name}`);
  const src = new pg.Pool({ connectionString: base });
  const dst = new pg.Pool({ connectionString: base!.replace(/\/[^/]*$/, "/" + name) });
  try {
    dst.on("error", () => undefined); src.on("error", () => undefined);
    await src.query("DROP TABLE IF EXISTS public.snap_t");
    await src.query("CREATE TABLE public.snap_t (id serial primary key, name text, amount numeric(12,2), meta jsonb, at timestamptz DEFAULT now())");
    await src.query("INSERT INTO public.snap_t(name, amount, meta) SELECT 'n' || g, g * 1.25, '{\"a\":1}' FROM generate_series(1, 2500) g");
    const before = (await src.query("SELECT count(*)::int n FROM public.snap_t")).rows[0].n;
    const r = await createSnapshot(src, dst);
    assert.equal(r.tables.find(t => t.name === "snap_t")?.rows, 2500);
    const a = (await tableChecksums(src, "public")).snap_t!;
    const b = (await tableChecksums(dst, r.schemaName)).snap_t!;
    assert.equal(a.rows, b.rows);
    assert.equal((await src.query("SELECT count(*)::int n FROM public.snap_t")).rows[0].n, before);
    await dropSnapshot(dst, r.schemaName);
    const left = await dst.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [r.schemaName]);
    assert.equal(left.rowCount, 0);
  } catch (e) { console.log("ERR", e); throw e; } finally {
    await src.query("DROP TABLE IF EXISTS public.snap_t");
    await src.end(); await dst.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
});
