import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSnapshot } from "../src/modules/backup/backup-snapshot.service.js";
import { restoreFromSnapshot } from "../src/modules/backup/backup-snapshot-restore.service.js";

const base = process.env.TEST_DATABASE_URL;
test("restore handles foreign-key cycles through a nullable column without disabling constraints", { skip: !base }, async () => {
  const admin = new pg.Pool({ connectionString: base });
  const name = "bk_cy_" + Date.now();
  await admin.query(`CREATE DATABASE ${name}`);
  const main = new pg.Pool({ connectionString: base });
  const bk = new pg.Pool({ connectionString: base!.replace(/\/[^/]*$/, "/" + name) });
  main.on("error", () => undefined); bk.on("error", () => undefined);
  try {
    await main.query("DROP TABLE IF EXISTS public.cy_a, public.cy_b CASCADE");
    await main.query("CREATE TABLE public.cy_a (id int primary key, b_id int)");
    await main.query("CREATE TABLE public.cy_b (id int primary key, a_id int NOT NULL REFERENCES public.cy_a(id))");
    await main.query("ALTER TABLE public.cy_a ADD CONSTRAINT cy_a_b FOREIGN KEY (b_id) REFERENCES public.cy_b(id)");
    await main.query("INSERT INTO public.cy_a VALUES (1,NULL),(2,NULL)");
    await main.query("INSERT INTO public.cy_b VALUES (10,1),(20,2)");
    await main.query("UPDATE public.cy_a SET b_id=10 WHERE id=1; UPDATE public.cy_a SET b_id=20 WHERE id=2");
    const snap = await createSnapshot(main, bk);
    await main.query("UPDATE public.cy_a SET b_id=NULL");
    await main.query("DELETE FROM public.cy_b");
    await main.query("DELETE FROM public.cy_a");
    await main.query("INSERT INTO public.cy_a VALUES (7,NULL)"); await main.query("INSERT INTO public.cy_b VALUES (70,7)"); await main.query("UPDATE public.cy_a SET b_id=70 WHERE id=7");
    await restoreFromSnapshot(main, bk, snap.schemaName, "FULL", false);
    const a = (await main.query("SELECT id,b_id FROM public.cy_a ORDER BY id")).rows;
    assert.deepEqual(a, [{ id: 1, b_id: 10 }, { id: 2, b_id: 20 }]);
    assert.equal((await main.query("SELECT count(*)::int n FROM public.cy_b")).rows[0].n, 2);
  } finally {
    await main.query("DROP TABLE IF EXISTS public.cy_a, public.cy_b CASCADE").catch(() => undefined);
    await main.end(); await bk.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end();
  }
});
