import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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

// Direct approval: an account holding production.direct_approve registers worker
// production and the entry is approved inside the same transaction — status
// APPROVED, one PRODUCTION_APPROVAL ledger credit, a finished-goods receipt and
// the order stage's completed quantity advanced. An account without the
// permission keeps the normal PENDING flow, and approving a record that is not
// PENDING stays rejected for everyone.
test("production direct approve: permission approves on registration, everyone else stays pending", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_direct_approve_" + randomBytes(6).toString("hex");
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
      cwd: apiDir,
      env: { ...process.env, DATABASE_URL: target.toString() },
      encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-direct-approve-session-secret-long";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { productionRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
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
    await server.register(productionRoutes);

    // The migration must ship the permission and must not grant it to any role:
    // granting it by default would auto-approve production for every account in
    // that role without the user deciding it.
    const seededPermission = await apiPool.query("SELECT id FROM permissions WHERE code='production.direct_approve'");
    assert.equal(seededPermission.rowCount, 1, "migration seeds production.direct_approve");
    const seededGrants = await apiPool.query(
      `SELECT r.code FROM role_permissions rp
         JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id
        WHERE p.code='production.direct_approve'`
    );
    assert.equal(seededGrants.rowCount, 0, "the permission is seeded without being granted to any role");

    const suffix = randomBytes(4).toString("hex");
    const password = "Test-DirectApprove-2026!";
    const mkUser = async (username: string) => (await apiPool!.query(
      "INSERT INTO users(username,password_hash,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,TRUE,FALSE,FALSE) RETURNING id",
      [username, hashPassword(password)]
    )).rows[0];
    const grantPerms = async (userId: string, codes: string[]) => {
      const role = (await apiPool!.query(
        "INSERT INTO roles(code,name) VALUES($1,$2) RETURNING id",
        ["r_" + randomBytes(4).toString("hex"), "test role"]
      )).rows[0];
      await apiPool!.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)", [userId, role.id]);
      for (const code of codes) {
        await apiPool!.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2", [role.id, code]);
      }
    };
    const login = async (username: string) => {
      const res = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
      assert.equal(res.statusCode, 200, res.body);
      const setCookie = res.headers["set-cookie"];
      assert.ok(setCookie);
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    };

    const director = await mkUser("director-" + suffix);
    await grantPerms(director.id, ["production.create", "production.view", "production.edit", "production.direct_approve"]);
    const plain = await mkUser("plain-" + suffix);
    await grantPerms(plain.id, ["production.create", "production.view"]);
    const approver = await mkUser("approver-" + suffix);
    await grantPerms(approver.id, ["production.approve", "production.view"]);

    const worker = (await apiPool.query("INSERT INTO employees(full_name) VALUES('Direct Approve Worker') RETURNING id")).rows[0];
    const unit = (await apiPool.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    const rateGroup = (await apiPool.query("INSERT INTO rate_groups(name) VALUES('Direct approve rate group') RETURNING id")).rows[0];
    const shift = (await apiPool.query(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('Direct approve shift','08:00','16:00',$1) RETURNING id",
      [rateGroup.id]
    )).rows[0];
    const stage = (await apiPool.query("INSERT INTO stages(name) VALUES('Direct approve stage') RETURNING id")).rows[0];
    const product = (await apiPool.query(
      "INSERT INTO products(name,product_type,unit_id,track_inventory) VALUES('Direct approve product','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unit.id]
    )).rows[0];
    const fgWarehouse = (await apiPool.query(
      "SELECT id FROM warehouses WHERE warehouse_type='FINISHED_GOODS' AND is_active=TRUE ORDER BY created_at,id LIMIT 1"
    )).rows[0];
    assert.ok(fgWarehouse, "migrations must create a finished-goods warehouse");
    const fgLocation = (await apiPool.query(
      "INSERT INTO warehouse_locations(warehouse_id,code,name,is_active) VALUES($1,'DIRECT-APPROVE-FG','Direct approve FG location',TRUE) RETURNING id",
      [fgWarehouse.id]
    )).rows[0];
    const wageType = (await apiPool.query("SELECT id,code,method FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    await apiPool.query(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-1,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [product.id, stage.id, rateGroup.id, wageType.id, unit.id, director.id]
    );

    const order = (await apiPool.query(
      "INSERT INTO production_orders(customer_name,order_date,status,created_by) VALUES('Direct approve order',CURRENT_DATE,'IN_PROGRESS',$1) RETURNING id",
      [director.id]
    )).rows[0];
    const orderStage = (await apiPool.query(
      `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
       VALUES($1,$2,1,'PENDING',$3,50,TRUE) RETURNING id`,
      [order.id, stage.id, product.id]
    )).rows[0];

    const workDate = new Date().toISOString().slice(0, 10);
    const directorCookie = await login("director-" + suffix);
    const plainCookie = await login("plain-" + suffix);
    const approverCookie = await login("approver-" + suffix);

    const post = (cookie: string, extra: Record<string, unknown>) => server.inject({
      method: "POST", url: "/api/production", headers: { cookie },
      payload: {
        employeeId: worker.id, orderStageId: orderStage.id, stageId: stage.id, shiftId: shift.id,
        workDate, quantity: 10, allowDuplicate: true, ...extra
      }
    });

    // 1) Holder of production.direct_approve: the entry is approved immediately.
    const directRes = await post(directorCookie, { quantity: 10 });
    assert.equal(directRes.statusCode, 201, directRes.body);
    const directEntry = directRes.json().data as { id: string; status: string; earning_amount: string | number };
    assert.equal(directEntry.status, "APPROVED", "direct approval must leave the entry APPROVED");
    assert.equal(Number(directEntry.earning_amount), 100);

    const directLedger = await apiPool.query(
      "SELECT entry_type,credit_amount FROM employee_earnings_ledger WHERE production_entry_id=$1",
      [directEntry.id]
    );
    assert.equal(directLedger.rowCount, 1, "direct approval writes exactly one ledger credit");
    assert.equal(directLedger.rows[0].entry_type, "PRODUCTION_APPROVAL");
    assert.equal(Number(directLedger.rows[0].credit_amount), 100);

    const directEntryRow = (await apiPool.query(
      "SELECT warehouse_id,location_id FROM production_entries WHERE id=$1",
      [directEntry.id]
    )).rows[0];
    const directStock = await apiPool.query(
      "SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3",
      [product.id, directEntryRow.warehouse_id, directEntryRow.location_id]
    );
    assert.equal(Number(directStock.rows[0]?.quantity ?? 0), 10, "direct approval receipts the good quantity into the warehouse");

    const directStage = await apiPool.query("SELECT completed_quantity,status FROM order_stages WHERE id=$1", [orderStage.id]);
    assert.equal(Number(directStage.rows[0].completed_quantity), 10, "direct approval advances the order stage quantity");
    assert.equal(directStage.rows[0].status, "IN_PROGRESS");

    const directAudit = await apiPool.query(
      "SELECT action FROM audit_log WHERE entity_type='production_entry' AND entity_id=$1 ORDER BY id",
      [directEntry.id]
    );
    assert.deepEqual(directAudit.rows.map((row: { action: string }) => row.action), ["create", "approve_direct"]);

    // 2) Without the permission the record waits for approval as before.
    const plainRes = await post(plainCookie, { quantity: 4 });
    assert.equal(plainRes.statusCode, 201, plainRes.body);
    const plainEntry = plainRes.json().data as { id: string; status: string };
    assert.equal(plainEntry.status, "PENDING", "an account without the permission keeps the PENDING flow");
    const plainLedger = await apiPool.query(
      "SELECT 1 FROM employee_earnings_ledger WHERE production_entry_id=$1",
      [plainEntry.id]
    );
    assert.equal(plainLedger.rowCount, 0, "a pending entry writes no ledger credit");

    // 3) Approving a record that is not PENDING stays rejected.
    const reapprove = await server.inject({
      method: "POST", url: "/api/production/" + directEntry.id + "/approve", headers: { cookie: approverCookie }
    });
    assert.equal(reapprove.statusCode, 409, reapprove.body);
    assert.match(reapprove.body, /INVALID_STATUS/);

    // The normal approval path still works for the pending entry, then rejects a second attempt.
    const approvePending = await server.inject({
      method: "POST", url: "/api/production/" + plainEntry.id + "/approve", headers: { cookie: approverCookie }
    });
    assert.equal(approvePending.statusCode, 200, approvePending.body);
    assert.equal(approvePending.json().data.status, "APPROVED");
    const approveTwice = await server.inject({
      method: "POST", url: "/api/production/" + plainEntry.id + "/approve", headers: { cookie: approverCookie }
    });
    assert.equal(approveTwice.statusCode, 409, approveTwice.body);
    assert.match(approveTwice.body, /INVALID_STATUS/);

    // 4) The direct-approval path never skips the approved-record edit guard.
    const editApproved = await server.inject({
      method: "PATCH", url: "/api/production/" + directEntry.id, headers: { cookie: directorCookie },
      payload: { employeeId: worker.id, stageId: stage.id, shiftId: shift.id, workDate, quantity: 12 }
    });
    assert.equal(editApproved.statusCode, 403, editApproved.body);
    assert.match(editApproved.body, /PRODUCTION_EDIT_LOCKED/);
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
