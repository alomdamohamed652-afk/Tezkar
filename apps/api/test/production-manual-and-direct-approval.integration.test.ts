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
 * Manual approval and direct approval on the same worker, the same order and the same money.
 *
 * The point of this test is that both paths run the shared approval service, so an unallocated
 * payment made before the production existed is attached exactly once, and a record is credited
 * exactly once, whichever path approved it.
 */
test("manual and direct approval on the same cycle: one allocation, one credit, matching balances", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_manual_direct_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-manual-direct-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { paymentsRoutes }, { productionRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"), import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/payments/payments.routes.js"),
        import("../src/modules/production/production.routes.js"),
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

    const q = (sql: string, params: any[] = []) => apiPool!.query(sql, params);

    const mkUser = async (label: string, roleCode: string, extraPermission?: string) => {
      const employee = (await q("INSERT INTO employees(full_name) VALUES($1) RETURNING id", [label])).rows[0];
      const username = label.replace(/\W/g, "").toLowerCase() + "-" + randomBytes(3).toString("hex");
      const password = "Test-Manual-Direct-2026!";
      const user = (await q(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword(password), employee.id])).rows[0];
      await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2 ON CONFLICT DO NOTHING", [user.id, roleCode]);
      if (extraPermission) {
        await q(
          "INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code=$2 WHERE r.code=$1 ON CONFLICT DO NOTHING",
          [roleCode, extraPermission]);
      }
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

    const manager = await mkUser("Manual Direct Manager", "manager");
    const leader = await mkUser("Manual Direct Leader", "shift_leader");
    const direct = await mkUser("Manual Direct Director", "manager", "production.direct_approve");

    // Fixtures: one worker, one order stage, one product, one destination.
    const unitId = (await q("SELECT id FROM units LIMIT 1")).rows[0].id;
    const wageType = (await q("SELECT id,code,method FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    const rateGroup = (await q("INSERT INTO rate_groups(name) VALUES('Manual direct rate group') RETURNING id")).rows[0];
    const shiftId = (await q(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('Manual direct shift','08:00','16:00',$1) RETURNING id",
      [rateGroup.id])).rows[0].id;
    const stageId = (await q("INSERT INTO stages(code,name) VALUES('MD-STAGE','manual direct stage') RETURNING id")).rows[0].id;
    const productId = (await q(
      "INSERT INTO products(code,name,product_type,unit_id,track_inventory) VALUES('MD-PROD','manual direct product','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unitId])).rows[0].id;
    await q(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-1,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [productId, stageId, rateGroup.id, wageType.id, unitId, manager.userId]);
    const warehouse = (await q("INSERT INTO warehouses(name) VALUES('Manual Direct Warehouse') RETURNING id")).rows[0];
    await q(
      "INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'MD-LOC','manual direct location')",
      [warehouse.id]);
    const worker = (await q("INSERT INTO employees(full_name) VALUES('Manual Direct Worker') RETURNING id")).rows[0];
    const order = (await q("INSERT INTO production_orders(created_by,status) VALUES($1,'IN_PROGRESS') RETURNING id", [manager.userId])).rows[0];
    const orderStage = (await q(
      `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
       VALUES($1,$2,1,'IN_PROGRESS',$3,50,TRUE) RETURNING id`,
      [order.id, stageId, productId])).rows[0];
    const workDate = new Date().toISOString().slice(0, 10);

    // Money already paid to the worker before this production existed.
    await q(
      "INSERT INTO cash_custody_transactions(employee_id,direction,amount,description,created_by) VALUES($1,'IN',20000,'manual direct custody',$2)",
      [manager.employeeId, manager.userId]);
    const settlement = await server.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: manager.cookie },
      payload: {
        employeeId: worker.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
        cashCustodyEmployeeId: manager.employeeId, orderId: null, orderStageId: null,
        idempotencyKey: randomUUID(), amount: 300, method: "CASH", transferReference: null,
        advanceRepaymentAmount: 0, allowOverpayment: true, overpaymentMode: "CARRY_NEGATIVE",
        notes: "paid before the production existed"
      }
    });
    assert.ok([200, 201].includes(settlement.statusCode), settlement.body);
    const paymentId = settlement.json().data.payment.id as string;

    // The rate is 10 per piece, so the quantity decides the earning: 20 pieces = 200, 40 = 400.
    const register = (cookie: string, quantity: number) => server.inject({
      method: "POST", url: "/api/production", headers: { cookie },
      payload: {
        employeeId: worker.id, orderStageId: orderStage.id, stageId, shiftId,
        workDate, quantity, allowDuplicate: true
      }
    });

    // 1) Direct path: the holder registers and the entry is approved in the same transaction.
    const directRes = await register(direct.cookie, 20);
    assert.equal(directRes.statusCode, 201, directRes.body);
    const directEntry = directRes.json().data as { id: string; status: string; earning_amount: string | number };
    assert.equal(directEntry.status, "APPROVED", "direct approval must leave the entry APPROVED");
    near(directEntry.earning_amount, 200, "direct entry earns 20 pieces at the stage rate");

    // 2) Manual path: a different account registers, the manager approves it later.
    const manualRes = await register(leader.cookie, 40);
    assert.equal(manualRes.statusCode, 201, manualRes.body);
    const manualEntry = manualRes.json().data as { id: string; status: string };
    assert.equal(manualEntry.status, "PENDING", "without the permission the entry stays pending");
    const approved = await server.inject({
      method: "POST", url: `/api/production/${manualEntry.id}/approve`, headers: { cookie: manager.cookie }, payload: {}
    });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().data.status, "APPROVED");

    // 3) The unallocated payment is attached exactly once: one allocation per entry, and the two
    // together never exceed the 300 that was actually paid.
    const allocationAudits = (await q(
      `SELECT metadata FROM audit_log
        WHERE action='allocate_unallocated_worker_payment' AND entity_id=$1
        ORDER BY occurred_at`, [paymentId])).rows;
    const allocatedTo = (entryId: string) => allocationAudits
      .filter(row => row.metadata?.productionEntryId === entryId)
      .map(row => Number(row.metadata?.allocatedAmount ?? 0));
    const directAllocated = allocatedTo(directEntry.id);
    const manualAllocated = allocatedTo(manualEntry.id);
    assert.equal(directAllocated.length, 1, "the direct entry is allocated once");
    assert.equal(manualAllocated.length, 1, "the manual entry is allocated once");
    near(directAllocated[0], 200, "the direct entry takes what it needs from the earlier payment");
    near(manualAllocated[0], 100, "the manual entry takes the rest");
    const allocatedTotal = allocationAudits.reduce((sum, row) => sum + Number(row.metadata?.allocatedAmount ?? 0), 0);
    near(allocatedTotal, 300, "the allocations never exceed the money that was paid");
    for (const audit of allocationAudits) {
      assert.equal(audit.metadata.trigger, "production_approval", "both allocations come from the approval path");
    }

    // What the worker sees: the partly paid record reads partial with the right numbers, and the
    // fully paid one either drops out of the unpaid list or reads paid with nothing remaining.
    const unpaidAfterBoth = await server.inject({
      method: "GET", url: `/api/worker-payments/unpaid-production?employeeId=${worker.id}`, headers: { cookie: manager.cookie }
    });
    assert.equal(unpaidAfterBoth.statusCode, 200, unpaidAfterBoth.body);
    const paidRows = unpaidAfterBoth.json().data as Array<{ id?: string; production_entry_id?: string; payment_status: string; paid_amount: number; remaining_amount: number }>;
    const keyOf = (row: { id?: string; production_entry_id?: string }) => String(row.production_entry_id ?? row.id ?? "");
    const manualPaid = paidRows.find(row => keyOf(row) === manualEntry.id);
    assert.ok(manualPaid, "the partly paid entry stays in the unpaid list");
    assert.equal(manualPaid!.payment_status, "PARTIAL");
    near(manualPaid!.paid_amount, 100, "it reads 100 paid");
    near(manualPaid!.remaining_amount, 300, "with 300 still owed");
    const directPaid = paidRows.find(row => keyOf(row) === directEntry.id);
    if (directPaid) {
      assert.equal(directPaid.payment_status, "PAID");
      near(directPaid.remaining_amount, 0, "a fully paid record has nothing left");
    }

    // 4) One ledger credit per entry, equal to its earning: no double counting.
    for (const [entryId, expected] of [[directEntry.id, 200], [manualEntry.id, 400]] as Array<[string, number]>) {
      const ledger = (await q(
        "SELECT entry_type, credit_amount FROM employee_earnings_ledger WHERE production_entry_id=$1", [entryId])).rows;
      assert.equal(ledger.length, 1, "exactly one ledger row per approved entry");
      assert.equal(ledger[0].entry_type, "PRODUCTION_APPROVAL");
      near(ledger[0].credit_amount, expected, "the credit equals the entry's earning");
    }
    const workerLedger = (await q(
      "SELECT COALESCE(SUM(credit_amount),0) AS credit FROM employee_earnings_ledger WHERE employee_id=$1", [worker.id])).rows[0];
    near(workerLedger.credit, 600, "total credited is the two entries only");

    // 5) Stock: one receipt per approved entry, nothing from the pending path twice.
    const stock = (await q(
      `SELECT COALESCE(SUM(quantity),0) AS quantity, COUNT(*)::int AS rows
         FROM stock_movements WHERE reference_type='PRODUCTION' AND product_id=$1`,
      [productId])).rows[0];
    assert.equal(stock.rows, 2, "one stock receipt per approved entry");
    near(stock.quantity, 60, "60 pieces received: 20 from the direct entry and 40 from the manual one");

    // 6) The order stage advanced once per entry.
    const stageRow = (await q("SELECT completed_quantity FROM order_stages WHERE id=$1", [orderStage.id])).rows[0];
    near(stageRow.completed_quantity, 60, "the stage counts both approved entries once");

    // 7) What the worker still sees as unpaid matches the arithmetic: 600 earned - 300 paid.
    const unpaid = await server.inject({
      method: "GET", url: `/api/worker-payments/unpaid-production?employeeId=${worker.id}`, headers: { cookie: manager.cookie }
    });
    assert.equal(unpaid.statusCode, 200, unpaid.body);
    const rows = unpaid.json().data as Array<{ payment_status: string; paid_amount: number; remaining_amount: number }>;
    const paidTotal = rows.reduce((sum, row) => sum + Number(row.paid_amount ?? 0), 0);
    const remainingTotal = rows.reduce((sum, row) => sum + Number(row.remaining_amount ?? 0), 0);
    near(paidTotal, 300, "the worker reads 300 as paid");
    near(remainingTotal, 300, "and 300 still owed");

    // 8) Idempotent: approving an approved entry again changes nothing.
    const again = await server.inject({
      method: "POST", url: `/api/production/${directEntry.id}/approve`, headers: { cookie: manager.cookie }, payload: {}
    });
    assert.ok(again.statusCode >= 400, "an approved entry cannot be approved twice");
    const auditsAfter = (await q(
      `SELECT COUNT(*)::int AS rows, COALESCE(SUM((metadata->>'allocatedAmount')::numeric),0) AS total
         FROM audit_log WHERE action='allocate_unallocated_worker_payment' AND entity_id=$1`, [paymentId])).rows[0];
    assert.equal(auditsAfter.rows, allocationAudits.length, "the second approval attempt allocates nothing new");
    near(auditsAfter.total, 300, "and does not change the allocated total");
    const ledgerAfter = (await q(
      "SELECT COUNT(*)::int AS rows FROM employee_earnings_ledger WHERE production_entry_id IN ($1,$2)",
      [directEntry.id, manualEntry.id])).rows[0];
    assert.equal(ledgerAfter.rows, 2, "no extra ledger credit after the repeated approval");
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
