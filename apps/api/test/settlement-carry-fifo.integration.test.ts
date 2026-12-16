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
test("a carried settlement is withdrawn from later production oldest first, exactly once", {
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

    const mkUser = async (label: string, roleCode: string) => {
      const employee = (await q("INSERT INTO employees(full_name) VALUES($1) RETURNING id", [label])).rows[0];
      const username = label.replace(/\W/g, "").toLowerCase() + "-" + randomBytes(3).toString("hex");
      const password = "Test-Carry-Fifo-2026!";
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

    // 2) New production arrives afterwards. The newer record is approved first on purpose, so an
    //    allocation that follows approval order instead of work date would show up here.
    const newerEntry = await registerAndApprove(newerOrder.orderStageId, day(today), 20);   // 200
    const olderEntry = await registerAndApprove(olderOrder.orderStageId, day(yesterday), 20); // 200

    // The money can be attached as a settlement allocation or an order allocation depending on how
    // it was paid out, so both tables are read; what matters is the total per production record.
    // An allocation that was moved is kept in the books with a reversal against it, so the standing
    // amount of a record is its allocations minus the reversals written for them.
    const allocations = (await q(
      `SELECT production_entry_id, SUM(amount) AS amount FROM (
         SELECT production_entry_id, amount FROM worker_payment_order_allocations WHERE worker_payment_id = $1
         UNION ALL
         SELECT production_entry_id, -amount FROM worker_payment_allocation_reversals
          WHERE worker_payment_id = $1 AND allocation_source = 'WORKER_PAYMENT_ORDER'
         UNION ALL
         SELECT a.production_entry_id, a.amount
           FROM employee_earnings_settlement_allocations a
           JOIN employee_earnings_settlements s ON s.id = a.settlement_id
          WHERE s.employee_id = $2
         UNION ALL
         SELECT r.production_entry_id, -r.amount
           FROM worker_payment_allocation_reversals r
           JOIN employee_earnings_settlements s ON s.worker_payment_id = r.worker_payment_id
          WHERE s.employee_id = $2 AND r.allocation_source = 'EMPLOYEE_EARNINGS_SETTLEMENT'
       ) standing
       GROUP BY production_entry_id
      HAVING ABS(SUM(amount)) > 0.009`,
      [paymentId, worker.id])).rows;
    const byEntry = new Map(allocations.map(row => [String(row.production_entry_id), Number(row.amount)]));
    const allocatedTotal = allocations.reduce((sum, row) => sum + Number(row.amount), 0);
    near(allocatedTotal, 300, "the carried 300 is withdrawn once, in total");
    near(byEntry.get(olderEntry), 200, "the older work is covered first (FIFO by work date)");
    near(byEntry.get(newerEntry), 100, "the newer work takes what is left");
    assert.equal(allocations.filter(row => String(row.production_entry_id) === olderEntry).length, 1, "no record is allocated twice");
    const reversals = (await q(
      "SELECT COALESCE(SUM(amount),0) AS total FROM worker_payment_allocation_reversals WHERE worker_payment_id = $1",
      [paymentId])).rows[0];
    near(reversals.total, 200, "the newer record's first placement is reversed, not silently moved");
    const settlementRow = (await q(
      "SELECT gross_amount, cash_paid_amount FROM employee_earnings_settlements WHERE worker_payment_id = $1",
      [paymentId])).rows[0];
    near(settlementRow.gross_amount, 300, "the closed settlement amount is untouched");
    near(settlementRow.cash_paid_amount, 300, "the closed settlement cash amount is untouched");

    const unpaid = await server.inject({
      method: "GET", url: `/api/worker-payments/unpaid-production?employeeId=${worker.id}`, headers: { cookie: manager.cookie }
    });
    assert.equal(unpaid.statusCode, 200, unpaid.body);
    const rows = unpaid.json().data as Array<{ id?: string; production_entry_id?: string; payment_status: string; paid_amount: number; remaining_amount: number }>;
    const keyOf = (row: { id?: string; production_entry_id?: string }) => String(row.production_entry_id ?? row.id ?? "");
    const newerRow = rows.find(row => keyOf(row) === newerEntry);
    assert.ok(newerRow, "the partly covered record is still listed as unpaid");
    assert.equal(newerRow!.payment_status, "PARTIAL");
    near(newerRow!.paid_amount, 100, "the newer record reads 100 paid by the earlier settlement");
    near(newerRow!.remaining_amount, 100, "and 100 still owed");
    const olderRow = rows.find(row => keyOf(row) === olderEntry);
    if (olderRow) near(olderRow.remaining_amount, 0, "the older record has nothing left");

    // 3) The books: 400 earned, 300 paid, so the worker's balance is 100, not a double deduction.
    const ledger = (await q(
      "SELECT entry_type, COALESCE(SUM(credit_amount),0) AS credit, COALESCE(SUM(debit_amount),0) AS debit FROM employee_earnings_ledger WHERE employee_id=$1 GROUP BY entry_type",
      [worker.id])).rows;
    const credited = ledger.reduce((sum, row) => sum + Number(row.credit), 0);
    const debited = ledger.reduce((sum, row) => sum + Number(row.debit), 0);
    near(credited, 400, "two approved records credit 400");
    near(debited, 300, "the carried settlement debits 300 once");
    near(credited - debited, 100, "the worker is owed 100, so nothing was counted twice");

    // The withdrawal is written down each time it happens, and a rebalance writes down what it took
    // back, so the trail nets to the amount that is actually attached to production.
    const audits = (await q(
      "SELECT metadata->>'allocatedAmount' AS allocated FROM audit_log WHERE action='allocate_unallocated_worker_payment' AND entity_id=$1",
      [paymentId])).rows;
    const rebalances = (await q(
      "SELECT metadata->>'reversedAmount' AS reversed FROM audit_log WHERE action='rebalance_worker_payment_allocations' AND entity_id=$1",
      [paymentId])).rows;
    const auditNet = audits.reduce((sum, row) => sum + Number(row.allocated ?? 0), 0)
      - rebalances.reduce((sum, row) => sum + Number(row.reversed ?? 0), 0);
    near(auditNet, 300, "the audit trail nets to the withdrawn amount");

    // 3b) A closed settlement that has nothing to do with a carried debt must not move at all.
    const otherWorker = (await q("INSERT INTO employees(full_name) VALUES('Carry Fifo Settled Worker') RETURNING id")).rows[0];
    const otherOrder = await mkOrderStage("settled", 100);
    const settledEntry = await registerAndApproveFor(otherWorker.id, otherOrder.orderStageId, day(yesterday), 20); // 200 earned
    const exactSettlement = await server.inject({
      method: "POST", url: "/api/worker-payments/direct", headers: { cookie: manager.cookie },
      payload: {
        employeeId: otherWorker.id, settlementSource: "CURRENT_CUSTODY", settlementMode: "ALL_DUES",
        cashCustodyEmployeeId: manager.employeeId, orderId: null, orderStageId: null,
        idempotencyKey: randomUUID(), amount: 200, method: "CASH", transferReference: null,
        advanceRepaymentAmount: 0, allowOverpayment: false,
        notes: "closed settlement with no carried difference"
      }
    });
    assert.ok([200, 201].includes(exactSettlement.statusCode), exactSettlement.body);
    const closedPaymentId = exactSettlement.json().data.payment.id as string;
    const closedBefore = (await q(
      `SELECT s.gross_amount, s.cash_paid_amount,
              COALESCE((SELECT SUM(a.amount) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=s.id),0) AS allocated
         FROM employee_earnings_settlements s WHERE s.worker_payment_id=$1`,
      [closedPaymentId])).rows[0];
    near(closedBefore.allocated, 200, "the closed settlement was fully allocated to the production it paid for");

    // New production arrives for that worker afterwards: nothing may be taken from the closed settlement.
    const laterOrder = await mkOrderStage("settled later", 100);
    await registerAndApproveFor(otherWorker.id, laterOrder.orderStageId, day(today), 20);
    const closedAfter = (await q(
      `SELECT s.gross_amount, s.cash_paid_amount,
              COALESCE((SELECT SUM(a.amount) FROM employee_earnings_settlement_allocations a WHERE a.settlement_id=s.id),0) AS allocated
         FROM employee_earnings_settlements s WHERE s.worker_payment_id=$1`,
      [closedPaymentId])).rows[0];
    near(closedAfter.gross_amount, Number(closedBefore.gross_amount), "the closed settlement amount is unchanged");
    near(closedAfter.cash_paid_amount, Number(closedBefore.cash_paid_amount), "the closed settlement cash is unchanged");
    near(closedAfter.allocated, Number(closedBefore.allocated), "its allocation is unchanged");
    const closedReversals = (await q(
      "SELECT COUNT(*)::int AS count FROM worker_payment_allocation_reversals WHERE worker_payment_id=$1",
      [closedPaymentId])).rows[0];
    assert.equal(closedReversals.count, 0, "no reversal was written against the unrelated closed settlement");
    const laterAllocations = (await q(
      "SELECT COUNT(*)::int AS count FROM employee_earnings_settlement_allocations a JOIN employee_earnings_settlements s ON s.id=a.settlement_id WHERE s.worker_payment_id=$1",
      [closedPaymentId])).rows[0];
    assert.equal(laterAllocations.count, 1, "the later production was not paid from the closed settlement");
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
