import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("per-employee payroll approval: partial approve, pay gate, idempotency, no double posting", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  const url = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "must be a local disposable server");
  assert.equal(url.pathname.slice(1), "postgres");
  const name = "tezkar_item_approval_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl);
  target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);
    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-session-secret-that-is-long-enough";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { payrollRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/payroll/payroll.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")
    ]);
    apiPool = poolModule.pool;
    const app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(payrollRoutes);
    try {
      const month = "2026-11";
      const emp: string[] = [];
      for (const [i, n] of ["A", "B", "C"].entries()) {
        emp.push((await apiPool.query("INSERT INTO employees(full_name) VALUES($1) RETURNING id", ["Item Approval " + n])).rows[0].id);
        void i;
      }
      const password = "Test-Only-Password-2026!";
      const username = "item-approval-" + randomBytes(5).toString("hex");
      const userId = (await apiPool.query(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword(password), emp[0]]
      )).rows[0].id;
      await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager' ON CONFLICT DO NOTHING", [userId]);
      await apiPool.query("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='manager' ON CONFLICT DO NOTHING");
      for (const [i, id] of emp.entries()) {
        await apiPool.query("INSERT INTO employee_salary_profiles(employee_id,monthly_salary,effective_from,created_by) VALUES($1,$2,'2020-01-01',$3)", [id, 3000 * (i + 1), userId]);
      }
      await apiPool.query("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',100000,'test custody',$2)", [emp[0], userId]);
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
      assert.equal(login.statusCode, 200, login.body);
      const sc = login.headers["set-cookie"];
      const headers = { cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0] };

      const gen = await app.inject({ method: "POST", url: "/api/payroll/generate", headers, payload: { month } });
      assert.equal(gen.statusCode, 201, gen.body);
      const load = async () => (await app.inject({ method: "GET", url: `/api/payroll?month=${month}`, headers })).json().data;
      let data = await load();
      const itemOf = (d: any, e: string) => d.items.find((x: any) => x.employee_id === e);
      assert.equal(data.items.length, 3);
      assert.ok(data.items.every((x: any) => x.approval_status === "DRAFT"));
      const [A, B, C] = emp.map(e => itemOf(data, e).id as string);
      const periodId = data.period.id as string;

      // Without schedules the normal approval is refused and writes nothing.
      const refused = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers });
      assert.equal(refused.statusCode, 409, refused.body);
      const cnt = async () => (await apiPool!.query("SELECT (SELECT COUNT(*)::int FROM payroll_attendance_calculations) AS calc,(SELECT COUNT(*)::int FROM payroll_attendance_snapshots) AS snap,(SELECT COUNT(*)::int FROM accounting_expenses WHERE category='SALARIES') AS exp,(SELECT COUNT(*)::int FROM payroll_adjustment_lines) AS adj")).rows[0];
      assert.deepEqual(await cnt(), { calc: 0, snap: 0, exp: 0, adj: 0 });
      const baseNet = Number(itemOf(data, emp[0]).net_amount);
      // Explicit no-attendance approval of one employee.
      const ok = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers, payload: { ignoreAttendance: true } });
      assert.equal(ok.statusCode, 200, ok.body);
      data = await load();
      const a = itemOf(data, emp[0]);
      assert.equal(a.approval_status, "APPROVED");
      assert.equal(Number(a.net_amount), baseNet, "net unchanged: no attendance deduction or bonus");
      assert.equal(Number(a.deduction_amount), 0);
      assert.equal(itemOf(data, emp[1]).approval_status, "DRAFT");
      const c = await cnt();
      assert.equal(c.calc, 1); assert.equal(c.snap, 0); assert.equal(c.exp, 1); assert.equal(c.adj, 0);
      const flag = (await apiPool.query("SELECT calculation_data->>'mode' AS mode FROM payroll_attendance_calculations WHERE payroll_item_id=$1", [A])).rows[0];
      assert.equal(flag.mode, "ATTENDANCE_NOT_APPLIED");
      const aud = await apiPool.query("SELECT 1 FROM audit_log WHERE action='approve_payroll_without_attendance' AND entity_id=$1", [A]);
      assert.equal(aud.rowCount, 1);
      // Second click is refused, no double posting.
      const again = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers, payload: { ignoreAttendance: true } });
      assert.equal(again.statusCode, 409, again.body);
      assert.equal((await cnt()).exp, 1);
      // Approve the rest of the period without attendance.
      const rest = await app.inject({ method: "POST", url: `/api/payroll/periods/${periodId}/approve`, headers, payload: { ignoreAttendance: true } });
      assert.equal(rest.statusCode, 200, rest.body);
      data = await load();
      assert.equal(data.period.status, "APPROVED");
      assert.deepEqual(await cnt(), { calc: 3, snap: 0, exp: 3, adj: 0 });
    } finally {
      await app.close();
    }
  } finally {
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    try { await cleanup.connect(); await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
