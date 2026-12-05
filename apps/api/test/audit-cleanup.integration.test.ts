import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Audit cleanup removes only old technical/auth rows", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(adminUrl).hostname.toLowerCase()));
  const name = "tezkar_ac_" + randomBytes(5).toString("hex");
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
    const { previewAuditCleanup, runAuditCleanup } = await import("../src/modules/audit/audit-retention.js");
    await db.query("DELETE FROM audit_log");
    const ins = (action: string, module: string, entity: string, ageDays: number, failed = false) =>
      db.query("INSERT INTO audit_log(occurred_at,action,module,entity_type,metadata) VALUES(now() - make_interval(days => $1),$2,$3,$4,$5::jsonb)", [ageDays, action, module, entity, JSON.stringify({ failed })]);
    await ins("get /api/account/profile", "account", "api_request", 20);          // old ok technical -> delete
    await ins("post /api/x", "x", "api_request", 5);                              // recent technical -> keep
    await ins("post /api/x", "x", "api_request", 20, true);                       // failed, 20d -> keep
    await ins("post /api/x", "x", "api_request", 40, true);                       // failed, 40d -> delete
    await ins("login", "auth", "user", 40); await ins("login_failed", "auth", "user", 40); await ins("logout", "auth", "user", 10); // 2 delete, 1 keep
    await ins("create", "accounting", "stock_movement", 400);                     // business row -> keep
    await ins("settle", "payments", "worker_payment", 400);                       // settlement log -> keep
    await ins("post /api/backup-system/snapshots", "backup-system", "api_request", 400); // backup -> keep
    await ins("create", "backup", "backup_snapshot", 400);                        // backup row -> keep
    const pv = await previewAuditCleanup(db);
    assert.equal(pv.eligible, 4); assert.equal(pv.totalRows, 11);
    const removed = await runAuditCleanup(db, 2);                                 // small batch to exercise the loop
    assert.equal(removed, 4);
    const left = (await db.query("SELECT action,module,entity_type FROM audit_log ORDER BY id")).rows;
    assert.equal(left.length, 7);
    assert.ok(left.some(r => r.entity_type === "backup_snapshot") && left.some(r => r.module === "payments") && left.some(r => r.action === "logout"));
    assert.equal(await runAuditCleanup(db), 0, "idempotent");
  } finally {
    await app?.close(); await apiPool?.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  }
});
