import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Period auto-allocate uses only cost executed inside the period", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(adminUrl).hostname.toLowerCase()));
  const name = "tezkar_pa_" + randomBytes(5).toString("hex");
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
    const mgr = await mk("pamgr", "manager");
    const uid = (await db.query("SELECT id FROM users WHERE username='pamgr'")).rows[0].id;
    const mkO = async (n: string) => (await db.query("INSERT INTO production_orders(order_name,created_by,status) VALUES($1,$2,'IN_PROGRESS') RETURNING id", [n, uid])).rows[0].id as string;
    const A = await mkO("A"), B = await mkO("B");
    const direct = (o: string, amt: number, d: string) => db.query("INSERT INTO accounting_expenses(category,description,amount,expense_date,expense_type,order_id,created_by) VALUES('MATERIAL','x',$1,$2,'DIRECT',$3,$4)", [amt, d, o, uid]);
    await direct(A, 100, "2026-01-10"); await direct(B, 100, "2026-01-15"); await direct(B, 300, "2026-02-10"); await direct(A, 900, "2025-12-20");
    await db.query("INSERT INTO accounting_expenses(category,description,amount,expense_date,expense_type,created_by) VALUES('OFFICE','rent',200,'2026-01-20','ADMINISTRATIVE',$1)", [uid]);
    const post = (u: string, payload: object) => app!.inject({ method: "POST", url: u, headers: { cookie: mgr }, payload });
    const per = await post("/api/accounting/periods", { name: "Jan", periodStart: "2026-01-01", periodEnd: "2026-01-31" });
    assert.equal(per.statusCode, 201, per.body);
    const r = await post(`/api/accounting/periods/${per.json().data.id}/auto-allocate`, {});
    assert.equal(r.statusCode, 200, r.body);
    const rows = (await db.query("SELECT order_id,amount::float8 AS amount FROM accounting_expense_allocations")).rows;
    const by = Object.fromEntries(rows.map(x => [x.order_id, x.amount]));
    assert.equal(by[A], 100, "A share: only its in-period 100 counts"); assert.equal(by[B], 100, "B share: out-of-period 300 ignored");
  } finally {
    await app?.close(); await apiPool?.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  }
});
