import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assertDisposableDatabaseUrl(value: string) {
  const url = new URL(value);
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "test DB must be local");
  assert.equal(url.pathname.slice(1), "postgres", "test DB admin connection must target postgres");
}

const cents = (value: unknown) => Math.round(Number(value) * 100);

/**
 * An order-borne settlement must tell the same story twice: the printed receipt shows each order's and each stage's
 * share of the excess, and the expense ledger carries that exact split. This settles 1400 against 1350 spread over two
 * orders (one of them with two stages) and compares the receipt against accounting_expenses line by line.
 */
test("settlement receipt splits the order-borne excess over the stages the worker worked in, matching the ledger", async () => {
  assert.ok(adminUrl, "TEST_DATABASE_URL is required for this test");
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_receipt_shares_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-receipt-shares-session-secret-long-enough";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes }, { warehouseRoutes },
      { hashPassword }, poolModule] = await Promise.all([
        import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/payments/payments.routes.js"), import("../src/modules/warehouse/warehouse.routes.js"),
        import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")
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
    await app.register(warehouseRoutes);

    const q = (sql: string, params: any[] = []) => apiPool!.query(sql, params);

    const managerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Receipt Shares Manager') RETURNING id")).rows[0];
    const workerEmployee = (await q("INSERT INTO employees(full_name) VALUES('Receipt Shares Worker') RETURNING id")).rows[0];
    const managerUsername = "rsmgr-" + randomBytes(4).toString("hex");
    const managerPassword = "Test-Receipt-Shares-Manager-2026!";
    const manager = (await q(
      "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
      [managerUsername, hashPassword(managerPassword), managerEmployee.id])).rows[0];
    await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager' ON CONFLICT DO NOTHING", [manager.id]);
    await q("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='manager' ON CONFLICT DO NOTHING");
    await q("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',5000,'receipt shares custody',$2)", [managerEmployee.id, manager.id]);

    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const shiftId = (await q("SELECT id FROM shifts LIMIT 1")).rows[0].id;
    const wageType = (await q("SELECT id,code,method FROM wage_types LIMIT 1")).rows[0];
    const productId = (await q(
      "INSERT INTO products(code,name,product_type,unit_id) VALUES('RS-PROD','receipt shares product','FINISHED_GOOD',$1) RETURNING id",
      [unitId])).rows[0].id;
    const cutStageId = (await q("INSERT INTO stages(code,name) VALUES('RS-CUT','قص') RETURNING id")).rows[0].id;
    const pressStageId = (await q("INSERT INTO stages(code,name) VALUES('RS-PRESS','كبس') RETURNING id")).rows[0].id;

    // Order A works two stages (600 + 400 = 1000). Order B works one stage (350). Available: 1350.
    const addOrder = async (entries: Array<{ stageId: string; sequence: number; amount: number }>) => {
      const order = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id,code", [manager.id])).rows[0];
      const stages: Array<{ orderStageId: string; stageName: string; amount: number }> = [];
      for (const entry of entries) {
        const orderStage = (await q(
          "INSERT INTO order_stages(order_id,stage_id,sequence_no,status) VALUES($1,$2,$3,'IN_PROGRESS') RETURNING id",
          [order.id, entry.stageId, entry.sequence])).rows[0];
        await q(
          `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,
             rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
             status,approved_by,approved_at,submitted_by,order_stage_id)
           VALUES($1,$2,$3,$4,CURRENT_DATE,1,$5,$6,$7,$8,$9,$6,'APPROVED',$10,now(),$10,$11)`,
          [workerEmployee.id, productId, entry.stageId, shiftId, unitId, entry.amount, wageType.id,
            wageType.code, wageType.method, manager.id, orderStage.id]);
        const stageName = (await q("SELECT name FROM stages WHERE id=$1", [entry.stageId])).rows[0].name;
        stages.push({ orderStageId: orderStage.id, stageName, amount: entry.amount });
      }
      return { orderId: order.id as string, stages };
    };
    const orderA = await addOrder([{ stageId: cutStageId, sequence: 1, amount: 600 }, { stageId: pressStageId, sequence: 2, amount: 400 }]);
    const orderB = await addOrder([{ stageId: cutStageId, sequence: 1, amount: 350 }]);

    const login = async () => {
      const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: managerUsername, password: managerPassword } });
      assert.equal(response.statusCode, 200, response.body);
      const setCookie = response.headers["set-cookie"]; assert.ok(setCookie);
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    };
    const managerCookie = await login();

    const settle = await app.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: managerCookie },
      payload: {
        employeeId: workerEmployee.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
        cashCustodyEmployeeId: managerEmployee.id, orderId: null, orderStageId: null, idempotencyKey: randomUUID(),
        amount: 1400, method: "CASH", transferReference: null, advanceRepaymentAmount: 0,
        allowOverpayment: true, overpaymentMode: "ORDER_BORNE", notes: "receipt shares overpayment"
      }
    });
    assert.ok([200, 201].includes(settle.statusCode), settle.body);
    const payment = settle.json().data.payment;

    // The excess is spread over each order's stages in proportion to what each stage earned, and the expense rows
    // written for the settlement carry exactly that split.
    const expenses = (await q(
      "SELECT order_id,order_stage_id,amount::float8 AS amount FROM accounting_expenses WHERE source_worker_payment_id=$1",
      [payment.id])).rows;
    assert.equal(expenses.length, 3, "one expense row per order stage");
    const expenseAt = (orderId: string, stageId: string) =>
      cents(expenses.find((row: any) => row.order_id === orderId && row.order_stage_id === stageId)?.amount ?? 0);
    assert.equal(expenseAt(orderA.orderId, orderA.stages[0]!.orderStageId), cents(622.22), "order A stage 1 carries its own share");
    assert.equal(expenseAt(orderA.orderId, orderA.stages[1]!.orderStageId), cents(414.82), "order A stage 2 carries its own share");
    assert.equal(expenseAt(orderB.orderId, orderB.stages[0]!.orderStageId), cents(362.96), "order B stage carries its own share");
    assert.equal(cents(expenses.reduce((sum: number, row: any) => sum + Number(row.amount), 0)), cents(1400), "expenses total the settled amount");

    const receiptResponse = await app.inject({
      method: "GET", url: `/api/worker-payments/${payment.id}/settlement-receipt`, headers: { cookie: managerCookie }
    });
    assert.equal(receiptResponse.statusCode, 200, receiptResponse.body);
    const receipt = receiptResponse.json().data;
    const receiptOrderA = receipt.orders.find((order: any) => order.orderId === orderA.orderId);
    const receiptOrderB = receipt.orders.find((order: any) => order.orderId === orderB.orderId);
    assert.ok(receiptOrderA && receiptOrderB, "the receipt must list both orders");
    assert.equal(cents(receiptOrderA.total), cents(1000));
    assert.equal(cents(receiptOrderA.borneAmount), cents(37.04), "order A shows its share of the excess");
    assert.equal(cents(receiptOrderB.borneAmount), cents(12.96), "order B shows its share of the excess");
    assert.equal(cents(receipt.orderBorneTotal), cents(50));
    assert.equal(cents(receipt.allocatedTotal), cents(1350));
    assert.equal(cents(receipt.unallocatedAmount), 0, "no money is left unexplained at the bottom of the receipt");
    assert.equal(cents(receipt.generalAmount), 0);

    // Every stage line the receipt prints equals what the ledger booked for that stage: allocated + its share.
    for (const order of [orderA, orderB]) {
      const printed = receipt.orders.find((row: any) => row.orderId === order.orderId);
      for (const stage of order.stages) {
        const lines = printed.lines.filter((line: any) => line.orderStageId === stage.orderStageId);
        const allocated = cents(lines.reduce((sum: number, line: any) => sum + Number(line.amount), 0));
        const borne = cents(lines.reduce((sum: number, line: any) => sum + Number(line.borneAmount), 0));
        assert.equal(allocated, cents(stage.amount), "printed allocation must match the stage earning");
        assert.equal(allocated + borne, expenseAt(order.orderId, stage.orderStageId), "printed total must match the expense row");
      }
    }

    // The count sheet source: every tracked product in the warehouse, including one whose balance is zero.
    const warehouse = (await q(
      "INSERT INTO warehouses(name,warehouse_type,is_active) VALUES('المخزن الرئيسي','GENERAL',TRUE) RETURNING id")).rows[0];
    const location = (await q(
      "INSERT INTO warehouse_locations(warehouse_id,code,name,is_active) VALUES($1,'MAIN','الرئيسي',TRUE) RETURNING id",
      [warehouse.id])).rows[0];
    await q("INSERT INTO stock_balances(product_id,warehouse_id,location_id,quantity) VALUES($1,$2,$3,12.5)", [productId, warehouse.id, location.id]);
    const emptyProduct = (await q(
      "INSERT INTO products(code,name,product_type,unit_id) VALUES('RS-EMPTY','صنف بدون رصيد','RAW_MATERIAL',$1) RETURNING id",
      [unitId])).rows[0];
    const withZero = await app.inject({
      method: "GET", url: `/api/warehouse/stocktake?warehouseId=${warehouse.id}&includeZero=true`, headers: { cookie: managerCookie }
    });
    assert.equal(withZero.statusCode, 200, withZero.body);
    const rowsWithZero = withZero.json().data;
    assert.ok(rowsWithZero.some((row: any) => row.product_id === emptyProduct.id), "includeZero must keep products whose balance is zero");
    assert.equal(cents(rowsWithZero.find((row: any) => row.product_id === productId)?.quantity), cents(12.5));
    const withoutZero = await app.inject({
      method: "GET", url: `/api/warehouse/stocktake?warehouseId=${warehouse.id}&includeZero=false`, headers: { cookie: managerCookie }
    });
    assert.equal(withoutZero.statusCode, 200, withoutZero.body);
    assert.ok(!withoutZero.json().data.some((row: any) => row.product_id === emptyProduct.id), "includeZero=false keeps only products with stock");
  } finally {
    if (apiPool) await apiPool.end().catch(() => undefined);
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try { await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
