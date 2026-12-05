import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Shift withdrawals: shift and employee default from the signed-in account", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const name = "tezkar_swdef_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = target.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-shift-withdrawal-session-secret-0123"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { shiftWithdrawalRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/warehouse/shift-withdrawals.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")
    ]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(shiftWithdrawalRoutes);
    await db.query("INSERT INTO roles(code,name) VALUES('keeper','Keeper')");
    await db.query("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='keeper' AND p.code='warehouse.move'");
    const mk = async (n: string, withEmployee: boolean) => {
      const e = withEmployee ? (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [n])).rows[0] : null;
      const username = n.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const u = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [username, hashPassword("Test-Password-2026!"), e?.id ?? null])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='keeper'", [u.id]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return { eid: e?.id as string | undefined, cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]! };
    };
    const shift = (await db.query("SELECT id FROM shifts WHERE is_active=TRUE ORDER BY created_at,id LIMIT 1")).rows[0];
    const keeper = await mk("Keeper One", true);
    const other = await mk("Keeper Two", true);
    const noEmployee = await mk("No Employee", false);
    await db.query("INSERT INTO shift_employees(shift_id,employee_id,is_active) VALUES($1,$2,TRUE)", [shift.id, keeper.eid]);
    const line = [{ productId: "00000000-0000-4000-8000-000000000001", warehouseId: "00000000-0000-4000-8000-000000000002", quantity: 1 }];

    const ctx = await app.inject({ method: "GET", url: "/api/shift-withdrawals/context", headers: { cookie: keeper.cookie } });
    assert.equal(ctx.statusCode, 200, ctx.body);
    assert.equal(ctx.json().data.employee.id, keeper.eid);
    assert.equal(ctx.json().data.shifts.length, 1);
    assert.equal(ctx.json().data.current_shift_id, shift.id, "single assigned shift is the current shift");
    assert.equal(ctx.json().data.can_choose_manually, false);

    const noShift = await app.inject({ method: "GET", url: "/api/shift-withdrawals/context", headers: { cookie: other.cookie } });
    assert.equal(noShift.json().data.current_shift_id, null);
    const noEmp = await app.inject({ method: "GET", url: "/api/shift-withdrawals/context", headers: { cookie: noEmployee.cookie } });
    assert.equal(noEmp.json().data.employee, null);
    assert.equal(noEmp.json().data.can_choose_manually, true);

    const post = (cookieValue: string, payload: object) => app!.inject({ method: "POST", url: "/api/shift-withdrawals", headers: { cookie: cookieValue }, payload });
    const mismatch = await post(keeper.cookie, { employeeId: other.eid, shiftId: shift.id, lines: line });
    assert.equal(mismatch.statusCode, 403, mismatch.body);
    assert.equal(mismatch.json().error.code, "EMPLOYEE_MISMATCH");
    const needShift = await post(other.cookie, { lines: line });
    assert.equal(needShift.statusCode, 422, needShift.body);
    assert.equal(needShift.json().error.code, "SHIFT_REQUIRED");
    const needEmployee = await post(noEmployee.cookie, { lines: line });
    assert.equal(needEmployee.statusCode, 422, needEmployee.body);
    assert.equal(needEmployee.json().error.code, "EMPLOYEE_REQUIRED");
    assert.equal((await db.query("SELECT count(*)::int n FROM shift_withdrawals")).rows[0].n, 0, "rejected requests write nothing");
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (apiPool) await apiPool.end().catch(() => undefined);
    const c = new pg.Client({ connectionString: adminUrl }); await c.connect();
    try { await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await c.end(); }
  }
});
