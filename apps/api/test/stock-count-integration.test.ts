import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Stock count: valuation, order cost reversal, shortage charge, and unchanged costs elsewhere", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  const u = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(u.hostname.toLowerCase()), "TEST_DATABASE_URL must be local");
  assert.equal(u.pathname.slice(1), "postgres");

  const databaseName = "tezkar_stock_count_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${databaseName}`); } finally { await admin.end(); }
  const target = new URL(adminUrl);
  target.pathname = "/" + databaseName;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;

  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-stock-count-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { warehouseRoutes }, { stockCountRoutes }, { accountingRoutes }, { orderRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"),
      import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/warehouse/warehouse.routes.js"),
      import("../src/modules/warehouse/stock-count.routes.js"),
      import("../src/modules/accounting/accounting.routes.js"),
      import("../src/modules/orders/orders.routes.js"),
      import("../src/modules/auth/auth.service.js"),
      import("../src/db/pool.js")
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
    await app.register(warehouseRoutes);
    await app.register(stockCountRoutes);
    await app.register(accountingRoutes);
    await app.register(orderRoutes);

    const mk = async (name: string, role: string) => {
      const employee = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [name])).rows[0];
      const username = name.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const user = (await db.query(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [username, hashPassword("Test-Password-2026!"), employee.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      return { user, username };
    };
    const login = async (username: string) => {
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0];
    };
    const manager = await mk("Count Manager", "manager");
    const staff = await mk("Count Staff", "warehouse_staff");
    const cookie1 = await login(manager.username);
    const staffCookie = await login(staff.username);
    const uid = manager.user.id as string;

    const unit = (await db.query("INSERT INTO units(name) VALUES('carton') RETURNING id")).rows[0].id;
    const wh = (await db.query("INSERT INTO warehouses(name) VALUES('Main') RETURNING id")).rows[0].id;
    const loc = (await db.query("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'L1','L1') RETURNING id", [wh])).rows[0].id;
    const prod = async (name: string) => (await db.query(
      "INSERT INTO products(name,product_type,unit_id) VALUES($1,'RAW_MATERIAL',$2) RETURNING id", [name, unit])).rows[0].id as string;
    const order = async (name: string) => (await db.query(
      "INSERT INTO production_orders(order_name,created_by) VALUES($1,$2) RETURNING id", [name, uid])).rows[0].id as string;
    const P = await prod("Cartons"), Q = await prod("Film");
    const A = await order("Order A"), B = await order("Order B"), C = await order("Order C control");

    const move = async (body: object) => {
      const r = await app!.inject({ method: "POST", url: "/api/warehouse/movements", headers: { cookie: cookie1 }, payload: { warehouseId: wh, locationId: loc, ...body } });
      assert.equal(r.statusCode, 201, r.body);
    };
    // P: 100@12 received, all withdrawn by order A (A material = 1200). Then 50@10 received.
    await move({ movementType: "IN", productId: P, quantity: 100, unitCost: 12 });
    await move({ movementType: "OUT", productId: P, quantity: 100, orderId: A });
    await move({ movementType: "IN", productId: P, quantity: 50, unitCost: 10 });
    // Q: 20@7 received, 5 withdrawn by control order C (C material = 35). Order B has no stock yet.
    await move({ movementType: "IN", productId: Q, quantity: 20, unitCost: 7 });
    await move({ movementType: "OUT", productId: Q, quantity: 5, orderId: C });
    // Order B also withdrew 8 of Q (B material = 56), so a shortage of Q may be charged to B up to 8.
    await move({ movementType: "IN", productId: Q, quantity: 8, unitCost: 7 });
    await move({ movementType: "OUT", productId: Q, quantity: 8, orderId: B });

    const get = async (url: string) => {
      const r = await app!.inject({ method: "GET", url, headers: { cookie: cookie1 } });
      assert.equal(r.statusCode, 200, url + " " + r.body);
      return r.json().data;
    };
    const materialOf = async (orderId: string) => {
      const prof = await get(`/api/accounting/orders/${orderId}/profitability`);
      const dash = await get(`/api/orders/${orderId}/dashboard`);
      const board = (await get(`/api/accounting/orders-dashboard`)).find((x: { id: string }) => x.id === orderId);
      const a = Number(prof.materialCost), b = Number(dash.totals.stock_out_cost), c = Number(board.material_cost);
      assert.ok(Math.abs(a - b) < 1e-6 && Math.abs(a - c) < 1e-6, `three cost views must agree: ${a} ${b} ${c}`);
      return a;
    };

    // BEFORE: costs of every order.
    const before = { A: await materialOf(A), B: await materialOf(B), C: await materialOf(C) };
    assert.deepEqual(before, { A: 1200, B: 56, C: 35 });

    // Order-withdrawals lookup used by the "مسحوبات الطلبيات" button.
    const wd = await get(`/api/warehouse/stock-counts/order-withdrawals?productId=${P}`);
    assert.equal(wd.length, 1);
    assert.equal(wd[0].order_id, A);
    assert.equal(wd[0].withdrawn_qty, 100);
    assert.equal(wd[0].reversible_qty, 100);
    assert.equal(wd[0].original_price, 12);
    const wdAll = await get(`/api/warehouse/stock-counts/order-withdrawals?productId=${P}&includeAll=1`);
    assert.ok(wdAll.some((o: { order_id: string }) => o.order_id === B), "includeAll lists orders that never withdrew the product");

    const post = (url: string, payload: object, c = cookie1) => app!.inject({ method: "POST", url, headers: { cookie: c }, payload });

    // Permissions: warehouse_staff has no cost access.
    assert.equal((await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: P, countedQty: 150, allocations: [{ orderId: A, quantity: 100 }] }] }, staffCookie)).statusCode, 403);

    // SURPLUS preview: system 50, counted 150, +100 reversed on A at the default (original withdrawal) price 12.
    const surplusBody = { warehouseId: wh, lines: [{ productId: P, systemQty: 50, countedQty: 150, allocations: [{ orderId: A, quantity: 100 }] }] };
    const prev = await post("/api/warehouse/stock-counts/preview", surplusBody);
    assert.equal(prev.statusCode, 200, prev.body);
    const pl = prev.json().data;
    assert.equal(pl.lines[0].systemQty, 50);
    assert.equal(pl.lines[0].diffQty, 100);
    assert.equal(pl.lines[0].allocations[0].unitPrice, 12);
    assert.equal(pl.lines[0].allocations[0].originalPrice, 12);
    assert.equal(pl.summary.reversalValue, 1200);
    assert.equal(pl.summary.priceDifference, 0);
    assert.equal(pl.summary.problems, 0);
    // Preview writes nothing.
    assert.equal(Number((await db.query("SELECT COUNT(*)::int n FROM stock_counts")).rows[0].n), 0);
    assert.equal(await materialOf(A), 1200);

    // Guards.
    const stale = await post("/api/warehouse/stock-counts", { ...surplusBody, lines: [{ ...surplusBody.lines[0], systemQty: 49 }] });
    assert.equal(stale.statusCode, 409, "stale system quantity is rejected");
    const mismatch = await post("/api/warehouse/stock-counts", { warehouseId: wh, lines: [{ productId: P, countedQty: 150, allocations: [{ orderId: A, quantity: 60 }] }] });
    assert.equal(mismatch.statusCode, 409, "allocated quantity must equal the difference");
    const tooMuch = await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: P, countedQty: 150, allocations: [{ orderId: C, quantity: 100, unitPrice: 12 }] }] });
    assert.equal(tooMuch.statusCode, 200, "reversal on an order that withdrew nothing is allowed with an explicit price");
    assert.equal(tooMuch.json().data.summary.warnings, 1, "but it shows the negative-cost warning");
    assert.equal(Number((await db.query("SELECT COUNT(*)::int n FROM stock_counts")).rows[0].n), 0, "failed posts leave nothing behind");
    assert.equal(Number((await db.query("SELECT quantity FROM stock_balances WHERE product_id=$1", [P])).rows[0].quantity), 50);

    // POST the surplus.
    const posted = await post("/api/warehouse/stock-counts", surplusBody);
    assert.equal(posted.statusCode, 201, posted.body);
    // Valuation: 50@10 (500) + 100@12 (1200) = 1700, qty 150, weighted average 11.3333; old lot unchanged.
    const bal = (await db.query("SELECT quantity,inventory_value,avg_unit_cost FROM stock_balances WHERE product_id=$1", [P])).rows[0];
    assert.equal(Number(bal.quantity), 150);
    assert.equal(Number(bal.inventory_value), 1700);
    assert.ok(Math.abs(Number(bal.avg_unit_cost) - 1700 / 150) < 1e-6);
    const lots = (await db.query("SELECT original_quantity,remaining_quantity,unit_cost FROM inventory_lots WHERE product_id=$1 AND remaining_quantity>0 ORDER BY created_at,id", [P])).rows;
    assert.deepEqual(lots.map(l => [Number(l.remaining_quantity), Number(l.unit_cost)]), [[50, 10], [100, 12]], "old lot untouched, new lot at reversal price");
    // Order A is reduced by qty x price (1200 -> 0). Control orders are unchanged.
    assert.equal(await materialOf(A), 0);
    assert.equal(await materialOf(B), before.B);
    assert.equal(await materialOf(C), before.C);
    // FIFO after the surplus: withdrawing 60 costs 50x10 + 10x12 = 620 and leaves value 1080.
    await move({ movementType: "OUT", productId: P, quantity: 60 });
    const bal2 = (await db.query("SELECT quantity,inventory_value FROM stock_balances WHERE product_id=$1", [P])).rows[0];
    assert.equal(Number(bal2.quantity), 90);
    assert.equal(Math.round(Number(bal2.inventory_value) * 1e4) / 1e4, 1080);
    const outCost = Number((await db.query("SELECT total_cost FROM stock_movements WHERE product_id=$1 AND movement_type='OUT' AND order_id IS NULL", [P])).rows[0].total_cost);
    assert.equal(Math.round(outCost * 1e4) / 1e4, 620);
    // Surplus above what A withdrew is allowed (user rule): order cost goes negative, with a red warning in the preview.
    const again = await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: P, countedQty: 91, allocations: [{ orderId: A, quantity: 1, unitPrice: 12 }] }] });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().data.summary.problems, 0);
    assert.equal(again.json().data.summary.warnings, 1);
    assert.ok(again.json().data.lines[0].warnings[0].startsWith("NEGATIVE_COST"));

    // SHORTAGE on Q: system 15, counted 7 => 8 removed and charged to order B at FIFO cost 8x7 = 56.
    const shortBody = { warehouseId: wh, lines: [{ productId: Q, systemQty: 15, countedQty: 7, allocations: [{ orderId: B, quantity: 8 }] }] };
    // Shortage may be charged to any order (even one that never withdrew the product); the only limit is the stock (counted >= 0).
    const anyOrder = await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: Q, systemQty: 15, countedQty: 7, allocations: [{ orderId: A, quantity: 8 }] }] });
    assert.equal(anyOrder.statusCode, 200, anyOrder.body);
    assert.equal(anyOrder.json().data.summary.problems, 0);
    const bigger = await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: Q, systemQty: 15, countedQty: 5, allocations: [{ orderId: B, quantity: 10 }] }] });
    assert.equal(bigger.json().data.summary.problems, 0, "10 on B (withdrew 8) is allowed, limit is stock: " + bigger.body);
    const overStock = await post("/api/warehouse/stock-counts/preview", { warehouseId: wh, lines: [{ productId: Q, systemQty: 15, countedQty: 7, allocations: [{ orderId: B, quantity: 9 }] }] });
    assert.ok(overStock.json().data.summary.problems > 0, "allocation must equal the difference");
    const sp = await post("/api/warehouse/stock-counts/preview", shortBody);
    assert.equal(sp.statusCode, 200, sp.body);
    assert.equal(sp.json().data.summary.shortageCost, 56);
    assert.equal(await materialOf(B), 56, "preview does not charge");
    const sposted = await post("/api/warehouse/stock-counts", shortBody);
    assert.equal(sposted.statusCode, 201, sposted.body);
    assert.equal(Number((await db.query("SELECT quantity FROM stock_balances WHERE product_id=$1", [Q])).rows[0].quantity), 7);
    assert.equal(await materialOf(B), 112);
    assert.equal(await materialOf(C), 35, "control order still unchanged");

    // Editable price on a surplus: +3 Q reversed on B at 9 instead of its withdrawal price 7 => cost -27, price difference +6.
    const editBody = { warehouseId: wh, lines: [{ productId: Q, systemQty: 7, countedQty: 10, allocations: [{ orderId: B, quantity: 3, unitPrice: 9 }] }] };
    const ep = await post("/api/warehouse/stock-counts/preview", editBody);
    assert.equal(ep.statusCode, 200, ep.body);
    assert.equal(ep.json().data.summary.priceDifference, 6);
    assert.equal(ep.json().data.lines[0].allocations[0].originalPrice, 7);
    assert.equal((await post("/api/warehouse/stock-counts", editBody)).statusCode, 201);
    assert.equal(await materialOf(B), 112 - 27);
    assert.equal(await materialOf(A), 0);
    assert.equal(await materialOf(C), 35);

    // A count with no differences is still a completed count (period close requires one).
    const clean = await post("/api/warehouse/stock-counts", { warehouseId: wh, lines: [{ productId: Q, systemQty: 10, countedQty: 10 }] });
    assert.equal(clean.statusCode, 201, clean.body);
    assert.equal(Number((await db.query("SELECT COUNT(*)::int n FROM stock_count_allocations")).rows[0].n), 3, "no allocations for a clean count");

    // History.
    const list = await get("/api/warehouse/stock-counts");
    assert.equal(list.length, 4);
    const detail = await get("/api/warehouse/stock-counts/" + list[0].id);
    assert.ok(detail.lines.length >= 1);
    const audit = await db.query("SELECT 1 FROM audit_log WHERE entity_type='stock_count'");
    assert.equal(audit.rowCount, 4);

    // Administrative allocation basis uses the same net material cost (A is reduced to 0, so it takes no share).
    const day = (await db.query("SELECT current_date::text AS d")).rows[0].d as string;
    const per = await post("/api/accounting/periods", { name: "Test period", periodStart: day, periodEnd: day });
    assert.equal(per.statusCode, 201, per.body);
    await db.query("INSERT INTO accounting_expenses(category,description,amount,expense_type,created_by) VALUES('OFFICE','rent',1000,'ADMINISTRATIVE',$1)", [uid]);
    const alloc = await post(`/api/accounting/periods/${per.json().data.id}/auto-allocate`, {});
    assert.equal(alloc.statusCode, 200, alloc.body);
    const shares = (await db.query("SELECT order_id,amount::float8 AS amount FROM accounting_expense_allocations ORDER BY amount")).rows;
    assert.equal(shares.length, 2);
    assert.ok(shares.every((x: { order_id: string }) => x.order_id !== A), "order A (net cost 0) takes no share");
    const bShare = shares.find((x: { order_id: string }) => x.order_id === B).amount;
    assert.ok(Math.abs(bShare - 1000 * 85 / 120) < 0.011, "B share is 85/120 of 1000: " + bShare);
    assert.equal(shares.reduce((t: number, x: { amount: number }) => t + x.amount, 0).toFixed(2), "1000.00");

    // Period close checklist: this period has counts; an old period without one is blocked.
    await db.query("UPDATE warehouses SET warehouse_type='RAW_MATERIAL' WHERE id=$1", [wh]);
    const ck = await get(`/api/accounting/periods/${per.json().data.id}/close-check`);
    assert.equal(ck.checks.find((c: { key: string }) => c.key === "stock_count").ok, true);
    const old = await post("/api/accounting/periods", { name: "Old period", periodStart: "2020-01-01", periodEnd: "2020-01-31" });
    assert.equal(old.statusCode, 201, old.body);
    const ckOld = await get(`/api/accounting/periods/${old.json().data.id}/close-check`);
    assert.equal(ckOld.checks.find((c: { key: string }) => c.key === "stock_count").ok, false);
    assert.equal(ckOld.blocked, true);
  } finally {
    if (app) await app.close().catch(() => {});
    if (apiPool) await apiPool.end().catch(() => {});
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try { await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`); } finally { await cleanup.end(); }
  }
});
