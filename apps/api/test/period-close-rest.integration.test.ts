import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Period close: end-today and dues on running orders carry over", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(adminUrl).hostname.toLowerCase()));
  const name = "tezkar_pc_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const url = new URL(adminUrl); url.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: url.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = url.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-zero-wh-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { accountingRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/accounting/accounting.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(accountingRoutes);
    const mk = async (u: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [u])).rows[0];
      const user = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [u, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username: u, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"]; return (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]!;
    };
    const mgr = await mk("pcmgr", "manager");
    const uid = (await db.query("SELECT id FROM users WHERE username='pcmgr'")).rows[0].id;
    const post = (u: string) => app!.inject({ method: "POST", url: u, headers: { cookie: mgr }, payload: {} });
    const get = (u: string) => app!.inject({ method: "GET", url: u, headers: { cookie: mgr } });
    const today = (await db.query("SELECT current_date::text AS d")).rows[0].d as string;
    const start = (await db.query("SELECT (current_date - 10)::text AS d")).rows[0].d as string;
    const endFar = (await db.query("SELECT (current_date + 60)::text AS d")).rows[0].d as string;
    const per = await app!.inject({ method: "POST", url: "/api/accounting/periods", headers: { cookie: mgr }, payload: { name: "Open", periodStart: start, periodEnd: endFar } });
    assert.equal(per.statusCode, 201, per.body); const pid = per.json().data.id as string;
    // end today
    const et = await post(`/api/accounting/periods/${pid}/end-today`);
    assert.equal(et.statusCode, 200, et.body);
    assert.equal((await db.query("SELECT period_end::text AS d FROM accounting_periods WHERE id=$1", [pid])).rows[0].d, today);
    // dues: worker with 100 on a running order and 50 on a finished order, nothing paid -> carried 100, to settle 50
    await db.query("SET session_replication_role = replica");
    const emp = (await db.query("INSERT INTO employees(full_name,is_active) VALUES('W',TRUE) RETURNING id")).rows[0].id;
    const mkOrder = async (status: string) => {
      const o = (await db.query("INSERT INTO production_orders(order_name,created_by,status) VALUES('O',$1,$2) RETURNING id", [uid, status])).rows[0].id;
      const rnd = "gen_random_uuid()";
      const st = (await db.query(`INSERT INTO order_stages(order_id,stage_id,sequence_no) VALUES($1,${rnd},1) RETURNING id`, [o])).rows[0].id;
      return st as string;
    };
    const credit = async (stageId: string, amt: number) => {
      const pe = (await db.query(`INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,submitted_by,order_stage_id,status,approved_by,approved_at) VALUES($1,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),current_date,1,gen_random_uuid(),$2,gen_random_uuid(),'X','X',$2,$3,$4,'APPROVED',$3,now()) RETURNING id`, [emp, amt, uid, stageId])).rows[0].id;
      await db.query("INSERT INTO employee_earnings_ledger(employee_id,entry_type,credit_amount,production_entry_id,created_by) VALUES($1,'PRODUCTION_APPROVAL',$2,$3,$4)", [emp, amt, pe, uid]);
    };
    await credit(await mkOrder("IN_PROGRESS"), 100); await credit(await mkOrder("COMPLETED"), 50);
    await db.query("SET session_replication_role = origin");
    const cc = (await get(`/api/accounting/periods/${pid}/close-check`)).json().data.checks as { key: string; ok: boolean; detail: string }[];
    const byKey = Object.fromEntries(cc.map(c => [c.key, c]));
    assert.equal(byKey.dues_carried!.ok, true); assert.ok(byKey.dues_carried!.detail.includes("100.00"), byKey.dues_carried!.detail);
    assert.equal(byKey.dues_settled!.ok, false); assert.ok(byKey.dues_settled!.detail.includes("50.00"), byKey.dues_settled!.detail);
  } finally {
    await app?.close(); await apiPool?.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  }
});
