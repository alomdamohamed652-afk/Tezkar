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

      // Pay is refused for an unapproved item.
      const payBody = (amount: number, key = randomUUID()) => ({ idempotencyKey: key, amount, paymentMethod: "CASH", fromCustody: true, custodyEmployeeId: emp[0], paymentDate: "2099-05-20" });
      const early = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/payments`, headers, payload: payBody(100) });
      assert.equal(early.statusCode, 409, early.body);
      assert.equal(early.json().error.code, "PAYROLL_NOT_APPROVED");

      // Approve employee A only.
      const approveA = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers });
      assert.equal(approveA.statusCode, 200, approveA.body);
      data = await load();
      assert.equal(itemOf(data, emp[0]).approval_status, "APPROVED");
      assert.equal(itemOf(data, emp[1]).approval_status, "DRAFT");
      assert.equal(itemOf(data, emp[2]).approval_status, "DRAFT");
      assert.equal(data.period.status, "DRAFT", "period stays a draft while other items are not approved");
      const posted = async () => (await apiPool!.query(
        `SELECT i.id,(i.accounting_expense_id IS NOT NULL) AS has_expense,
           (SELECT COUNT(*)::int FROM employee_earnings_ledger l WHERE l.payroll_item_id=i.id) AS ledger,
           (SELECT COUNT(*)::int FROM payroll_attendance_snapshots s WHERE s.payroll_item_id=i.id) AS snaps
         FROM payroll_items i WHERE i.period_id=$1`, [periodId])).rows as any[];
      let p = await posted();
      const pa = p.find(r => r.id === A), pb = p.find(r => r.id === B), pc = p.find(r => r.id === C);
      assert.equal(pa.has_expense, true); assert.equal(pa.ledger, 1); assert.ok(pa.snaps > 0);
      for (const other of [pb, pc]) { assert.equal(other.has_expense, false); assert.equal(other.ledger, 0); assert.equal(other.snaps, 0, "draft items must not be snapshotted or posted"); }

      // Approved item: edits refused; draft item: edits allowed. Pay B (draft) still refused.
      const editA = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/adjustments`, headers, payload: { lineType: "DEDUCTION", description: "late edit", amount: 10 } });
      assert.equal(editA.statusCode, 409, editA.body);
      const editC = await app.inject({ method: "POST", url: `/api/payroll/items/${C}/adjustments`, headers, payload: { lineType: "DEDUCTION", description: "draft edit", amount: 10 } });
      assert.equal(editC.statusCode, 201, editC.body);
      const payB = await app.inject({ method: "POST", url: `/api/payroll/items/${B}/payments`, headers, payload: payBody(100) });
      assert.equal(payB.statusCode, 409);
      assert.equal(payB.json().error.code, "PAYROLL_NOT_APPROVED");

      // Pay A: same key twice pays once; a second key cannot overpay.
      const netA = Number(itemOf(data, emp[0]).net_amount);
      const key = randomUUID();
      const pay1 = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/payments`, headers, payload: payBody(netA, key) });
      assert.equal(pay1.statusCode, 201, pay1.body);
      const pay2 = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/payments`, headers, payload: payBody(netA, key) });
      assert.equal(pay2.statusCode, 200, pay2.body);
      const pay3 = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/payments`, headers, payload: payBody(netA) });
      assert.equal(pay3.statusCode, 409, "a settled item cannot be paid again");
      assert.equal((await apiPool.query("SELECT COUNT(*)::int AS n FROM payroll_payments WHERE payroll_item_id=$1", [A])).rows[0].n, 1);

      // Approving A again is refused; B approved concurrently twice posts exactly once.
      const again = await app.inject({ method: "POST", url: `/api/payroll/items/${A}/approve`, headers });
      assert.equal(again.statusCode, 409); assert.equal(again.json().error.code, "PAYROLL_ITEM_ALREADY_APPROVED");
      const both = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: `/api/payroll/items/${B}/approve`, headers })));
      assert.deepEqual(both.map(r => r.statusCode).sort(), [200, 409], both.map(r => r.body).join(" | "));
      p = await posted();
      assert.equal(p.find(r => r.id === B).ledger, 1, "concurrent approvals must post the item once");
      assert.equal((await apiPool.query("SELECT COUNT(*)::int AS n FROM accounting_expenses WHERE category='SALARIES' AND description LIKE $1", ["%Item Approval B%"])).rows[0].n, 1);

      // Re-generating a partly approved period leaves approved items untouched.
      const before = (await apiPool.query("SELECT id,base_salary,bonus_amount,deduction_amount,advance_repayment_amount,approval_status,accounting_expense_id FROM payroll_items WHERE id=ANY($1::uuid[]) ORDER BY id", [[A, B]])).rows;
      const regen = await app.inject({ method: "POST", url: "/api/payroll/generate", headers, payload: { month } });
      assert.equal(regen.statusCode, 201, regen.body);
      const after = (await apiPool.query("SELECT id,base_salary,bonus_amount,deduction_amount,advance_repayment_amount,approval_status,accounting_expense_id FROM payroll_items WHERE id=ANY($1::uuid[]) ORDER BY id", [[A, B]])).rows;
      assert.deepEqual(after, before);

      // Approve the whole period: only item C is newly approved; A and B are not posted twice. Period closes its draft state.
      const ledgerBefore = (await apiPool.query("SELECT COUNT(*)::int AS n FROM employee_earnings_ledger WHERE payroll_item_id=ANY($1::uuid[])", [[A, B]])).rows[0].n;
      const approveAll = await app.inject({ method: "POST", url: `/api/payroll/periods/${periodId}/approve`, headers });
      assert.equal(approveAll.statusCode, 200, approveAll.body);
      data = await load();
      assert.equal(data.period.status, "APPROVED");
      assert.ok(data.items.every((x: any) => x.approval_status === "APPROVED"));
      assert.equal((await apiPool.query("SELECT COUNT(*)::int AS n FROM employee_earnings_ledger WHERE payroll_item_id=ANY($1::uuid[])", [[A, B]])).rows[0].n, ledgerBefore);
      assert.equal((await apiPool.query("SELECT COUNT(*)::int AS n FROM accounting_expenses WHERE category='SALARIES' AND description LIKE $1", ["%Item Approval _"])).rows[0].n, 3);
      const nothing = await app.inject({ method: "POST", url: `/api/payroll/periods/${periodId}/approve`, headers });
      assert.equal(nothing.statusCode, 409, "an approved period cannot be approved again");
      const payC = await app.inject({ method: "POST", url: `/api/payroll/items/${C}/payments`, headers, payload: payBody(Number(itemOf(data, emp[2]).net_amount)) });
      assert.equal(payC.statusCode, 201, payC.body);

      // Backfill: rows of already approved/closed periods become approved items when the migration runs (re-runnable).
      const legacy = await apiPool.query("INSERT INTO payroll_periods(period_month,status,generated_by,approved_by,approved_at) VALUES('2099-07-01','APPROVED',$1,$1,now()) RETURNING id", [userId]);
      const closed = await apiPool.query("INSERT INTO payroll_periods(period_month,status,generated_by,approved_by,approved_at) VALUES('2099-08-01','CLOSED',$1,$1,now()) RETURNING id", [userId]);
      const prof = (await apiPool.query("SELECT id FROM employee_salary_profiles WHERE employee_id=$1", [emp[0]])).rows[0].id;
      const draftPeriod = await apiPool.query("INSERT INTO payroll_periods(period_month,generated_by) VALUES('2099-09-01',$1) RETURNING id", [userId]);
      const mk = async (pid: string) => (await apiPool!.query("INSERT INTO payroll_items(period_id,employee_id,salary_profile_id,base_salary) VALUES($1,$2,$3,100) RETURNING id", [pid, emp[0], prof])).rows[0].id as string;
      const [li, ci, di] = [await mk(legacy.rows[0].id), await mk(closed.rows[0].id), await mk(draftPeriod.rows[0].id)];
      const { readFile } = await import("node:fs/promises");
      const migrationSql = await readFile(path.join(apiDir, "src/db/migrations/2026120201_payroll_item_approval.sql"), "utf8");
      await apiPool.query(migrationSql);
      const st = (await apiPool.query("SELECT id,approval_status,approved_by FROM payroll_items WHERE id=ANY($1::uuid[])", [[li, ci, di]])).rows;
      assert.equal(st.find(r => r.id === li).approval_status, "APPROVED");
      assert.equal(st.find(r => r.id === ci).approval_status, "APPROVED");
      assert.equal(st.find(r => r.id === di).approval_status, "DRAFT");
      assert.equal(st.find(r => r.id === li).approved_by, userId);

      // Attendance snapshot of an approved item is immutable at the database level.
      await assert.rejects(apiPool.query("DELETE FROM payroll_attendance_snapshots WHERE payroll_item_id=$1", [A]), /immutable/);
    } finally {
      await app.close();
    }
  } finally {
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    try { await cleanup.connect(); await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
