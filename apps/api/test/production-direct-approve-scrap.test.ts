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

// Scrap sent with the registration itself. An account holding production.direct_approve
// gets the scrap recorded in the same transaction, so the approval deducts it: the
// earning and the stocked quantity both exclude the scrap, the scrap lands in the
// scrap warehouse, and the entry is approved once. An account without the permission
// keeps the PENDING flow and the scrap is still recorded. A registration whose scrap
// cannot be recorded leaves no production entry behind.
test("production registration with scrap: direct approval deducts it before approving", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_direct_approve_scrap_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-direct-approve-scrap-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { productionRoutes }, { productionScrapRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/production/production.routes.js"),
        import("../src/modules/production/production-scrap.routes.js"),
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
    await server.register(productionScrapRoutes);

    const suffix = randomBytes(4).toString("hex");
    const password = "Test-DirectApproveScrap-2026!";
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

    const director = await mkUser("scrap-director-" + suffix);
    await grantPerms(director.id, ["production.create", "production.view", "production.direct_approve"]);
    const plain = await mkUser("scrap-plain-" + suffix);
    await grantPerms(plain.id, ["production.create", "production.view"]);

    const worker = (await apiPool.query("INSERT INTO employees(full_name) VALUES('Scrap Direct Worker') RETURNING id")).rows[0];
    const unit = (await apiPool.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    const rateGroup = (await apiPool.query("INSERT INTO rate_groups(name) VALUES('Scrap rate group') RETURNING id")).rows[0];
    const shift = (await apiPool.query(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('Scrap shift','08:00','16:00',$1) RETURNING id",
      [rateGroup.id]
    )).rows[0];
    const stage = (await apiPool.query("INSERT INTO stages(name) VALUES('Scrap stage') RETURNING id")).rows[0];
    const product = (await apiPool.query(
      "INSERT INTO products(name,product_type,unit_id,track_inventory) VALUES('Scrap direct product','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unit.id]
    )).rows[0];
    const fgWarehouse = (await apiPool.query(
      "SELECT id FROM warehouses WHERE warehouse_type='FINISHED_GOODS' AND is_active=TRUE ORDER BY created_at,id LIMIT 1"
    )).rows[0];
    assert.ok(fgWarehouse, "migrations must create a finished-goods warehouse");
    const fgLocation = (await apiPool.query(
      "INSERT INTO warehouse_locations(warehouse_id,code,name,is_active) VALUES($1,'SCRAP-DIRECT-FG','Scrap direct FG location',TRUE) RETURNING id",
      [fgWarehouse.id]
    )).rows[0];
    const wageType = (await apiPool.query("SELECT id FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    await apiPool.query(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-1,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [product.id, stage.id, rateGroup.id, wageType.id, unit.id, director.id]
    );

    const order = (await apiPool.query(
      "INSERT INTO production_orders(customer_name,order_date,status,created_by) VALUES('Scrap direct order',CURRENT_DATE,'IN_PROGRESS',$1) RETURNING id",
      [director.id]
    )).rows[0];
    const orderStage = (await apiPool.query(
      `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
       VALUES($1,$2,1,'PENDING',$3,50,TRUE) RETURNING id`,
      [order.id, stage.id, product.id]
    )).rows[0];

    const workDate = new Date().toISOString().slice(0, 10);
    const directorCookie = await login("scrap-director-" + suffix);
    const plainCookie = await login("scrap-plain-" + suffix);

    const post = (cookie: string, extra: Record<string, unknown>) => server.inject({
      method: "POST", url: "/api/production", headers: { cookie },
      payload: {
        employeeId: worker.id, orderStageId: orderStage.id, stageId: stage.id, shiftId: shift.id,
        workDate, quantity: 10, allowDuplicate: true, ...extra
      }
    });

    // The server picks the stage's virtual warehouse and its first active location,
    // so read the destination the entry itself was created with.
    let goodDestination: { warehouse_id: string; location_id: string } | null = null;
    const goodStock = async () => {
      assert.ok(goodDestination, "the good-stock destination is known after the first registration");
      const row = (await apiPool!.query(
        "SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3",
        [product.id, goodDestination.warehouse_id, goodDestination.location_id]
      )).rows[0];
      return Number(row?.quantity ?? 0);
    };
    const scrapStock = async () => {
      const row = (await apiPool!.query(
        `SELECT sb.quantity FROM stock_balances sb
           JOIN products p ON p.id=sb.product_id
          WHERE p.product_type='SCRAP' AND p.scrap_source_product_id=$1`,
        [product.id]
      )).rows[0];
      return Number(row?.quantity ?? 0);
    };

    // 1) Holder of production.direct_approve registers 10 with 3 scrap: the entry is
    // approved once, the earning and the ledger credit cover the 7 good units only,
    // 7 land in finished goods and the 3 scrap units land in the scrap warehouse.
    const directRes = await post(directorCookie, { quantity: 10, scrapQuantity: 3, scrapType: "WORKER_SCRAP", scrapNotes: "تالف" });
    assert.equal(directRes.statusCode, 201, directRes.body);
    const directEntry = directRes.json().data as { id: string; status: string; earning_amount: string | number; quantity: string | number };
    assert.equal(directEntry.status, "APPROVED", "direct approval must leave the entry APPROVED");
    assert.equal(Number(directEntry.quantity), 10, "the recorded quantity stays the gross quantity");
    assert.equal(Number(directEntry.earning_amount), 70, "the earning excludes the recorded scrap");

    const directLedger = await apiPool.query(
      "SELECT entry_type,credit_amount FROM employee_earnings_ledger WHERE production_entry_id=$1",
      [directEntry.id]
    );
    assert.equal(directLedger.rowCount, 1, "direct approval writes exactly one ledger credit");
    assert.equal(directLedger.rows[0].entry_type, "PRODUCTION_APPROVAL");
    assert.equal(Number(directLedger.rows[0].credit_amount), 70, "the ledger credit equals the post-scrap earning");

    const scrapRecord = await apiPool.query(
      "SELECT quantity,scrap_type,notes FROM production_scrap_records WHERE production_entry_id=$1",
      [directEntry.id]
    );
    assert.equal(scrapRecord.rowCount, 1, "the scrap sent with the registration is recorded");
    assert.equal(Number(scrapRecord.rows[0].quantity), 3);
    assert.equal(scrapRecord.rows[0].scrap_type, "WORKER_SCRAP");
    assert.equal(scrapRecord.rows[0].notes, "تالف");

    goodDestination = (await apiPool.query(
      "SELECT warehouse_id,location_id FROM production_entries WHERE id=$1",
      [directEntry.id]
    )).rows[0];
    assert.ok(goodDestination);

    assert.equal(await goodStock(), 7, "only the good quantity reaches the finished-goods warehouse");
    assert.equal(await scrapStock(), 3, "the scrap quantity reaches the scrap warehouse");

    const scrapMovement = await apiPool.query(
      `SELECT sm.movement_type FROM stock_movements sm
         JOIN production_scrap_records s ON s.id=sm.reference_id
        WHERE sm.reference_type='PRODUCTION_SCRAP' AND s.production_entry_id=$1`,
      [directEntry.id]
    );
    assert.equal(scrapMovement.rowCount, 1);
    assert.equal(scrapMovement.rows[0].movement_type, "IN", "pre-approval scrap is a receipt into the scrap warehouse, not a post-approval transfer");

    const directStage = await apiPool.query("SELECT completed_quantity FROM order_stages WHERE id=$1", [orderStage.id]);
    assert.equal(Number(directStage.rows[0].completed_quantity), 7, "the order stage advances by the good quantity only");

    const directAudit = await apiPool.query(
      "SELECT action FROM audit_log WHERE entity_type='production_entry' AND entity_id=$1 ORDER BY id",
      [directEntry.id]
    );
    assert.deepEqual(directAudit.rows.map((row: { action: string }) => row.action), ["create", "approve_direct"]);

    // 2) An account without the permission keeps the PENDING flow, and its scrap is
    // still recorded with the registration instead of in a second call.
    const plainRes = await post(plainCookie, { quantity: 5, scrapQuantity: 2, scrapType: "MANUFACTURING_DEFECT" });
    assert.equal(plainRes.statusCode, 201, plainRes.body);
    const plainEntry = plainRes.json().data as { id: string; status: string; earning_amount: string | number };
    assert.equal(plainEntry.status, "PENDING", "an account without the permission keeps the PENDING flow");
    assert.equal(Number(plainEntry.earning_amount), 50, "a pending entry keeps its gross earning until approval");
    const plainLedger = await apiPool.query(
      "SELECT 1 FROM employee_earnings_ledger WHERE production_entry_id=$1",
      [plainEntry.id]
    );
    assert.equal(plainLedger.rowCount, 0, "a pending entry writes no ledger credit");
    const plainScrap = await apiPool.query(
      "SELECT quantity,scrap_type FROM production_scrap_records WHERE production_entry_id=$1",
      [plainEntry.id]
    );
    assert.equal(plainScrap.rowCount, 1, "the scrap is recorded for a pending registration too");
    assert.equal(Number(plainScrap.rows[0].quantity), 2);
    assert.equal(plainScrap.rows[0].scrap_type, "MANUFACTURING_DEFECT");
    assert.equal(await goodStock(), 7, "a pending registration stocks nothing");

    // 3) Without scrap the registration behaves exactly as before.
    const noScrapRes = await post(directorCookie, { quantity: 2 });
    assert.equal(noScrapRes.statusCode, 201, noScrapRes.body);
    const noScrapEntry = noScrapRes.json().data as { id: string; status: string; earning_amount: string | number };
    assert.equal(noScrapEntry.status, "APPROVED");
    assert.equal(Number(noScrapEntry.earning_amount), 20, "without scrap the earning covers the whole quantity");
    const noScrapRecords = await apiPool.query(
      "SELECT 1 FROM production_scrap_records WHERE production_entry_id=$1",
      [noScrapEntry.id]
    );
    assert.equal(noScrapRecords.rowCount, 0, "no scrap row is written when no scrap is sent");
    assert.equal(await goodStock(), 9, "the whole quantity reaches the finished-goods warehouse");

    // 4) A registration whose scrap cannot be recorded leaves nothing behind.
    const entriesBefore = Number((await apiPool.query(
      "SELECT COUNT(*)::int AS total FROM production_entries WHERE employee_id=$1", [worker.id]
    )).rows[0].total);
    const missingType = await post(directorCookie, { quantity: 4, scrapQuantity: 1 });
    assert.equal(missingType.statusCode, 422, missingType.body);
    assert.match(missingType.body, /SCRAP_TYPE_REQUIRED/);

    const exceedingScrap = await post(directorCookie, { quantity: 4, scrapQuantity: 9, scrapType: "WORKER_SCRAP" });
    assert.equal(exceedingScrap.statusCode, 422, exceedingScrap.body);
    assert.match(exceedingScrap.body, /SCRAP_EXCEEDS_PRODUCTION/);

    const entriesAfter = Number((await apiPool.query(
      "SELECT COUNT(*)::int AS total FROM production_entries WHERE employee_id=$1", [worker.id]
    )).rows[0].total);
    assert.equal(entriesAfter, entriesBefore, "a rejected scrap rolls the whole registration back");
    assert.equal(await goodStock(), 9, "a rejected scrap stocks nothing");
    assert.equal(await scrapStock(), 5, "a rejected scrap records no scrap stock");

    // 5) The scrap endpoint keeps working on top of the shared recorder: a later
    // scrap on the pending entry is recorded once and replays on the same key.
    const scrapKey = randomUUID();
    const lateScrap = await server.inject({
      method: "POST", url: "/api/production/scrap", headers: { cookie: plainCookie },
      payload: { productionEntryId: plainEntry.id, scrapType: "WORKER_SCRAP", quantity: 1, notes: null, idempotencyKey: scrapKey }
    });
    assert.equal(lateScrap.statusCode, 201, lateScrap.body);
    assert.equal(await scrapStock(), 6, "a later scrap still lands in the scrap warehouse");
    const lateScrapReplay = await server.inject({
      method: "POST", url: "/api/production/scrap", headers: { cookie: plainCookie },
      payload: { productionEntryId: plainEntry.id, scrapType: "WORKER_SCRAP", quantity: 1, notes: null, idempotencyKey: scrapKey }
    });
    assert.equal(lateScrapReplay.statusCode, 200, lateScrapReplay.body);
    assert.equal(lateScrapReplay.json().data.idempotentReplay, true, "the same key replays instead of recording twice");
    assert.equal(await scrapStock(), 6, "a replayed scrap adds no stock");
    const plainScrapTotal = await apiPool.query(
      "SELECT COUNT(*)::int AS total FROM production_scrap_records WHERE production_entry_id=$1",
      [plainEntry.id]
    );
    assert.equal(Number(plainScrapTotal.rows[0].total), 2, "the pending entry holds both its registration scrap and the later one");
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
