import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Zero warehouse: preview, typed confirmation, ADJUSTMENT_OUT per line, no order link, RAW_MATERIAL refused, permission", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(adminUrl).hostname.toLowerCase()));
  const name = "tezkar_zw_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const url = new URL(adminUrl); url.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: url.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = url.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-zero-wh-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { warehouseRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/warehouse/warehouse.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(warehouseRoutes);
    const mk = async (u: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [u])).rows[0];
      const user = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [u, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username: u, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"]; return (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]!;
    };
    const mgr = await mk("zwmgr", "manager"), worker = await mk("zwworker", "worker");
    const call = (m: "GET" | "POST", u: string, c: string, payload?: object) => app!.inject({ method: m, url: u, headers: { cookie: c }, payload });
    const unit = (await db.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    const mkWh = async (n: string, t: string) => {
      const w = (await db.query("INSERT INTO warehouses(name,warehouse_type) VALUES($1,$2) RETURNING id", [n, t])).rows[0];
      const l = (await db.query("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,'MAIN','Main') RETURNING id", [w.id])).rows[0];
      return { w: w.id as string, l: l.id as string };
    };
    const fg = await mkWh("مخزن المنتج التام", "FINISHED_GOODS"), raw = await mkWh("مخزن الخامات", "RAW_MATERIAL");
    const mkP = async (n: string) => (await db.query("INSERT INTO products(name,product_type,unit_id) VALUES($1,'FINISHED_GOOD',$2) RETURNING id", [n, unit.id])).rows[0].id as string;
    const p1 = await mkP("zw-p1"), p2 = await mkP("zw-p2");
    for (const [p, q] of [[p1, 10], [p2, 4]] as const) {
      const r = await call("POST", "/api/warehouse/movements", mgr, { movementType: "IN", productId: p, warehouseId: fg.w, locationId: fg.l, quantity: q, unitCost: 5 });
      assert.equal(r.statusCode, 201, r.body);
    }
    const rawIn = await call("POST", "/api/warehouse/movements", mgr, { movementType: "IN", productId: p1, warehouseId: raw.w, locationId: raw.l, quantity: 3, unitCost: 5 });
    assert.equal(rawIn.statusCode, 201, rawIn.body);

    assert.equal((await call("GET", `/api/warehouses/${fg.w}/zero-preview`, worker)).statusCode, 403, "worker lacks warehouse.move");
    const pv = JSON.parse((await call("GET", `/api/warehouses/${fg.w}/zero-preview`, mgr)).body).data;
    assert.equal(pv.lineCount, 2); assert.ok(pv.warning.includes("التسليم"));
    assert.equal((await call("POST", `/api/warehouses/${raw.w}/zero`, mgr, { confirmName: "مخزن الخامات" })).statusCode, 409, "raw refused");
    assert.equal((await call("POST", `/api/warehouses/${fg.w}/zero`, mgr, { confirmName: "غلط" })).statusCode, 422, "name must match");
    assert.equal((await db.query("SELECT COALESCE(SUM(quantity),0)::float AS q FROM stock_balances WHERE warehouse_id=$1", [fg.w])).rows[0].q, 14, "nothing changed yet");
    const z = await call("POST", `/api/warehouses/${fg.w}/zero`, mgr, { confirmName: "مخزن المنتج التام" });
    assert.equal(z.statusCode, 200, z.body);
    assert.equal(JSON.parse(z.body).data.movements, 2);
    assert.equal((await db.query("SELECT COALESCE(SUM(quantity),0)::float AS q FROM stock_balances WHERE warehouse_id=$1", [fg.w])).rows[0].q, 0);
    const mv = (await db.query("SELECT order_id,reference_type,movement_type FROM stock_movements WHERE warehouse_id=$1 AND reference_type='ADJUSTMENT_OUT'", [fg.w])).rows;
    assert.equal(mv.length, 2); assert.ok(mv.every(m => m.order_id === null && m.movement_type === "ADJUSTMENT"));
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action='zero_warehouse'")).rows[0].n, 2);
    assert.equal((await db.query("SELECT COALESCE(SUM(quantity),0)::float AS q FROM stock_balances WHERE warehouse_id=$1", [raw.w])).rows[0].q, 3, "raw untouched");
    assert.equal(JSON.parse((await call("GET", `/api/warehouses/${fg.w}/zero-preview`, mgr)).body).data.lineCount, 0);
  } finally {
    await app?.close(); await apiPool?.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  }
});
