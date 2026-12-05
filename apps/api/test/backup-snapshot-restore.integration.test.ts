import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSnapshot } from "../src/modules/backup/backup-snapshot.service.js";
import { restoreFromSnapshot } from "../src/modules/backup/backup-snapshot-restore.service.js";

const base = process.env.TEST_DATABASE_URL;
test("restore modes: ADD only inserts, UPDATE also fixes changed rows and keeps new rows, FULL deletes extras, dry run changes nothing", { skip: !base }, async () => {
  const admin = new pg.Pool({ connectionString: base });
  const name = "bk_rs_" + Date.now();
  await admin.query(`CREATE DATABASE ${name}`);
  const main = new pg.Pool({ connectionString: base });
  const bk = new pg.Pool({ connectionString: base!.replace(/\/[^/]*$/, "/" + name) });
  main.on("error", () => undefined); bk.on("error", () => undefined);
  try {
    await main.query("DROP TABLE IF EXISTS public.rs_child, public.rs_parent");
    await main.query("CREATE TABLE public.rs_parent (id serial primary key, name text NOT NULL, amount numeric(12,2))");
    await main.query("CREATE TABLE public.rs_child (id serial primary key, parent_id int NOT NULL REFERENCES public.rs_parent(id), note text)");
    await main.query("INSERT INTO public.rs_parent(name, amount) VALUES ('a',1.50),('b',2.00),('c',3.00)");
    await main.query("INSERT INTO public.rs_child(parent_id, note) VALUES (1,'x'),(2,'y'),(3,'z')");
    const snap = await createSnapshot(main, bk);
    // drift after the snapshot: delete child+parent 3, change parent 2, add parent 4 (+child)
    await main.query("DELETE FROM public.rs_child WHERE parent_id=3");
    await main.query("DELETE FROM public.rs_parent WHERE id=3");
    await main.query("UPDATE public.rs_parent SET name='B-CHANGED' WHERE id=2");
    await main.query("INSERT INTO public.rs_parent(name, amount) VALUES ('d',9)");
    const count = async (t: string) => Number((await main.query(`SELECT count(*) n FROM public.${t}`)).rows[0].n);
    const rep = (r: Awaited<ReturnType<typeof restoreFromSnapshot>>, t: string) => r.tables.find(x => x.table === t)!;

    let r = await restoreFromSnapshot(main, bk, snap.schemaName, "FULL", true);
    assert.equal(rep(r, "rs_parent").toInsert, 1); assert.equal(rep(r, "rs_parent").toUpdate, 1); assert.equal(rep(r, "rs_parent").toDelete, 1);
    assert.equal(await count("rs_parent"), 3, "dry run changes nothing");

    r = await restoreFromSnapshot(main, bk, snap.schemaName, "ADD", false);
    assert.equal(await count("rs_parent"), 4); // c restored, d kept
    assert.equal((await main.query("SELECT name FROM public.rs_parent WHERE id=2")).rows[0].name, "B-CHANGED", "ADD never overwrites");

    r = await restoreFromSnapshot(main, bk, snap.schemaName, "UPDATE", false);
    assert.equal((await main.query("SELECT name FROM public.rs_parent WHERE id=2")).rows[0].name, "b");
    assert.equal(await count("rs_parent"), 4, "UPDATE keeps rows that are new in main");

    r = await restoreFromSnapshot(main, bk, snap.schemaName, "FULL", false);
    assert.equal(await count("rs_parent"), 3, "FULL removes rows not in the snapshot");
    assert.equal(await count("rs_child"), 3);
    const next = (await main.query("INSERT INTO public.rs_parent(name) VALUES ('e') RETURNING id")).rows[0].id;
    assert.ok(next > 4, "sequence stays ahead of restored ids");
    assert.ok(r.totals.deleted >= 1);
  } finally {
    await main.query("DROP TABLE IF EXISTS public.rs_child, public.rs_parent").catch(() => undefined);
    await main.end(); await bk.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end();
  }
});
