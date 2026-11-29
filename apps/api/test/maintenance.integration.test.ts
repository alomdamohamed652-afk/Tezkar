import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Maintenance mode: off by default, blocks non-admins, admin works, toggle is admin-only", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const name = "tezkar_maint_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = target.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-maint-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { maintenanceRoutes }, { employeeRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/maintenance/maintenance.routes.js"), import("../src/modules/employees/employees.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(maintenanceRoutes); await app.register(employeeRoutes);
    const mk = async (n: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [n])).rows[0];
      const username = n.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const u = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [username, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [u.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return { cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]! };
    };
    const adm = await mk("Sys Admin", "manager"); const mgr = await mk("Plain Staff", "warehouse_staff");
    const get = (url: string, who?: { cookie: string }) => app!.inject({ method: "GET", url, headers: who ? { cookie: who.cookie } : {} });
    const put = (who: { cookie: string }, enabled: boolean, message?: string) => app!.inject({ method: "PUT", url: "/api/maintenance", headers: { cookie: who.cookie }, payload: { enabled, message } });
    const { invalidateMaintenanceCache } = await import("../src/modules/maintenance/maintenance.service.js");

    assert.equal(JSON.parse((await get("/api/maintenance/status")).body).enabled, false, "off by default");
    assert.equal((await get("/api/auth/sessions", mgr)).statusCode, 200);
    assert.equal((await put(mgr, true)).statusCode, 403, "manager cannot toggle");
    assert.equal((await put(adm, true, "صيانة قصيرة")).statusCode, 200);
    invalidateMaintenanceCache();
    const blocked = await get("/api/auth/sessions", mgr);
    assert.equal(blocked.statusCode, 503); assert.equal(JSON.parse(blocked.body).error.code, "MAINTENANCE");
    assert.equal((await get("/api/auth/me", mgr)).statusCode, 200, "me stays reachable so the UI can show the screen");
    assert.equal((await get("/api/auth/sessions", adm)).statusCode, 200, "admin works during maintenance");
    assert.equal(JSON.parse((await get("/api/maintenance/status")).body).enabled, true);
    assert.equal((await db.query("SELECT count(*)::int n FROM audit_log WHERE action='maintenance.enable'")).rows[0].n, 1, "audited");
    assert.equal((await put(adm, false)).statusCode, 200);
    invalidateMaintenanceCache();
    assert.equal((await get("/api/auth/sessions", mgr)).statusCode, 200, "back to normal");
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (apiPool) await apiPool.end().catch(() => undefined);
    const a2 = new pg.Client({ connectionString: adminUrl }); await a2.connect();
    try { await a2.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await a2.end(); }
  }
});
