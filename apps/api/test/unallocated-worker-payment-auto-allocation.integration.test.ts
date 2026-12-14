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

type Harness = {
  app: any;
  q: (sql: string, params?: any[]) => Promise<any>;
  cookie: string;
  managerUserId: string;
  managerEmployeeId: string;
  workerId: string;
  orderId: string;
  orderStageId: string;
  createPendingRecord: (amount: number) => Promise<string>;
  settleOverAvailable: (amount: number) => Promise<any>;
  approveRecord: (id: string) => Promise<any>;
  unpaidProduction: () => Promise<any[]>;
};

/** Fresh database, migrated, with a finance manager, a worker with no production yet, and one open order. */
async function withHarness(body: (harness: Harness) => Promise<void>) {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_auto_allocate_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-auto-allocate-session-secret-2026";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes }, { productionRoutes },
      { hashPassword }, poolModule] = await Promise.all([
        import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/payments/payments.routes.js"), import("../src/modules/production/production.routes.js"),
        import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")
      ]);
    apiPool = poolModule.pool;
    const app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error: any, _request: any, reply: any) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(paymentsRoutes);
    await app.register(productionRoutes);

    const q = (sql: string, params: any[] = []) => apiPool!.query(sql, params);

    const managerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Auto Allocate Manager') RETURNING id")).rows[0];
    const worker = (await q("INSERT INTO employees(full_name) VALUES('Auto Allocate Worker') RETURNING id")).rows[0];
    const username = "autolmgr-" + randomBytes(4).toString("hex");
    const password = "Test-Auto-Allocate-Manager-2026!";
    const manager = (await q(
      "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
      [username, hashPassword(password), managerEmployee.id])).rows[0];
    await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager' ON CONFLICT DO NOTHING", [manager.id]);
    await q("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='manager' ON CONFLICT DO NOTHING");
    await q("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',5000,'auto allocate custody',$2)", [managerEmployee.id, manager.id]);

    const firstId = async (table: string, insertSql: string) => {
      const existing = await q(`SELECT id FROM ${table} LIMIT 1`);
      if (existing.rows[0]) return existing.rows[0].id;
      return (await q(insertSql)).rows[0].id;
    };
    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const shiftId = (await q("SELECT id FROM shifts LIMIT 1")).rows[0].id;
    const stageId = await firstId("stages", "INSERT INTO stages(code,name) VALUES('AA-STAGE','auto allocate stage') RETURNING id");
    const productId = await firstId("products",
      `INSERT INTO products(code,name,product_type,unit_id) VALUES('AA-PROD','auto allocate product','FINISHED_GOOD','${unitId}') RETURNING id`);
    const wageType = (await q("SELECT id,code,method FROM wage_types LIMIT 1")).rows[0];

    const order = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id", [manager.id])).rows[0];
    const orderStage = (await q(
      "INSERT INTO order_stages(order_id,stage_id,sequence_no,status) VALUES($1,$2,1,'IN_PROGRESS') RETURNING id",
      [order.id, stageId])).rows[0];

    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
    assert.equal(login.statusCode, 200, login.body);
    const setCookie = login.headers["set-cookie"]; assert.ok(setCookie);
    const cookieHeader = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    const createPendingRecord = async (amount: number) => {
      await q(
        `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,
           rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
           status,submitted_by,order_stage_id)
         VALUES($1,$2,$3,$4,CURRENT_DATE,1,$5,$6,$7,$8,$9,$6,'PENDING',$10,$11)`,
        [worker.id, productId, stageId, shiftId, unitId, amount, wageType.id,
          wageType.code, wageType.method, manager.id, orderStage.id]);
      return (await q(
        `SELECT id FROM production_entries WHERE employee_id=$1 AND order_stage_id=$2 AND earning_amount=$3
          ORDER BY created_at DESC LIMIT 1`, [worker.id, orderStage.id, amount])).rows[0].id;
    };

    const settleOverAvailable = async (amount: number) => app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: cookieHeader },
      payload: {
        employeeId: worker.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
        cashCustodyEmployeeId: managerEmployee.id, orderId: null, orderStageId: null,
        idempotencyKey: randomUUID(), amount, method: "CASH", transferReference: null,
        advanceRepaymentAmount: 0, allowOverpayment: true, overpaymentMode: "CARRY_NEGATIVE",
        notes: "auto allocate test settlement"
      }
    });

    const approveRecord = async (id: string) => app.inject({
      method: "POST", url: `/api/production/${id}/approve`, headers: { cookie: cookieHeader }, payload: {}
    });

    const unpaidProduction = async () => {
      const response = await app.inject({
        method: "GET", url: `/api/worker-payments/unpaid-production?employeeId=${worker.id}`, headers: { cookie: cookieHeader }
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data;
    };

    await body({
      app, q, cookie: cookieHeader, managerUserId: manager.id, managerEmployeeId: managerEmployee.id,
      workerId: worker.id, orderId: order.id, orderStageId: orderStage.id,
      createPendingRecord, settleOverAvailable, approveRecord, unpaidProduction
    });
  } finally {
    if (apiPool) await apiPool.end().catch(() => undefined);
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try { await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
}

const near = (actual: number, expected: number, message: string) =>
  assert.ok(Math.abs(Number(actual) - expected) < 0.009, `${message} (expected ${expected}, got ${actual})`);

test("money paid with no production behind it pays the next approved record and is never allocated twice", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  await withHarness(async (h) => {
    const settlement = await h.settleOverAvailable(200);
    assert.ok([200, 201].includes(settlement.statusCode), settlement.body);
    assert.equal((await h.unpaidProduction()).length, 0, "the worker has no production yet");

    const record = await h.createPendingRecord(400);
    const approved = await h.approveRecord(record);
    assert.ok([200, 201].includes(approved.statusCode), approved.body);
    const autoAllocated = approved.json().data && (await h.q(
      `SELECT metadata FROM audit_log WHERE action='approve' AND entity_id=$1 ORDER BY occurred_at DESC LIMIT 1`, [record])).rows[0];
    assert.ok(autoAllocated, "approval must be audited");

    const [row] = await h.unpaidProduction();
    assert.equal(row.payment_status, "PARTIAL", "the record must read as partially paid by the earlier settlement");
    near(row.paid_amount, 200, "the earlier unallocated money pays this record");
    near(row.remaining_amount, 200, "the rest of the record stays payable");

    const allocationAudit = (await h.q(
      `SELECT metadata FROM audit_log WHERE action='allocate_unallocated_worker_payment' AND entity_id=$1`,
      [settlement.json().data.payment.id])).rows;
    assert.equal(allocationAudit.length, 1, "one audit row per allocated payment");
    near(allocationAudit[0].metadata.allocatedAmount, 200, "the audit records the allocated amount");
    assert.equal(allocationAudit[0].metadata.trigger, "production_approval");

    const sweep = await h.app.inject({
      method: "POST", url: "/api/worker-payments/reconcile-historical-allocations", headers: { cookie: h.cookie }, payload: {}
    });
    assert.equal(sweep.statusCode, 200, sweep.body);
    assert.equal(sweep.json().data.autoAllocatedAmount, 0, "a second sweep must allocate nothing");
    const [after] = await h.unpaidProduction();
    near(after.paid_amount, 200, "the paid amount must not grow on a second run");
    assert.equal((await h.q(
      `SELECT count(*)::int AS count FROM audit_log WHERE action='allocate_unallocated_worker_payment'`)).rows[0].count, 1,
      "no second audit row for the same money");
  });
});

test("an unallocated amount spreads over several unpaid records, oldest record first", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  await withHarness(async (h) => {
    const settlement = await h.settleOverAvailable(900);
    assert.ok([200, 201].includes(settlement.statusCode), settlement.body);

    const oldest = await h.createPendingRecord(400);
    const middle = await h.createPendingRecord(400);
    const newest = await h.createPendingRecord(400);
    for (const id of [oldest, middle, newest]) {
      const approved = await h.approveRecord(id);
      assert.ok([200, 201].includes(approved.statusCode), approved.body);
    }

    const rows = new Map<string, any>((await h.unpaidProduction()).map((row: any) => [row.id, row]));
    near(rows.get(oldest)!.paid_amount, 400, "oldest record is covered first");
    assert.equal(rows.get(oldest)!.payment_status, "PAID");
    near(rows.get(middle)!.paid_amount, 400, "then the next record");
    assert.equal(rows.get(middle)!.payment_status, "PAID");
    near(rows.get(newest)!.paid_amount, 100, "the remainder lands on the newest record");
    assert.equal(rows.get(newest)!.payment_status, "PARTIAL");
    near(rows.get(newest)!.remaining_amount, 300, "the rest of the newest record stays payable");
  });
});

test("the excess stays unallocated when the new production is not enough", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  await withHarness(async (h) => {
    const settlement = await h.settleOverAvailable(900);
    assert.ok([200, 201].includes(settlement.statusCode), settlement.body);

    const record = await h.createPendingRecord(400);
    const approved = await h.approveRecord(record);
    assert.ok([200, 201].includes(approved.statusCode), approved.body);

    const [row] = await h.unpaidProduction();
    near(row.paid_amount, 400, "the record is fully covered by the earlier money");
    assert.equal(row.payment_status, "PAID");

    const paymentId = settlement.json().data.payment.id;
    const allocated = (await h.q(
      `SELECT COALESCE(SUM(a.amount),0) AS amount FROM employee_earnings_settlement_allocations a
         JOIN employee_earnings_settlements s ON s.id=a.settlement_id WHERE s.worker_payment_id=$1`, [paymentId])).rows[0];
    near(allocated.amount, 400, "only what the production covers gets allocated");
    const stillUnallocated = (await h.q(
      `SELECT ROUND(wp.gross_amount-COALESCE((SELECT SUM(a.amount) FROM employee_earnings_settlement_allocations a
          JOIN employee_earnings_settlements s ON s.id=a.settlement_id WHERE s.worker_payment_id=wp.id),0),2) AS amount
         FROM worker_payments wp WHERE wp.id=$1`, [paymentId])).rows[0];
    near(stillUnallocated.amount, 500, "the uncovered excess stays on the worker account");
  });
});

test("a reversed payment is never allocated to new production", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  await withHarness(async (h) => {
    const stale = (await h.q(
      `INSERT INTO worker_payments(employee_id,amount,gross_amount,advance_repayment_amount,method,paid_by,notes,idempotency_key)
       VALUES($1,200,200,0,'CASH',$2,'reversed legacy payment',$3) RETURNING id`,
      [h.workerId, h.managerUserId, randomUUID()])).rows[0];
    const reversal = (await h.q(
      "INSERT INTO financial_reversals(idempotency_key,request_fingerprint,reason,created_by) VALUES($1,'auto-allocate-test','تعديل',$2) RETURNING id",
      [randomUUID(), h.managerUserId])).rows[0];
    await h.q(
      "INSERT INTO financial_reversal_lines(reversal_id,source_type,source_id,amount) VALUES($1,'WORKER_PAYMENT',$2,200)",
      [reversal.id, stale.id]);

    const record = await h.createPendingRecord(400);
    const approved = await h.approveRecord(record);
    assert.ok([200, 201].includes(approved.statusCode), approved.body);

    const [row] = await h.unpaidProduction();
    assert.equal(row.payment_status, "UNPAID", "a reversed payment paid nothing and must not cover production");
    near(row.paid_amount, 0, "no money attaches to the record");
    assert.equal((await h.q(
      `SELECT count(*)::int AS count FROM worker_payment_order_allocations WHERE worker_payment_id=$1`, [stale.id])).rows[0].count,
      0, "the reversed payment stays unallocated");
  });
});
