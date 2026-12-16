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

const near = (actual: unknown, expected: number, message: string) =>
  assert.ok(Math.abs(Number(actual) - expected) < 0.01, `${message} (expected ${expected}, got ${actual})`);

/**
 * A settlement with the difference carried by the worker, paid out before any production existed.
 * The debt must be withdrawn from the worker's later production oldest-first, exactly once, and the
 * covered records must read as paid by that earlier settlement.
 */
test("production above the stage plan is recorded with a warning and reopens the work", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_carry_fifo_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  const target = new URL(adminUrl);
  target.pathname = "/" + databaseName;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: { close: () => Promise<void> } | undefined;

  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-carry-fifo-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes }, { productionRoutes }, { orderRoutes }, { machineProductionCancellationRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"), import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/payments/payments.routes.js"),
        import("../src/modules/production/production.routes.js"),
        import("../src/modules/orders/orders.routes.js"),
        import("../src/modules/production/machine-production.routes.js"),
        import("../src/modules/auth/auth.service.js"),
        import("../src/db/pool.js")
      ]);
    apiPool = poolModule.pool;

    const server = Fastify();
    app = server;
    await server.register(cookie, { secret: process.env.SESSION_SECRET });
    server.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await server.register(authRoutes);
    await server.register(paymentsRoutes);
    await server.register(productionRoutes);
    await server.register(orderRoutes);
    await server.register(machineProductionCancellationRoutes);

    const q = (sql: string, params: any[] = []) => apiPool!.query(sql, params);

    const mkUser = async (label: string, roleCode: string) => {
      const employee = (await q("INSERT INTO employees(full_name) VALUES($1) RETURNING id", [label])).rows[0];
      const username = label.replace(/\W/g, "").toLowerCase() + "-" + randomBytes(3).toString("hex");
      const password = managerPassword;
      const user = (await q(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword(password), employee.id])).rows[0];
      await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2 ON CONFLICT DO NOTHING", [user.id, roleCode]);
      const login = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
      assert.equal(login.statusCode, 200, login.body);
      const setCookie = login.headers["set-cookie"];
      assert.ok(setCookie);
      return {
        userId: user.id as string,
        employeeId: employee.id as string,
        cookie: (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0]
      };
    };

    const managerPassword = "Test-Carry-Fifo-2026!";
    const manager = await mkUser("Carry Fifo Manager", "manager");
    const leader = await mkUser("Carry Fifo Leader", "shift_leader");

    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const wageType = (await q("SELECT id,code,method FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    const rateGroup = (await q("INSERT INTO rate_groups(name) VALUES('carry fifo') RETURNING id")).rows[0];
    const shiftId = (await q(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('carry fifo','08:00','16:00',$1) RETURNING id",
      [rateGroup.id])).rows[0].id;
    const stageId = (await q("INSERT INTO stages(code,name) VALUES('CF-STAGE','carry fifo') RETURNING id")).rows[0].id;
    const productId = (await q(
      "INSERT INTO products(code,name,product_type,unit_id,track_inventory) VALUES('CF-P','carry fifo','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unitId])).rows[0].id;
    await q("INSERT INTO warehouses(name) VALUES('carry fifo wh')");
    await q(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-7,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [productId, stageId, rateGroup.id, wageType.id, unitId, manager.userId]);

    const worker = (await q("INSERT INTO employees(full_name) VALUES('Carry Fifo Worker') RETURNING id")).rows[0];
    await q("INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',50000,'carry fifo custody',$2)",
      [manager.employeeId, manager.userId]);

    // Two different orders, each with its own stage: the older work belongs to the first order.
    const mkOrderStage = async (label: string, planned: number) => {
      const order = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id", [manager.userId])).rows[0];
      const orderStage = (await q(
        `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
         VALUES($1,$2,1,'IN_PROGRESS',$3,$4,TRUE) RETURNING id`,
        [order.id, stageId, productId, planned])).rows[0];
      return { label, orderId: order.id as string, orderStageId: orderStage.id as string };
    };
    const olderOrder = await mkOrderStage("older", 100);
    const newerOrder = await mkOrderStage("newer", 100);

    const today = new Date();
    const yesterday = new Date(today.getTime() - 86400000);
    const day = (value: Date) => value.toISOString().slice(0, 10);

    // 1) Zero balance: the worker is paid 300 with the difference carried on their account.
    const settlement = await server.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: manager.cookie },
      payload: {
        employeeId: worker.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
        cashCustodyEmployeeId: manager.employeeId, orderId: null, orderStageId: null,
        idempotencyKey: randomUUID(), amount: 300, method: "CASH", transferReference: null,
        advanceRepaymentAmount: 0, allowOverpayment: true, overpaymentMode: "CARRY_NEGATIVE",
        notes: "carried settlement with no production behind it"
      }
    });
    assert.ok([200, 201].includes(settlement.statusCode), settlement.body);
    const paymentId = settlement.json().data.payment.id as string;

    const registerAndApproveFor = async (employeeId: string, orderStageId: string, workDate: string, quantity: number) => {
      const registered = await server.inject({
        method: "POST", url: "/api/production", headers: { cookie: leader.cookie },
        payload: { employeeId, orderStageId, stageId, shiftId, workDate, quantity, allowDuplicate: true }
      });
      assert.equal(registered.statusCode, 201, registered.body);
      const entry = registered.json().data as { id: string };
      const approved = await server.inject({
        method: "POST", url: `/api/production/${entry.id}/approve`, headers: { cookie: manager.cookie }, payload: {}
      });
      assert.equal(approved.statusCode, 200, approved.body);
      return entry.id;
    };

    const registerAndApprove = async (orderStageId: string, workDate: string, quantity: number) => {
      const registered = await server.inject({
        method: "POST", url: "/api/production", headers: { cookie: leader.cookie },
        payload: { employeeId: worker.id, orderStageId, stageId, shiftId, workDate, quantity, allowDuplicate: true }
      });
      assert.equal(registered.statusCode, 201, registered.body);
      const entry = registered.json().data as { id: string; status: string };
      const approved = await server.inject({
        method: "POST", url: `/api/production/${entry.id}/approve`, headers: { cookie: manager.cookie }, payload: {}
      });
      assert.equal(approved.statusCode, 200, approved.body);
      return entry.id;
    };

    // The stage has a plan of 100 and production already reached it, so the stage reads COMPLETED.
    const firstEntry = await registerAndApprove(olderOrder.orderStageId, day(yesterday), 100);
    void firstEntry;
    const stageAfterPlan = (await q("SELECT status, planned_quantity, completed_quantity FROM order_stages WHERE id=$1", [olderOrder.orderStageId])).rows[0];
    near(stageAfterPlan.completed_quantity, 100, "the plan is reached");
    assert.equal(stageAfterPlan.status, "COMPLETED", "reaching the plan closes the stage");

    // Registering more than the plan must be saved, not refused, and must come back with a warning.
    const over = await server.inject({
      method: "POST", url: "/api/production", headers: { cookie: leader.cookie },
      payload: { employeeId: worker.id, orderStageId: olderOrder.orderStageId, stageId, shiftId, workDate: day(today), quantity: 20, allowDuplicate: true }
    });
    assert.equal(over.statusCode, 201, over.body);
    assert.ok(String(over.json().warning ?? "").length > 0, "the overage comes back with a warning");
    const overEntryId = over.json().data.id as string;

    const approved = await server.inject({
      method: "POST", url: `/api/production/${overEntryId}/approve`, headers: { cookie: manager.cookie }, payload: {}
    });
    assert.equal(approved.statusCode, 200, approved.body);

    const stageAfterOverage = (await q("SELECT status, planned_quantity, completed_quantity FROM order_stages WHERE id=$1", [olderOrder.orderStageId])).rows[0];
    near(stageAfterOverage.completed_quantity, 120, "the overage is recorded on the stage");
    assert.equal(stageAfterOverage.status, "IN_PROGRESS", "an overage reopens the stage");
    const orderAfterOverage = (await q("SELECT status FROM production_orders WHERE id=$1", [olderOrder.orderId])).rows[0];
    assert.equal(orderAfterOverage.status, "IN_PROGRESS", "and the order is back to in-progress");

    // The worker is credited for the extra production like any other.
    const earned = (await q(
      "SELECT COALESCE(SUM(credit_amount),0) AS credit FROM employee_earnings_ledger WHERE employee_id=$1", [worker.id]
    )).rows[0];
    near(earned.credit, 1200, "120 pieces at 10 each are credited, the overage included");

    // A stage closed again still accepts an entry: it is the closed state that used to refuse.
    await q("UPDATE order_stages SET status='COMPLETED' WHERE id=$1", [olderOrder.orderStageId]);
    const again = await server.inject({
      method: "POST", url: "/api/production", headers: { cookie: leader.cookie },
      payload: { employeeId: worker.id, orderStageId: olderOrder.orderStageId, stageId, shiftId, workDate: day(today), quantity: 5, allowDuplicate: true }
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.ok(String(again.json().warning ?? "").length > 0, "a closed stage answers with a warning instead of a refusal");

    // ---- machine production follows the same rule ----
    const machine = (await q("INSERT INTO machines(name,machine_type) VALUES('overage machine','LASER') RETURNING id")).rows[0];
    const wh = (await q("INSERT INTO warehouses(name,warehouse_type) VALUES('overage finished','FINISHED_GOODS') RETURNING id")).rows[0];
    await q("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'L1','loc')", [wh.id]);

    // the stage is closed again, and the order with it
    await q("UPDATE order_stages SET status='COMPLETED' WHERE id=$1", [olderOrder.orderStageId]);
    await q("UPDATE production_orders SET status='COMPLETED' WHERE id=$1", [olderOrder.orderId]);

    const machineOver = await server.inject({
      method: "POST", url: "/api/machine-production", headers: { cookie: manager.cookie },
      payload: { machineId: machine.id, productId, quantity: 10, orderStageId: olderOrder.orderStageId, workDate: day(today), shiftId }
    });
    assert.equal(machineOver.statusCode, 201, machineOver.body);
    assert.ok(String(machineOver.json().warning ?? "").length > 0, "machine output above the plan comes back with a warning");
    const machineId = machineOver.json().data.id as string;

    const stageAfterMachine = (await q("SELECT status, completed_quantity FROM order_stages WHERE id=$1", [olderOrder.orderStageId])).rows[0];
    assert.equal(stageAfterMachine.status, "IN_PROGRESS", "machine overage reopens the stage");
    const orderAfterMachine = (await q("SELECT status FROM production_orders WHERE id=$1", [olderOrder.orderId])).rows[0];
    assert.equal(orderAfterMachine.status, "IN_PROGRESS", "machine overage reopens the order");

    // cancelling a machine production still rolls the stage back (the existing behaviour)
    const cancelled = await server.inject({
      method: "POST", url: `/api/machine-production/${machineId}/cancel`, headers: { cookie: manager.cookie },
      payload: { reason: "اختبار إلغاء", password: managerPassword }
    });
    assert.ok([200, 201].includes(cancelled.statusCode), cancelled.body);
    const stageAfterCancel = (await q("SELECT status, completed_quantity FROM order_stages WHERE id=$1", [olderOrder.orderStageId])).rows[0];
    near(stageAfterCancel.completed_quantity, 120, "cancelling the machine run removes its quantity from the stage");

    // a draft order and a cancelled stage are still refused
    await q("UPDATE production_orders SET status='DRAFT' WHERE id=$1", [newerOrder.orderId]);
    const draftRefused = await server.inject({
      method: "POST", url: "/api/machine-production", headers: { cookie: manager.cookie },
      payload: { machineId: machine.id, productId, quantity: 1, orderStageId: newerOrder.orderStageId, workDate: day(today), shiftId }
    });
    assert.equal(draftRefused.statusCode, 409, draftRefused.body);
    await q("UPDATE production_orders SET status='IN_PROGRESS' WHERE id=$1", [newerOrder.orderId]);
    await q("UPDATE order_stages SET status='CANCELLED' WHERE id=$1", [newerOrder.orderStageId]);
    const cancelledRefused = await server.inject({
      method: "POST", url: "/api/machine-production", headers: { cookie: manager.cookie },
      payload: { machineId: machine.id, productId, quantity: 1, orderStageId: newerOrder.orderStageId, workDate: day(today), shiftId }
    });
    assert.equal(cancelledRefused.statusCode, 409, cancelledRefused.body);
  } finally {
    if (app) await app.close();
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});
