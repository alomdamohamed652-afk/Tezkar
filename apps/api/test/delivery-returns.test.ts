import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("delivery and receipt returns: raise, approve, restock, scrap, supplier, guards, permissions, report", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  const url = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "must be a local disposable server");
  const name = "tezkar_returns_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  try { await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl);
  target.pathname = "/" + name;

  let app: import("fastify").FastifyInstance | undefined;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-returns-session-secret-0123456789";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { receiptRoutes }, { stockReturnRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/warehouse/receipts.routes.js"), import("../src/modules/warehouse/returns.routes.js"),
      import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")
    ]);
    apiPool = poolModule.pool;
    const db = apiPool;
    app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(receiptRoutes);
    await app.register(stockReturnRoutes);

    const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

    async function makeUser(username: string, role: string) {
      const employee = (await q("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [username]))[0];
      const user = (await q(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword("Test-Password-2026!"), employee.id]
      ))[0];
      await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const login = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(login.statusCode, 200, login.body);
      const header = login.headers["set-cookie"];
      return { userId: user.id as string, employeeId: employee.id as string, cookie: (Array.isArray(header) ? header[0] : header as string).split(";")[0]! };
    }

    const manager = await makeUser("retmgr", "manager");
    const staff = await makeUser("retstaff", "warehouse_staff");

    const call = (method: "GET" | "POST", urlPath: string, cookie: string, payload?: object) =>
      app!.inject({ method, url: urlPath, headers: { cookie }, payload });

    const unit = (await q("INSERT INTO units(code,name) VALUES('TSTU','وحدة اختبار') RETURNING id"))[0];
    const product = (await q("INSERT INTO products(name,product_type,unit_id,track_inventory,is_active) VALUES('صنف مرتجع','FINISHED_GOOD',$1,TRUE,TRUE) RETURNING id", [unit.id]))[0];
    const replacement = (await q("INSERT INTO products(name,product_type,unit_id,track_inventory,is_active) VALUES('صنف بديل','FINISHED_GOOD',$1,TRUE,TRUE) RETURNING id", [unit.id]))[0];
    const warehouse = (await q("INSERT INTO warehouses(name) VALUES('مخزن التسليم') RETURNING id"))[0];
    const location = (await q("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'A','مكان أ') RETURNING id", [warehouse.id]))[0];
    const scrapWarehouse = (await q("INSERT INTO warehouses(name) VALUES('مخزن الهالك') RETURNING id"))[0];
    const scrapLocation = (await q("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'S','مكان الهالك') RETURNING id", [scrapWarehouse.id]))[0];

    const balance = async (warehouseId: string, productId: string) => {
      const row = await q("SELECT quantity,inventory_value FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3", [productId, warehouseId, locationIdOf(warehouseId)]);
      return { quantity: Number(row[0]?.quantity ?? 0), value: Number(row[0]?.inventory_value ?? 0) };
    };
    const locationIdOf = (warehouseId: string) => (warehouseId === warehouse.id ? location.id : scrapLocation.id);

    // Stock in through the real receipt endpoint: 100 at 10, so the lots carry a real cost.
    const receipt = await call("POST", "/api/warehouse/receipts", manager.cookie, {
      source: "مورد اختبار",
      lines: [{ productId: product.id, warehouseId: warehouse.id, locationId: location.id, quantity: 100, unitCost: 10 }]
    });
    assert.equal(receipt.statusCode, 201, receipt.body);
    const receiptId = JSON.parse(receipt.body).data.id;
    assert.equal((await balance(warehouse.id, product.id)).quantity, 100);

    // A released delivery note of 40, with the stock already gone the way a release takes it.
    const note = (await q(
      "INSERT INTO delivery_permissions(destination,status,created_by) VALUES('عميل اختبار','RELEASED',$1) RETURNING id", [manager.userId]
    ))[0];
    await q(
      "INSERT INTO delivery_permission_lines(delivery_permission_id,product_id,warehouse_id,location_id,quantity,unit_id) VALUES($1,$2,$3,$4,40,$5)",
      [note.id, product.id, warehouse.id, location.id, unit.id]
    );
    const lot = (await q("SELECT id FROM inventory_lots WHERE product_id=$1 ORDER BY created_at LIMIT 1", [product.id]))[0];
    await q("UPDATE inventory_lots SET remaining_quantity=remaining_quantity-40 WHERE id=$1", [lot.id]);
    await q("UPDATE stock_balances SET quantity=quantity-40,inventory_value=inventory_value-400 WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3", [product.id, warehouse.id, location.id]);
    const outMovement = (await q(
      `INSERT INTO stock_movements(movement_type,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,total_cost,reference_type,reference_id,created_by)
       VALUES('OUT',$1,$2,$3,40,$4,10,400,'DELIVERY',$5,$6) RETURNING id`,
      [product.id, warehouse.id, location.id, unit.id, note.id, manager.userId]
    ))[0];
    await q("INSERT INTO stock_movement_lots(movement_id,lot_id,quantity,unit_cost,total_cost) VALUES($1,$2,40,10,400)", [outMovement.id, lot.id]);
    assert.equal((await balance(warehouse.id, product.id)).quantity, 60);

    // ---- raise, then approve: the stock comes back at the cost it left with ----
    const raised = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "QUALITY", reasonNote: "الجودة أقل من المطلوب",
      lines: [{ productId: product.id, quantity: 10, disposition: "RESTOCK" }]
    });
    assert.equal(raised.statusCode, 201, raised.body);
    const returnId = JSON.parse(raised.body).data.id;
    assert.equal(JSON.parse(raised.body).data.status, "PENDING");
    // Raising alone moves nothing.
    assert.equal((await balance(warehouse.id, product.id)).quantity, 60);

    // Warehouse staff may raise but not approve.
    const staffApprove = await call("POST", `/api/stock-returns/${returnId}/approve`, staff.cookie, {});
    assert.equal(staffApprove.statusCode, 403, staffApprove.body);

    const approved = await call("POST", `/api/stock-returns/${returnId}/approve`, manager.cookie, { note: "تم الفحص" });
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(JSON.parse(approved.body).data.status, "APPROVED");
    const afterRestock = await balance(warehouse.id, product.id);
    assert.equal(afterRestock.quantity, 70);
    assert.equal(afterRestock.value, 700, "the returned stock carries the cost it left with");
    const returnIn = await q("SELECT * FROM stock_movements WHERE reference_type='STOCK_RETURN' AND reference_id=$1 AND movement_type='RETURN'", [returnId]);
    assert.equal(returnIn.length, 1);
    assert.equal(Number(returnIn[0].quantity), 10);

    // ---- a damaged return goes to the scrap warehouse, not back to stock ----
    const scrapReturn = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "DAMAGED",
      lines: [{ productId: product.id, quantity: 5, disposition: "SCRAP", scrapWarehouseId: scrapWarehouse.id, scrapLocationId: scrapLocation.id }]
    });
    assert.equal(scrapReturn.statusCode, 201, scrapReturn.body);
    const scrapId = JSON.parse(scrapReturn.body).data.id;
    assert.equal((await call("POST", `/api/stock-returns/${scrapId}/approve`, manager.cookie, {})).statusCode, 200);
    assert.equal((await balance(warehouse.id, product.id)).quantity, 65);
    assert.equal((await balance(scrapWarehouse.id, product.id)).quantity, 5);
    const scrapIn = await q("SELECT 1 FROM stock_movements WHERE reference_type='STOCK_RETURN' AND reference_id=$1 AND movement_type='TRANSFER_IN'", [scrapId]);
    assert.equal(scrapIn.length, 1, "the scrap warehouse received its own movement");

    // ---- a pending return reserves its quantity: 40 delivered, 15 returned, 10 pending ----
    const pending = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "WRONG_ITEM",
      lines: [{ productId: product.id, quantity: 10, disposition: "RESTOCK" }]
    });
    assert.equal(pending.statusCode, 201, pending.body);
    const tooMany = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "QUALITY",
      lines: [{ productId: product.id, quantity: 16, disposition: "RESTOCK" }]
    });
    assert.equal(tooMany.statusCode, 409, tooMany.body);
    assert.equal(JSON.parse(tooMany.body).error.code, "RETURN_EXCEEDS_NOTE");

    // ---- an exchange: the returned item leaves and the replacement enters ----
    const exchange = await call("POST", "/api/stock-returns", manager.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "WRONG_ITEM",
      lines: [{
        productId: product.id, quantity: 1, disposition: "SCRAP",
        scrapWarehouseId: scrapWarehouse.id, scrapLocationId: scrapLocation.id,
        replacementProductId: replacement.id, replacementQuantity: 1,
        replacementWarehouseId: warehouse.id, replacementLocationId: location.id
      }]
    });
    assert.equal(exchange.statusCode, 201, exchange.body);
    const exchangeId = JSON.parse(exchange.body).data.id;
    // The manager raised it, so he cannot approve it himself.
    const selfApprove = await call("POST", `/api/stock-returns/${exchangeId}/approve`, manager.cookie, {});
    assert.equal(selfApprove.statusCode, 403, selfApprove.body);
    assert.equal(JSON.parse(selfApprove.body).error.code, "RETURN_SELF_APPROVAL");
    // Nobody else in this fixture may approve, so it stays pending: the exchange moves nothing yet.
    const replacementBalance = await q("SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3", [replacement.id, warehouse.id, location.id]);
    assert.equal(Number(replacementBalance[0]?.quantity ?? 0), 0);

    // ---- receipt side: a return goes back out to the supplier ----
    const receiptTwo = await call("POST", "/api/warehouse/receipts", manager.cookie, {
      source: "مورد آخر",
      lines: [{ productId: product.id, warehouseId: warehouse.id, locationId: location.id, quantity: 20, unitCost: 7 }]
    });
    assert.equal(receiptTwo.statusCode, 201, receiptTwo.body);
    const receiptTwoId = JSON.parse(receiptTwo.body).data.id;
    const beforeSupplierReturn = (await balance(warehouse.id, product.id)).quantity;
    const supplierReturn = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "RECEIPT", noteId: receiptTwoId, reasonCode: "WRONG_SUPPLIER",
      lines: [{ productId: product.id, quantity: 8, disposition: "SUPPLIER" }]
    });
    assert.equal(supplierReturn.statusCode, 201, supplierReturn.body);
    const supplierId = JSON.parse(supplierReturn.body).data.id;
    assert.equal((await call("POST", `/api/stock-returns/${supplierId}/approve`, manager.cookie, {})).statusCode, 200);
    assert.equal((await balance(warehouse.id, product.id)).quantity, beforeSupplierReturn - 8);

    // A receipt return cannot be a restock, and a delivery return cannot go to the supplier.
    const wrongDisposition = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "RECEIPT", noteId: receiptTwoId, reasonCode: "QUALITY",
      lines: [{ productId: product.id, quantity: 1, disposition: "RESTOCK" }]
    });
    assert.equal(wrongDisposition.statusCode, 422, wrongDisposition.body);
    const wrongDispositionTwo = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "DELIVERY", noteId: note.id, reasonCode: "QUALITY",
      lines: [{ productId: product.id, quantity: 1, disposition: "SUPPLIER" }]
    });
    assert.equal(wrongDispositionTwo.statusCode, 422, wrongDispositionTwo.body);

    // ---- cancelling a receipt takes its stock back out, and a cancelled note takes no return ----
    const receiptThree = await call("POST", "/api/warehouse/receipts", manager.cookie, {
      source: "مورد ثالث",
      lines: [{ productId: product.id, warehouseId: warehouse.id, locationId: location.id, quantity: 5, unitCost: 3 }]
    });
    assert.equal(receiptThree.statusCode, 201, receiptThree.body);
    const receiptThreeId = JSON.parse(receiptThree.body).data.id;
    const beforeCancel = (await balance(warehouse.id, product.id)).quantity;
    assert.equal((await call("POST", `/api/warehouse/receipts/${receiptThreeId}/cancel`, staff.cookie, { reason: "لا يملك الصلاحية" })).statusCode, 403);
    const cancelled = await call("POST", `/api/warehouse/receipts/${receiptThreeId}/cancel`, manager.cookie, { reason: "استلام خاطئ" });
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(JSON.parse(cancelled.body).data.status, "CANCELLED");
    assert.equal((await balance(warehouse.id, product.id)).quantity, beforeCancel - 5);
    const returnOnCancelled = await call("POST", "/api/stock-returns", staff.cookie, {
      noteType: "RECEIPT", noteId: receiptThreeId, reasonCode: "DAMAGED",
      lines: [{ productId: product.id, quantity: 1, disposition: "SCRAP", scrapWarehouseId: scrapWarehouse.id, scrapLocationId: scrapLocation.id }]
    });
    assert.equal(returnOnCancelled.statusCode, 409, returnOnCancelled.body);
    assert.equal(JSON.parse(returnOnCancelled.body).error.code, "NOTE_CANCELLED");

    // ---- the report covers both types and can be filtered ----
    const allReturns = await call("GET", "/api/stock-returns", manager.cookie);
    assert.equal(allReturns.statusCode, 200, allReturns.body);
    const rows = JSON.parse(allReturns.body).data;
    assert.ok(rows.length >= 5);
    assert.ok(rows.some((row: { note_type: string }) => row.note_type === "DELIVERY"));
    assert.ok(rows.some((row: { note_type: string }) => row.note_type === "RECEIPT"));
    // Nothing financial ever appears in a return.
    const serialized = allReturns.body.toLowerCase();
    for (const forbidden of ["price", "delivery_value", "unit_cost", "amount", "owed", "credit"]) {
      assert.ok(!serialized.includes(forbidden), "a return must not carry " + forbidden);
    }
    const deliveryOnly = await call("GET", "/api/stock-returns?noteType=DELIVERY", manager.cookie);
    assert.equal(JSON.parse(deliveryOnly.body).data.every((row: { note_type: string }) => row.note_type === "DELIVERY"), true);
    const receiptOnly = await call("GET", "/api/stock-returns?noteType=RECEIPT", manager.cookie);
    assert.equal(JSON.parse(receiptOnly.body).data.every((row: { note_type: string }) => row.note_type === "RECEIPT"), true);
    const forNote = await call("GET", `/api/stock-returns/note/DELIVERY/${note.id}`, manager.cookie);
    assert.equal(forNote.statusCode, 200, forNote.body);
    assert.ok(JSON.parse(forNote.body).data.length >= 3);
    const detail = await call("GET", `/api/stock-returns/${returnId}`, manager.cookie);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(JSON.parse(detail.body).data.lines.length, 1);
    assert.equal(JSON.parse(detail.body).data.lines[0].disposition, "RESTOCK");
    void receiptId;
  } finally {
    try { await app?.close(); } catch { /* the app may already be closed */ }
    try { await apiPool?.end(); } catch { /* pool may already be ended */ }
    const cleanup = new pg.Client({ connectionString: adminUrl });
    try { await cleanup.connect(); await cleanup.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await cleanup.end(); }
  }
});
