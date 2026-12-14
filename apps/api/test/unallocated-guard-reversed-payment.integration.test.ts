import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assertDisposableDatabaseUrl(value: string) {
  const url = new URL(value);
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "test DB must be local");
  assert.equal(url.pathname.slice(1), "postgres", "test DB admin connection must target postgres");
}

/**
 * A worker payment that was financially reversed paid nothing: it never appears in
 * GET /api/worker-payments/historical-unallocated, so it can never be cleared from the allocation screen the
 * HISTORICAL_PAYMENTS_NEED_ALLOCATION message points at. It must therefore not block a new settlement of
 * selected production records, while an unallocated payment that is still live must keep blocking.
 */
test("a reversed worker payment must not block a new selected-record settlement", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_unallocated_guard_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);
    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-unallocated-guard-session-secret-2026";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/payments/payments.routes.js"), import("../src/modules/auth/auth.service.js"),
        import("../src/db/pool.js")
      ]);
    apiPool = poolModule.pool;
    const app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error: any, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(paymentsRoutes);

    const q = (sql: string, params: any[] = []) => apiPool!.query(sql, params);

    const managerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Guard Manager') RETURNING id")).rows[0];
    const workerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Guard Worker') RETURNING id")).rows[0];
    const managerUsername = "guardmgr-" + randomBytes(4).toString("hex");
    const managerPassword = "Test-Unallocated-Guard-Manager-2026!";
    const manager = (await q(
      "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
      [managerUsername, hashPassword(managerPassword), managerEmployee.id])).rows[0];
    await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager' ON CONFLICT DO NOTHING", [manager.id]);
    await q("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='manager' ON CONFLICT DO NOTHING");
    await q("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',5000,'guard test custody',$2)", [managerEmployee.id, manager.id]);

    const firstId = async (table: string, insertSql: string) => {
      const existing = await q(`SELECT id FROM ${table} LIMIT 1`);
      if (existing.rows[0]) return existing.rows[0].id;
      return (await q(insertSql)).rows[0].id;
    };
    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const shiftId = (await q("SELECT id FROM shifts LIMIT 1")).rows[0].id;
    const stageId = await firstId("stages", "INSERT INTO stages(code,name) VALUES('UG-STAGE','guard stage') RETURNING id");
    const productId = await firstId("products",
      `INSERT INTO products(code,name,product_type,unit_id) VALUES('UG-PROD','guard product','FINISHED_GOOD','${unitId}') RETURNING id`);
    const wageType = (await q("SELECT id,code,method FROM wage_types LIMIT 1")).rows[0];

    const order = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id", [manager.id])).rows[0];
    const orderStage = (await q(
      "INSERT INTO order_stages(order_id,stage_id,sequence_no,status) VALUES($1,$2,1,'IN_PROGRESS') RETURNING id",
      [order.id, stageId])).rows[0];
    const approvedRecord = async (amount: number) => {
      await q(
        `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,
           rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
           status,approved_by,approved_at,submitted_by,order_stage_id)
         VALUES($1,$2,$3,$4,CURRENT_DATE,1,$5,$6,$7,$8,$9,$6,'APPROVED',$10,now(),$10,$11)`,
        [workerEmployee.id, productId, stageId, shiftId, unitId, amount, wageType.id,
          wageType.code, wageType.method, manager.id, orderStage.id]);
      return (await q(
        `SELECT id FROM production_entries WHERE employee_id=$1 AND order_stage_id=$2 AND earning_amount=$3
          ORDER BY created_at DESC LIMIT 1`, [workerEmployee.id, orderStage.id, amount])).rows[0].id;
    };
    const firstRecord = await approvedRecord(400);
    const secondRecord = await approvedRecord(400);

    const login = await app.inject({
      method: "POST", url: "/api/auth/login", payload: { username: managerUsername, password: managerPassword }
    });
    assert.equal(login.statusCode, 200, login.body);
    const setCookie = login.headers["set-cookie"]; assert.ok(setCookie);
    const managerCookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    const settle = (productionEntryIds: string[], amount: number) => app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: managerCookie },
      payload: {
        employeeId: workerEmployee.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "SELECTED_PRODUCTION",
        productionEntryIds, cashCustodyEmployeeId: managerEmployee.id, orderId: null, orderStageId: null,
        idempotencyKey: randomUUID(), amount, method: "CASH", transferReference: null, advanceRepaymentAmount: 0,
        allowOverpayment: false, overpaymentMode: "WITHIN", notes: "unallocated guard test"
      }
    });

    const firstSettlement = await settle([firstRecord], 400);
    assert.ok([200, 201].includes(firstSettlement.statusCode), firstSettlement.body);

    // A live payment that never got allocated (the shape a legacy import leaves behind).
    const stalePayment = (await q(
      `INSERT INTO worker_payments(employee_id,amount,gross_amount,advance_repayment_amount,method,paid_by,notes,idempotency_key)
       VALUES($1,200,200,0,'CASH',$2,'legacy unallocated guard payment',$3) RETURNING id`,
      [workerEmployee.id, manager.id, randomUUID()])).rows[0];

    const unallocatedBefore = await app.inject({
      method: "GET", url: "/api/worker-payments/historical-unallocated", headers: { cookie: managerCookie }
    });
    assert.equal(unallocatedBefore.statusCode, 200, unallocatedBefore.body);
    assert.ok(unallocatedBefore.json().data.some((row: any) => row.payment_id === stalePayment.id),
      "the live unallocated payment must be listed for allocation");

    const blocked = await settle([secondRecord], 400);
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.equal(blocked.json().error.code, "HISTORICAL_PAYMENTS_NEED_ALLOCATION",
      "a live unallocated payment must still block a selected-record settlement");

    // Reverse it the way POST /api/accounting/reversals records a worker-payment reversal.
    const reversal = (await q(
      "INSERT INTO financial_reversals(idempotency_key,request_fingerprint,reason,created_by) VALUES($1,'guard-test','تعديل',$2) RETURNING id",
      [randomUUID(), manager.id])).rows[0];
    await q(
      "INSERT INTO financial_reversal_lines(reversal_id,source_type,source_id,amount) VALUES($1,'WORKER_PAYMENT',$2,200)",
      [reversal.id, stalePayment.id]);

    const unallocatedAfter = await app.inject({
      method: "GET", url: "/api/worker-payments/historical-unallocated", headers: { cookie: managerCookie }
    });
    assert.equal(unallocatedAfter.statusCode, 200, unallocatedAfter.body);
    assert.ok(!unallocatedAfter.json().data.some((row: any) => row.payment_id === stalePayment.id),
      "a reversed payment must leave the allocation list; nothing can ever clear it from there");

    const afterReversal = await settle([secondRecord], 400);
    assert.ok([200, 201].includes(afterReversal.statusCode),
      "a reversed payment must not block the settlement: " + afterReversal.body);
    const settledPayment = afterReversal.json().data.payment;
    assert.equal(Number(settledPayment.gross_amount), 400);
    const allocation = (await q(
      `SELECT COALESCE(SUM(a.amount),0) AS amount FROM employee_earnings_settlement_allocations a
        JOIN employee_earnings_settlements s ON s.id=a.settlement_id
       WHERE s.worker_payment_id=$1 AND a.production_entry_id=$2`, [settledPayment.id, secondRecord])).rows[0];
    assert.equal(Number(allocation.amount), 400, "the new settlement must allocate to the selected record");
  } finally {
    if (apiPool) await apiPool.end().catch(() => undefined);
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try { await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
