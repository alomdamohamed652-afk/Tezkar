import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function assertDisposableDatabaseUrl(value: string) {
  const url = new URL(value);
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "test DB must be local");
  assert.equal(url.pathname.slice(1), "postgres", "test DB admin connection must target postgres");
}

/**
 * Settles 1400 against 1350 available across three orders (1000/200/150) and proves the money lands where the
 * screen promises it: the record reads 1400, the order expense lines total 1400 with the preview split, the
 * worker closes at zero, the difference is terminal on the largest order, and the redistribution sweep never
 * charges it again. Runs for the whole-worker filter and for an explicit selection of production records.
 */
export async function runOrderBorneCase(scope: "ALL_DUES" | "SELECTED_PRODUCTION") {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_order_borne_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);
    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-order-borne-session-secret-long-enough";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes },
      { allocatePendingWorkerPaymentDifferencesForProduction, processMaturedWorkerPaymentDifferences },
      { hashPassword }, poolModule] = await Promise.all([
        import("fastify"), import("@fastify/cookie"), import("../../src/modules/auth/auth.routes.js"),
        import("../../src/modules/payments/payments.routes.js"),
        import("../../src/modules/payments/worker-payment-differences.service.js"),
        import("../../src/modules/auth/auth.service.js"), import("../../src/db/pool.js")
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

    const managerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Order Borne Manager') RETURNING id")).rows[0];
    const workerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Order Borne Worker') RETURNING id")).rows[0];
    const managerUsername = "obmgr-" + randomBytes(4).toString("hex");
    const managerPassword = "Test-Order-Borne-Manager-2026!";
    const manager = (await q(
      "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
      [managerUsername, hashPassword(managerPassword), managerEmployee.id])).rows[0];
    await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager' ON CONFLICT DO NOTHING", [manager.id]);
    await q("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='manager' ON CONFLICT DO NOTHING");
    await q("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',5000,'order borne test custody',$2)", [managerEmployee.id, manager.id]);

    // Reference rows: reuse whatever the migrations seeded, create one if a table is empty.
    const firstId = async (table: string, insertSql: string) => {
      const existing = await q(`SELECT id FROM ${table} LIMIT 1`);
      if (existing.rows[0]) return existing.rows[0].id;
      return (await q(insertSql)).rows[0].id;
    };
    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const shiftId = (await q("SELECT id FROM shifts LIMIT 1")).rows[0].id;
    const stageId = await firstId("stages", "INSERT INTO stages(code,name) VALUES('OB-STAGE','order borne stage') RETURNING id");
    const productId = await firstId("products",
      `INSERT INTO products(code,name,product_type,unit_id) VALUES('OB-PROD','order borne product','FINISHED_GOOD','${unitId}') RETURNING id`);
    const wageType = (await q("SELECT id,code,method FROM wage_types LIMIT 1")).rows[0];

    // Three orders whose remaining balances are 1000 / 200 / 150, so the worker has 1350 available.
    const orderIds: string[] = [];
    const entryIds: string[] = [];
    const orderCodes: string[] = [];
    for (const amount of [1000, 200, 150]) {
      const order = (await q(
        "INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id,code", [manager.id])).rows[0];
      const orderStage = (await q(
        "INSERT INTO order_stages(order_id,stage_id,sequence_no,status) VALUES($1,$2,1,'IN_PROGRESS') RETURNING id",
        [order.id, stageId])).rows[0];
      await q(
        `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,
           rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
           status,approved_by,approved_at,submitted_by,order_stage_id)
         VALUES($1,$2,$3,$4,CURRENT_DATE,1,$5,$6,$7,$8,$9,$6,'APPROVED',$10,now(),$10,$11)`,
        [workerEmployee.id, productId, stageId, shiftId, unitId, amount, wageType.id,
          wageType.code, wageType.method, manager.id, orderStage.id]);
      const entry = (await q(
        `SELECT id FROM production_entries WHERE employee_id=$1 AND order_stage_id=$2 ORDER BY created_at DESC LIMIT 1`,
        [workerEmployee.id, orderStage.id])).rows[0];
      entryIds.push(entry.id);
      orderIds.push(order.id);
      orderCodes.push(order.code);
    }

    const login = async () => {
      const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: managerUsername, password: managerPassword } });
      assert.equal(response.statusCode, 200, response.body);
      const setCookie = response.headers["set-cookie"]; assert.ok(setCookie);
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    };
    const managerCookie = await login();

    const summaryBefore = await app.inject({
      method: "GET", url: `/api/worker-payments/settlement-summary?employeeId=${workerEmployee.id}`, headers: { cookie: managerCookie }
    });
    assert.equal(summaryBefore.statusCode, 200, summaryBefore.body);
    const before = summaryBefore.json().data;
    assert.equal(Number(before.availableForSettlement), 1350, "worker must start with 1350 available");
    assert.deepEqual(
      before.reconciliation.orders.map((row: any) => Number(row.remaining)).sort((a: number, b: number) => b - a),
      [1000, 200, 150],
      "reconciliation must show the three order balances"
    );

    const settle = await app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: managerCookie },
      payload: {
        employeeId: workerEmployee.id,
        settlementSource: "CURRENT_CUSTODY",
        settlementMode: scope,
        ...(scope === "SELECTED_PRODUCTION" ? { productionEntryIds: entryIds } : {}),
        cashCustodyEmployeeId: managerEmployee.id,
        orderId: null,
        orderStageId: null,
        idempotencyKey: randomUUID(),
        amount: 1400,
        method: "CASH",
        transferReference: null,
        advanceRepaymentAmount: 0,
        allowOverpayment: true,
        overpaymentMode: "ORDER_BORNE",
        notes: "order borne overpayment test"
      }
    });
    assert.ok([200,201].includes(settle.statusCode), settle.body);
    const payment = settle.json().data.payment;

    // 1) the record reads the full 1400, not 1350 plus a difference expense
    assert.equal(Number(payment.amount), 1400, "payment must be recorded at the full settled amount");
    assert.equal(Number(payment.gross_amount ?? 1400), 1400);

    // 2) per-order expense lines sum to 1400 and match the preview split
    const expenseRows = (await q(
      `SELECT order_id, amount FROM accounting_expenses WHERE source_worker_payment_id=$1 ORDER BY amount DESC`,
      [payment.id])).rows;
    const expenseTotal = Math.round(expenseRows.reduce((sum: number, row: any) => sum + Number(row.amount), 0) * 100) / 100;
    assert.equal(expenseTotal, 1400, "expense lines must total the settled amount");
    assert.equal(expenseRows.length, 3, "one expense line per order");
    const byOrder = new Map(expenseRows.map((row: any) => [row.order_id, Math.round(Number(row.amount) * 100) / 100]));
    const shares = [1000, 200, 150].map((base, index) => [orderIds[index], Math.round((base + [37.04, 7.41, 5.55][index]) * 100) / 100]);
    for (const [orderId, expected] of shares) {
      assert.equal(byOrder.get(orderId as string), expected, `order ${orderId} must carry ${expected}`);
    }

    // 3) one allocation row, terminal, and the largest order is the one that carries the remainder
    const differences = (await q(
      "SELECT id,source_order_id,original_amount,status FROM worker_payment_settlement_differences WHERE worker_payment_id=$1",
      [payment.id])).rows;
    assert.equal(differences.length, 1, "exactly one difference row per payment");
    assert.equal(Number(differences[0].original_amount), 50);
    assert.equal(differences[0].status, "ALLOCATED", "the difference must be terminal, not pending allocation");
    assert.equal(differences[0].source_order_id, orderIds[0], "the largest order carries the difference");

    // 4) the worker's available lands at zero, never negative
    const summaryAfter = await app.inject({
      method: "GET", url: `/api/worker-payments/settlement-summary?employeeId=${workerEmployee.id}`, headers: { cookie: managerCookie }
    });
    assert.equal(summaryAfter.statusCode, 200, summaryAfter.body);
    const after = summaryAfter.json().data;
    const availableAfter = Number(after.availableForSettlement);
    assert.ok(availableAfter >= -0.009, `available must never go negative, got ${availableAfter}`);
    assert.ok(Math.abs(availableAfter) < 0.009, `available must close at zero, got ${availableAfter}`);

    // 5) re-running the redistribution sweep must not charge the difference a second time
    const expensesBefore = Number((await q(
      "SELECT count(*) AS count, COALESCE(sum(amount),0) AS total FROM accounting_expenses WHERE source_worker_payment_id=$1",
      [payment.id])).rows[0].count);
    const totalBefore = Number((await q(
      "SELECT COALESCE(sum(amount),0) AS total FROM accounting_expenses WHERE source_worker_payment_id=$1",
      [payment.id])).rows[0].total);
    await allocatePendingWorkerPaymentDifferencesForProduction(apiPool as any);
    await processMaturedWorkerPaymentDifferences(apiPool as any);
    await allocatePendingWorkerPaymentDifferencesForProduction(apiPool as any);
    const expensesAfter = Number((await q(
      "SELECT count(*) AS count FROM accounting_expenses WHERE source_worker_payment_id=$1", [payment.id])).rows[0].count);
    const totalAfter = Number((await q(
      "SELECT COALESCE(sum(amount),0) AS total FROM accounting_expenses WHERE source_worker_payment_id=$1",
      [payment.id])).rows[0].total);
    assert.equal(expensesAfter, expensesBefore, "the sweep must not add expense lines");
    assert.equal(totalAfter, totalBefore, "the sweep must not charge the difference again");
    const eventsAfter = Number((await q(
      "SELECT count(*) AS count FROM worker_payment_settlement_difference_events WHERE worker_payment_id=$1",
      [payment.id])).rows[0].count);
    assert.equal(eventsAfter, 0, "the sweep must not allocate the order-borne difference to future production");
    const summaryFinal = await app.inject({
      method: "GET", url: `/api/worker-payments/settlement-summary?employeeId=${workerEmployee.id}`, headers: { cookie: managerCookie }
    });
    const availableFinal = Number(summaryFinal.json().data.availableForSettlement);
    assert.ok(Math.abs(availableFinal) < 0.009, `available must stay at zero after the sweep, got ${availableFinal}`);

    // Guard rails: WITHIN still refuses an amount above the available balance, and CARRY_NEGATIVE keeps today's behaviour
    // (the excess parks on the worker) so the two modes stay distinguishable.
    const workerB = (await q("INSERT INTO employees(full_name) VALUES('Carry Negative Worker') RETURNING id")).rows[0];
    const orderB = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id", [manager.id])).rows[0];
    const orderStageB = (await q(
      "INSERT INTO order_stages(order_id,stage_id,sequence_no,status) VALUES($1,$2,1,'IN_PROGRESS') RETURNING id",
      [orderB.id, stageId])).rows[0];
    await q(
      `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,
         rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
         status,approved_by,approved_at,submitted_by,order_stage_id)
       VALUES($1,$2,$3,$4,CURRENT_DATE,1,$5,$6,$7,$8,$9,$6,'APPROVED',$10,now(),$10,$11)`,
      [workerB.id, productId, stageId, shiftId, unitId, 1350, wageType.id, wageType.code, wageType.method, manager.id, orderStageB.id]);
    const settlePayload = (mode: string) => ({
      employeeId: workerB.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
      cashCustodyEmployeeId: managerEmployee.id, orderId: null, orderStageId: null, idempotencyKey: randomUUID(),
      amount: 1400, method: "CASH", transferReference: null, advanceRepaymentAmount: 0,
      allowOverpayment: mode !== "WITHIN", overpaymentMode: mode, notes: "guard " + mode
    });
    const withinRejected = await app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: managerCookie }, payload: settlePayload("WITHIN")
    });
    assert.ok(withinRejected.statusCode >= 400 && withinRejected.statusCode < 500,
      "WITHIN must reject an amount above the available balance, got " + withinRejected.statusCode + " " + withinRejected.body);
    const carryNegative = await app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: managerCookie }, payload: settlePayload("CARRY_NEGATIVE")
    });
    assert.ok([200, 201].includes(carryNegative.statusCode), carryNegative.body);
    const carrySummary = await app.inject({
      method: "GET", url: `/api/worker-payments/settlement-summary?employeeId=${workerB.id}`, headers: { cookie: managerCookie }
    });
    const carryAvailable = Number(carrySummary.json().data.availableForSettlement);
    assert.ok(carryAvailable < -0.009, `CARRY_NEGATIVE must leave the excess on the worker, got ${carryAvailable}`);
    assert.ok(Math.abs(carryAvailable + 50) < 0.009, `CARRY_NEGATIVE must park exactly 50 on the worker, got ${carryAvailable}`);
  } finally {
    if (apiPool) await apiPool.end().catch(() => undefined);
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try { await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
}
}
