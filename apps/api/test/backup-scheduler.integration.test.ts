import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { schedulerTick } from "../src/modules/backup/backup-scheduler.js";

const base = process.env.TEST_DATABASE_URL;
test("scheduler: off by default, A@0, B@48, drop A@72, C@96, drop B@120 on real databases", { skip: !base }, async () => {
  const admin = new pg.Pool({ connectionString: base });
  const bkName = "bk_sch_" + Date.now(), mainName = "bk_sch_m_" + Date.now();
  await admin.query(`CREATE DATABASE ${bkName}`); await admin.query(`CREATE DATABASE ${mainName}`);
  const main = new pg.Pool({ connectionString: base!.replace(/\/[^/]*$/, "/" + mainName) });
  const bk = new pg.Pool({ connectionString: base!.replace(/\/[^/]*$/, "/" + bkName) });
  main.on("error", () => undefined); bk.on("error", () => undefined);
  try {
    await main.query("CREATE TABLE users(id uuid primary key default gen_random_uuid(), username text, is_active bool default true)");
    await main.query("CREATE TABLE user_roles(user_id uuid, role_id uuid)");
    await main.query("CREATE TABLE role_permissions(role_id uuid, permission_id uuid)");
    await main.query("CREATE TABLE permissions(id uuid primary key default gen_random_uuid(), code text)");
    await main.query("CREATE TABLE user_notifications(id serial primary key, user_id uuid, type text, title text, message text, entity_type text)");
    await main.query("CREATE TABLE backup_runs(id serial primary key, operation text, mode text, status text, actor_user_id uuid, summary jsonb, error text, created_at timestamptz default now())");
    await main.query("CREATE TABLE backup_points(id uuid primary key default gen_random_uuid(), schema_name text unique, table_count int default 0, row_count bigint default 0, created_by uuid, verified_at timestamptz, created_at timestamptz default now())");
    await main.query("CREATE TABLE backup_settings(key text primary key, value jsonb default '{}', updated_by uuid, updated_at timestamptz default now())");
    await main.query("CREATE TABLE biz(id serial primary key, v text)"); await main.query("INSERT INTO biz(v) VALUES ('x'),('y')");
    const t0 = Date.UTC(2026, 10, 1);
    const at = (h: number) => () => new Date(t0 + h * 3600 * 1000);
    const tick = (h: number) => schedulerTick({ main, backup: () => bk, now: at(h) });
    const names = async () => (await main.query("SELECT schema_name FROM backup_points ORDER BY created_at")).rows.length;
    assert.equal((await tick(0)).action, "none", "off by default");
    await main.query("INSERT INTO backup_settings(key,value) VALUES('scheduler','{\"enabled\":true}')");
    // snapshot names derive from the clock passed in, so created_at is set explicitly to the simulated time
    const setCreated = async (h: number) => main.query("UPDATE backup_points SET created_at=$1 WHERE created_at > now() - interval '1 hour'", [at(h)()]);
    assert.equal((await tick(0)).action, "create"); await setCreated(0);
    assert.equal((await tick(47)).action, "none");
    assert.equal((await tick(48)).action, "create"); await main.query("UPDATE backup_points SET created_at=$1 WHERE created_at > now() - interval '1 hour'", [at(48)()]);
    assert.equal(await names(), 2);
    assert.equal((await tick(71)).action, "none");
    assert.equal((await tick(72)).action, "drop_old");
    assert.equal(await names(), 1);
    assert.equal((await tick(96)).action, "create"); await main.query("UPDATE backup_points SET created_at=$1 WHERE created_at > now() - interval '1 hour'", [at(96)()]);
    assert.equal((await tick(120)).action, "drop_old");
    assert.equal(await names(), 1);
    const schemas = (await bk.query("SELECT count(*)::int n FROM information_schema.schemata WHERE schema_name LIKE 'snapshot_%'")).rows[0].n;
    assert.equal(schemas, 1, "dropped schemas are really gone from the backup DB");
  } finally {
    await main.end(); await bk.end();
    await admin.query(`DROP DATABASE IF EXISTS ${bkName} WITH (FORCE)`); await admin.query(`DROP DATABASE IF EXISTS ${mainName} WITH (FORCE)`); await admin.end();
  }
});
