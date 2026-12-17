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

/**
 * What a delivery line may ship: the order's own approved production plus the
 * receipt stock of the same product in the same place, never above the unreserved
 * stock on hand and never above what the order still owes. Another order's
 * production is stock, not this order's entitlement.
 */
test("delivery availability counts receipt stock and never another order's production", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_delivery_receipts_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const target = new URL(adminUrl);
  target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: { close: () => Promise<void> } | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-delivery-receipts-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { cartonDeliveryRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"), import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/warehouse/cartons-deliveries.routes.js"),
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
    await server.register(cartonDeliveryRoutes);

    const q = (sql: string, params: unknown[] = []) => apiPool!.query(sql, params);

    // --- A manager who may create and release deliveries.
    const employee = (await q("INSERT INTO employees(full_name) VALUES('Delivery Manager') RETURNING id")).rows[0];
    const username = "delivery-manager-" + randomBytes(3).toString("hex");
    const password = "Test-Delivery-2026!";
    const user = (await q(
      "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
      [username, hashPassword(password), employee.id])).rows[0];
    await q("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [user.id]);
    const login = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
    assert.equal(login.statusCode, 200, login.body);
    const setCookie = login.headers["set-cookie"];
    assert.ok(setCookie);
    const cookieHeader = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    // --- Catalog, warehouse and the order the delivery belongs to.
    const unitId = (await q("INSERT INTO units(name) VALUES('قطعة') RETURNING id")).rows[0].id;
    const product = (await q(
      "INSERT INTO products(code,name,product_type,unit_id,track_inventory) VALUES($1,'مسطرة','FINISHED_GOOD',$2,TRUE) RETURNING id",
      ["ITM-RCP-" + randomBytes(3).toString("hex"), unitId])).rows[0];
    const warehouse = (await q("INSERT INTO warehouses(name,warehouse_type) VALUES('مخزن المنتجات الجاهزة','FINISHED_GOODS') RETURNING id")).rows[0];
    const location = (await q("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'MAIN','الرئيسي') RETURNING id", [warehouse.id])).rows[0];
    const stage = (await q("INSERT INTO stages(code,name) VALUES($1,'طباعة') RETURNING id", ["RCP-" + randomBytes(3).toString("hex")])).rows[0];
    const rateGroup = (await q("INSERT INTO rate_groups(name) VALUES('وردية') RETURNING id")).rows[0];
    const wageType = (await q("SELECT id,code,method FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    const shift = (await q("INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('وردية','08:00','16:00',$1) RETURNING id", [rateGroup.id])).rows[0];

    const mkOrder = async (label: string, quantity: number) => {
      const order = (await q(
        "INSERT INTO production_orders(order_name,created_by,status) VALUES($1,$2,'IN_PROGRESS') RETURNING id", [label, user.id])).rows[0];
      const line = (await q(
        "INSERT INTO production_order_lines(order_id,product_id,quantity,unit_id) VALUES($1,$2,$3,$4) RETURNING id",
        [order.id, product.id, quantity, unitId])).rows[0];
      const orderStage = (await q(
        `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,order_item_id,is_final_product)
         VALUES($1,$2,1,'IN_PROGRESS',$3,$4,$5,TRUE) RETURNING id`,
        [order.id, stage.id, product.id, quantity, line.id])).rows[0];
      return { orderId: order.id as string, lineId: line.id as string, stageId: orderStage.id as string };
    };

    const own = await mkOrder("طلبية المسطرة", 1000);
    const other = await mkOrder("طلبية تانية", 1000);

    // Approved production for each order, and the stock it left behind.
    const mkProduction = async (orderStageId: string, quantity: number) => {
      const entry = (await q(
        `INSERT INTO production_entries(product_id,stage_id,order_stage_id,employee_id,shift_id,unit_id,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,quantity,earning_amount,status,work_date,submitted_by,rate_snapshot,approved_by,approved_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'APPROVED',CURRENT_DATE,$12,0.5,$13,now()) RETURNING id`,
        // approved_at/by satisfy the approval check constraint
        [product.id, stage.id, orderStageId, employee.id, shift.id, unitId, wageType.id, wageType.code, wageType.method, quantity, quantity * 0.5, user.id, user.id])).rows[0];
      await q(
        `INSERT INTO inventory_lots(product_id,warehouse_id,location_id,batch_code,unit_cost,original_quantity,remaining_quantity,source_type,source_id,cost_confirmed)
         VALUES($1,$2,$3,$4,0.5,$5,$5,'PRODUCTION',$6,TRUE)`,
        [product.id, warehouse.id, location.id, "PROD-" + randomBytes(3).toString("hex"), quantity, entry.id]);
      return entry.id as string;
    };
    const mkProductionIn = async (orderStageId: string, quantity: number, warehouseId: string, locationId: string) => {
      const entry = (await q(
        `INSERT INTO production_entries(product_id,stage_id,order_stage_id,employee_id,shift_id,unit_id,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,quantity,earning_amount,status,work_date,submitted_by,rate_snapshot,approved_by,approved_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'APPROVED',CURRENT_DATE,$12,0.5,$13,now()) RETURNING id`,
        [product.id, stage.id, orderStageId, employee.id, shift.id, unitId, wageType.id, wageType.code, wageType.method, quantity, quantity * 0.5, user.id, user.id])).rows[0];
      await q(
        `INSERT INTO inventory_lots(product_id,warehouse_id,location_id,batch_code,unit_cost,original_quantity,remaining_quantity,source_type,source_id,cost_confirmed)
         VALUES($1,$2,$3,$4,0.5,$5,$5,'PRODUCTION',$6,TRUE)`,
        [product.id, warehouseId, locationId, "PROD-" + randomBytes(3).toString("hex"), quantity, entry.id]);
      return entry.id as string;
    };
    await mkProduction(own.stageId, 100);   // this order's own production
    await mkProduction(other.stageId, 70);  // another order's production: stock, never entitlement

    // Stock received from outside, with a confirmed cost, on no order at all.
    const receipt = (await q("INSERT INTO warehouse_receipts(source,created_by) VALUES('مورد خارجي',$1) RETURNING id", [user.id])).rows[0];
    const receiptLine = (await q(
      "INSERT INTO warehouse_receipt_lines(receipt_id,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,cost_confirmed) VALUES($1,$2,$3,$4,50,$5,0.5,TRUE) RETURNING id",
      [receipt.id, product.id, warehouse.id, location.id, unitId])).rows[0];
    await q(
      `INSERT INTO inventory_lots(product_id,warehouse_id,location_id,batch_code,unit_cost,original_quantity,remaining_quantity,source_type,source_id,cost_confirmed,receipt_line_id)
       VALUES($1,$2,$3,'REC-1',0.5,50,50,'RECEIPT',$4,TRUE,$5)`,
      [product.id, warehouse.id, location.id, receipt.id, receiptLine.id]);
    await q(
      "INSERT INTO stock_balances(product_id,warehouse_id,location_id,quantity,inventory_value,avg_unit_cost) VALUES($1,$2,$3,220,110,0.5)",
      [product.id, warehouse.id, location.id]);

    const availability = async () => {
      const response = await server.inject({
        method: "GET",
        url: `/api/delivery-permissions/availability?orderId=${own.orderId}&orderItemId=${own.lineId}&productId=${product.id}&warehouseId=${warehouse.id}&locationId=${location.id}`,
        headers: { cookie: cookieHeader }
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data as {
        approvedProduction: number; productionAvailable: number; receiptAvailable: number;
        deliverableAvailable: number; stockAvailable: number;
      };
    };

    const before = await availability();
    assert.equal(before.approvedProduction, 100, "only this order's approved production is the entitlement");
    assert.equal(before.productionAvailable, 100);
    assert.equal(before.receiptAvailable, 50, "confirmed-cost receipt stock of the same product counts");
    assert.equal(before.deliverableAvailable, 150, "own production plus receipt stock");
    assert.equal(before.stockAvailable, 220, "physical stock includes the other order's production");

    const create = (quantity: number) => server.inject({
      method: "POST", url: "/api/delivery-permissions", headers: { cookie: cookieHeader },
      payload: {
        orderId: own.orderId, destination: "عميل المسطرة",
        lines: [{ orderItemId: own.lineId, productId: product.id, warehouseId: warehouse.id, locationId: location.id, quantity }]
      }
    });

    // 1) Own production + receipt stock together clear the gate.
    const full = await create(150);
    assert.equal(full.statusCode, 201, full.body);
    const firstCode = full.json().data.code as string;

    // 2) One more unit is refused: the entitlement is spent, once.
    const over = await create(1);
    assert.equal(over.statusCode, 409, over.body);
    assert.equal(over.json().error.code, "DELIVERY_EXCEEDS_PRODUCTION");

    // 3) Concurrent reservations cannot spend the same stock twice.
    await q("UPDATE delivery_permissions SET status='CANCELLED' WHERE code=$1", [firstCode]);
    const [a, b] = await Promise.all([create(100), create(100)]);
    const created = [a, b].filter(r => r.statusCode === 201);
    const refused = [a, b].filter(r => r.statusCode === 409);
    assert.equal(created.length, 1, "exactly one of two parallel reservations may hold the remaining stock");
    assert.equal(refused.length, 1);
    assert.equal(refused[0].json().error.code, "DELIVERY_EXCEEDS_PRODUCTION");

    // 4) The order still owes only what it ordered.
    await q("UPDATE delivery_permissions SET status='CANCELLED'");
    await q("UPDATE production_order_lines SET quantity=120 WHERE id=$1", [own.lineId]);
    const beyondOrder = await create(130);
    assert.equal(beyondOrder.statusCode, 409, beyondOrder.body);
    assert.equal(beyondOrder.json().error.code, "DELIVERY_EXCEEDS_ORDER", "a reservation may not sit above the order remainder");

    const withinOrder = await create(120);
    assert.equal(withinOrder.statusCode, 201, withinOrder.body);

    // 5) The permission created above releases: stock leaves, and the movement is recorded.
    const releaseCode = withinOrder.json().data.code as string;
    const beforeRelease = Number((await q(
      "SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3",
      [product.id, warehouse.id, location.id])).rows[0].quantity);
    const release = await server.inject({
      method: "POST", url: "/api/delivery-permissions/" + withinOrder.json().data.id + "/release",
      headers: { cookie: cookieHeader }, payload: { scanCode: releaseCode }
    });
    assert.equal(release.statusCode, 200, release.body);
    const afterRelease = Number((await q(
      "SELECT quantity FROM stock_balances WHERE product_id=$1 AND warehouse_id=$2 AND location_id=$3",
      [product.id, warehouse.id, location.id])).rows[0].quantity);
    assert.equal(beforeRelease - afterRelease, 120, "release takes exactly the permission quantity out of stock");
    const outMovement = await q(
      "SELECT quantity FROM stock_movements WHERE reference_type='DELIVERY' AND reference_id=(SELECT id FROM delivery_permissions WHERE code=$1) AND movement_type='OUT'",
      [releaseCode]);
    assert.equal(Number(outMovement.rows[0].quantity), 120);

    // 6) Two orders, same SKU and place, neither with production of its own, and a
    //    third order's stock inflating the physical balance: the shared receipt
    //    units may back one authorization, never two.
    const warehouse2 = (await q("INSERT INTO warehouses(name,warehouse_type) VALUES('مخزن تاني','FINISHED_GOODS') RETURNING id")).rows[0];
    const location2 = (await q("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'MAIN','الرئيسي') RETURNING id", [warehouse2.id])).rows[0];
    const third = await mkOrder("طلبية ثالثة", 1000);
    const thirdEntry = (await q("SELECT 1")).rows[0];
    void thirdEntry;
    await mkProductionIn(third.stageId, 70, warehouse2.id, location2.id);
    const receipt2 = (await q("INSERT INTO warehouse_receipts(source,created_by) VALUES('مورد تاني',$1) RETURNING id", [user.id])).rows[0];
    const receiptLine2 = (await q(
      "INSERT INTO warehouse_receipt_lines(receipt_id,product_id,warehouse_id,location_id,quantity,unit_id,unit_cost,cost_confirmed) VALUES($1,$2,$3,$4,50,$5,0.5,TRUE) RETURNING id",
      [receipt2.id, product.id, warehouse2.id, location2.id, unitId])).rows[0];
    await q(
      `INSERT INTO inventory_lots(product_id,warehouse_id,location_id,batch_code,unit_cost,original_quantity,remaining_quantity,source_type,source_id,cost_confirmed,receipt_line_id)
       VALUES($1,$2,$3,'REC-2',0.5,50,50,'RECEIPT',$4,TRUE,$5)`,
      [product.id, warehouse2.id, location2.id, receipt2.id, receiptLine2.id]);
    await q(
      "INSERT INTO stock_balances(product_id,warehouse_id,location_id,quantity,inventory_value,avg_unit_cost) VALUES($1,$2,$3,120,60,0.5)",
      [product.id, warehouse2.id, location2.id]);
    const orderC = await mkOrder("طلبية ج", 1000);
    const orderD = await mkOrder("طلبية د", 1000);
    const createFor = (order: {orderId:string;lineId:string}, quantity: number) => server.inject({
      method: "POST", url: "/api/delivery-permissions", headers: { cookie: cookieHeader },
      payload: {
        orderId: order.orderId, destination: "عميل " + quantity,
        lines: [{ orderItemId: order.lineId, productId: product.id, warehouseId: warehouse2.id, locationId: location2.id, quantity }]
      }
    });
    const cFirst = await createFor(orderC, 50);
    assert.equal(cFirst.statusCode, 201, cFirst.body);
    const dSecond = await createFor(orderD, 50);
    assert.equal(dSecond.statusCode, 409, dSecond.body);
    assert.equal(dSecond.json().error.code, "DELIVERY_EXCEEDS_PRODUCTION", "the same receipt units cannot back two orders");
    // The third order's 70 units are stock, not entitlement for C or D.
    const dOnlyStock = await createFor(orderD, 1);
    assert.equal(dOnlyStock.statusCode, 409, dOnlyStock.body);

    // Releasing C frees the pool: the receipt units were never spent, so D can then be served.
    const releaseC = await server.inject({
      method: "POST", url: "/api/delivery-permissions/" + cFirst.json().data.id + "/release",
      headers: { cookie: cookieHeader }, payload: { scanCode: cFirst.json().data.code }
    });
    assert.equal(releaseC.statusCode, 200, releaseC.body);
    const dAfterRelease = await createFor(orderD, 50);
    assert.equal(dAfterRelease.statusCode, 201, dAfterRelease.body);
  } finally {
    if (app) await app.close();
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});
