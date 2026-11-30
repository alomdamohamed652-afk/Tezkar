import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Backup system routes: PIN + typed confirmation, snapshot, compare, lock after 2 wrong PINs, logs", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const u = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(u.hostname.toLowerCase()));
  const mainName = "tezkar_bk_main_" + randomBytes(5).toString("hex");
  const bkName = "tezkar_bk_copy_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${mainName}`); await admin.query(`CREATE DATABASE ${bkName}`);
  await admin.end();
  const mainUrl = new URL(adminUrl); mainUrl.pathname = "/" + mainName;
  const bkUrl = new URL(adminUrl); bkUrl.hostname = ["localhost", "::1"].includes(u.hostname) ? "127.0.0.1" : "localhost"; bkUrl.pathname = "/" + bkName; // different host label than main (CI uses localhost for the main URL)
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: mainUrl.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = mainUrl.toString();
    process.env.BACKUP_DATABASE_URL = bkUrl.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-backup-session-secret-0123456789";
    process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { backupSystemRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/backup/backup-system.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error, _r, reply) => { reply.code(typeof error.statusCode === "number" ? error.statusCode : 500).send({ error: { code: error.code ?? "ERROR", message: error.message } }); });
    await app.register(authRoutes); await app.register(backupSystemRoutes);
    const mk = async (name: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [name])).rows[0];
      const username = name.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const user = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [username, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return { id: user.id as string, cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]! };
    };
    const mgr = await mk("Backup Manager", "manager");
    const other = await mk("Backup Manager Two", "manager");
    const { signGate } = await import("../src/modules/backup/admin-gate.service.js");
    const call = (m: "GET" | "POST" | "DELETE", url: string, who: { cookie: string; id?: string }, payload?: object) => app!.inject({ method: m, url, headers: { cookie: who.id ? who.cookie + "; tezkar_admin_gate=" + signGate(who.id).value : who.cookie }, payload });
    const noGate = await call("GET", "/api/backup-system/status", { cookie: mgr.cookie });
    assert.equal(noGate.statusCode, 423, noGate.body);

    // no PIN yet
    let r = await call("POST", "/api/backup-system/snapshots", mgr, { pin: "493817", confirm: "نسخ" });
    assert.equal(r.statusCode, 403);
    assert.equal((await call("POST", "/api/backup-system/pin", mgr, { pin: "111111" })).statusCode, 422, "weak pin refused");
    assert.equal((await call("POST", "/api/backup-system/pin", mgr, { pin: "493817" })).statusCode, 200);
    assert.equal((await call("POST", "/api/backup-system/pin", other, { pin: "720358" })).statusCode, 200);
    // right PIN, missing confirmation text
    r = await call("POST", "/api/backup-system/snapshots", mgr, { pin: "493817" });
    assert.equal(r.statusCode, 422);
    // right PIN + confirmation
    r = await call("POST", "/api/backup-system/snapshots", mgr, { pin: "493817", confirm: "نسخ" });
    assert.equal(r.statusCode, 200, r.body);
    const body = JSON.parse(r.body);
    assert.ok(body.rows > 0 && body.schemaName.startsWith("snapshot_"));
    const st = JSON.parse((await call("GET", "/api/backup-system/status", mgr)).body);
    assert.equal(st.points.length, 1);
    assert.ok(!JSON.stringify(st).includes("postgres@"), "no credentials in status");
    // compare: immediately after the copy, only tables written meanwhile may differ (sessions are excluded)
    r = await call("POST", `/api/backup-system/snapshots/${st.points[0].id}/compare`, mgr, { pin: "493817", confirm: "مقارنة" });
    assert.equal(r.statusCode, 200, r.body);
    const cmp = JSON.parse(r.body);
    assert.ok(cmp.identicalCount > 50);
    // cannot drop the only snapshot
    r = await call("DELETE", `/api/backup-system/snapshots/${st.points[0].id}`, mgr, { pin: "493817", confirm: "حذف" });
    assert.equal(r.statusCode, 409);
    // wrong PIN twice -> permanent lock + notification to the other manager
    assert.equal((await call("POST", "/api/backup-system/snapshots", mgr, { pin: "000001", confirm: "نسخ" })).statusCode, 403);
    assert.equal((await call("POST", "/api/backup-system/snapshots", mgr, { pin: "000002", confirm: "نسخ" })).statusCode, 423);
    assert.equal((await call("POST", "/api/backup-system/snapshots", mgr, { pin: "493817", confirm: "نسخ" })).statusCode, 423, "right PIN no longer works once locked");
    const n = await db.query("SELECT count(*)::int c FROM user_notifications WHERE user_id=$1 AND type='BACKUP_ACCESS_ATTEMPT'", [other.id]);
    assert.ok(n.rows[0].c >= 1);
    const logs = JSON.parse((await call("GET", `/api/backup-system/logs?userId=${mgr.id}`, other)).body).logs;
    assert.ok(logs.some((l: { operation: string; status: string }) => l.operation === "SNAPSHOT_CREATE" && l.status === "SUCCEEDED"));
    assert.ok(logs.some((l: { status: string }) => l.status === "DENIED"));
    // restore gates: preview works, FULL apply refused when the server flag is off
    r = await call("POST", `/api/backup-system/snapshots/${st.points[0].id}/restore`, other, { pin: "720358", mode: "UPDATE", confirm: "استرجاع" });
    process.env.BACKUP_DATABASE_URL = bkUrl.toString();
    r = await call("POST", `/api/backup-system/snapshots/${st.points[0].id}/restore`, other, { pin: "720358", mode: "UPDATE", confirm: "استرجاع" });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(JSON.parse(r.body).dryRun, true);
    r = await call("POST", `/api/backup-system/snapshots/${st.points[0].id}/restore`, other, { pin: "720358", mode: "FULL", apply: true, confirm: "مطابقة كاملة وحذف", snapshotName: st.points[0].schema_name });
    assert.equal(r.statusCode, 403, "FULL disabled by default");
    r = await call("POST", `/api/backup-system/snapshots/${st.points[0].id}/restore`, other, { pin: "720358", mode: "ADD", apply: true });
    assert.equal(r.statusCode, 422, "apply needs the typed confirmation");
    // pointing the backup URL at production is refused
    process.env.BACKUP_DATABASE_URL = mainUrl.toString();
    r = await call("POST", "/api/backup-system/snapshots", other, { pin: "720358", confirm: "نسخ" });
    assert.equal(r.statusCode, 409);
  } catch (e) { console.log("ERR", e); throw e; } finally {
    try { await (await import("../src/modules/backup/backup-system.routes.js")).closeBackupPool(); } catch { /* ignore */ }
    if (app) await app.close().catch(() => {});
    if (apiPool) await apiPool.end().catch(() => {});
    const c = new pg.Client({ connectionString: adminUrl }); await c.connect();
    try { await c.query(`DROP DATABASE IF EXISTS ${mainName} WITH (FORCE)`); await c.query(`DROP DATABASE IF EXISTS ${bkName} WITH (FORCE)`); } finally { await c.end(); }
  }
});
