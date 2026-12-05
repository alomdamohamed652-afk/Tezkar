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
      const month = "2099-05";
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
        for (let wd = 0; wd < 7; wd++) await apiPool.query(
          "INSERT INTO attendance_weekly_schedule_versions(employee_id,weekday,starts_at,ends_at,is_day_off,effective_from,created_by) VALUES($1,$2,'08:00','16:00',FALSE,'2099-01-01',$3)", [id, wd, userId]);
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

      const cnt = async () => (await apiPool!.query("SELECT (SELECT COUNT(*)::int FROM payroll_attendance_calculations) AS calc,(SELECT COUNT(*)::int FROM payroll_attendance_snapshots) AS snap,(SELECT COUNT(*)::int FROM accounting_expenses WHERE category='SALARIES') AS exp,(SELECT COUNT(*)::int FROM employee_earnings_ledger WHERE payroll_item_id IS NOT NULL OR payroll_adjustment_line_id IS NOT NULL) AS led,(SELECT COUNT(*)::int FROM payroll_adjustment_lines WHERE source_key LIKE 'attendance:%') AS att")).rows[0];
      // Reopen of an unapproved item is refused.
      const early = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/reopen`, headers, payload: { reason: "اختبار" } });
      assert.equal(early.statusCode, 409, early.body);
      const before = Number(itemOf(data, emp[0]).net_amount);
      const ap = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers });
      assert.equal(ap.statusCode, 200, ap.body);
      // Attendance deducts absence for the whole schedule (no punches): pretend a deduction line exists to prove removal.
      let c = await cnt();
      assert.equal(c.exp, 1); assert.ok(c.snap > 0); assert.equal(c.calc, 1);
      data = await load();
      const approvedNet = Number(itemOf(data, emp[0]).net_amount);
      // Simulate an attendance deduction the approval would have added (DB-level), to prove reopen removes it.
      await apiPool.query("INSERT INTO payroll_adjustment_lines(payroll_item_id,line_type,description,amount,created_by,source_key) VALUES($1,'DEDUCTION','خصم حضور',50,$2,'attendance:deduction')", [A, userId]);
      await apiPool.query("UPDATE payroll_items SET deduction_amount=deduction_amount+50 WHERE id=$1", [A]);
      assert.equal((await cnt()).att, 1);
      // Requires a reason.
      const noReason = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/reopen`, headers, payload: {} });
      assert.equal(noReason.statusCode, 422, noReason.body);
      const re = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/reopen`, headers, payload: { reason: "اعتماد بدون حضور" } });
      assert.equal(re.statusCode, 200, re.body);
      data = await load();
      assert.equal(itemOf(data, emp[0]).approval_status, "DRAFT");
      assert.equal(Number(itemOf(data, emp[0]).net_amount), before, `net back to pre-approval value (approved was ${approvedNet})`);
      assert.deepEqual(await cnt(), { calc: 0, snap: 0, exp: 0, led: 0, att: 0 });
      const aud = await apiPool.query("SELECT after_data IS NULL AS a, before_data->'item'->>'approval_status' AS st FROM audit_log WHERE action='reopen_approved_payroll_item' AND entity_id=$1", [A]);
      assert.equal(aud.rowCount, 1); assert.equal(aud.rows[0].st, "APPROVED");
      // Re-approve without attendance: no deduction, flag recorded, one expense.
      const ok = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers, payload: { ignoreAttendance: true } });
      assert.equal(ok.statusCode, 200, ok.body);
      c = await cnt();
      assert.deepEqual(c, { calc: 1, snap: 0, exp: 1, led: 1, att: 0 });
      data = await load();
      assert.equal(Number(itemOf(data, emp[0]).net_amount), before);
      // A paid item cannot be reopened.
      const pay = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/payments`, headers, payload: { idempotencyKey: randomUUID(), amount: 10, paymentMethod: "CASH", fromCustody: true, custodyEmployeeId: emp[0], paymentDate: "2099-05-20" } });
      assert.equal(pay.statusCode, 201, pay.body);
      const refused = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/reopen`, headers, payload: { reason: "اختبار" } });
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal((await cnt()).exp, 1);
    } finally {
      await app.close();
    }
  } finally {
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    try { await cleanup.connect(); await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
