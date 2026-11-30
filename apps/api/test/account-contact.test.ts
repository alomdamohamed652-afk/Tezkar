import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Account contact: manual email/phone save, unverified email, duplicates rejected", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const u = new URL(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(u.hostname.toLowerCase()));
  const dbName = "tezkar_contact_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${dbName}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + dbName;
  const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8" });
  assert.equal(mig.status, 0, mig.stderr || mig.stdout);
  process.env.DATABASE_URL = target.toString();
  process.env.WEB_ORIGIN = "http://localhost:3000";
  process.env.SESSION_SECRET = "test-only-contact-session-secret-xx";
  process.env.NODE_ENV = "test";
  const [{ default: Fastify }, { default: cookie }, { authRoutes }, { accountRoutes }, { hashPassword }, { pool }] = await Promise.all([
    import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"),
    import("../src/modules/auth/account.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
  const app = Fastify();
  try {
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e: any, _r, rep) => { rep.code(e.statusCode && e.statusCode < 500 ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(accountRoutes);
    const mk = async (name: string) => {
      const emp = (await pool.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [name])).rows[0];
      await pool.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE)", [name, hashPassword("Test-Password-2026!"), emp.id]);
      const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: name, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"]; return (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0];
    };
    const w1 = await mk("w1"), w2 = await mk("w2");
    const patch = (c: string, payload: object) => app.inject({ method: "PATCH", url: "/api/account/contact", headers: { cookie: c }, payload });
    const prof = async (c: string) => (await app.inject({ method: "GET", url: "/api/account/profile", headers: { cookie: c } })).json().data;
    assert.equal((await patch(w1, { email: "a@example.com", phone: "01012345678" })).statusCode, 200);
    const p = await prof(w1);
    assert.equal(p.email, "a@example.com"); assert.equal(p.phone, "01012345678"); assert.equal(p.email_verified_at, null);
    assert.equal((await patch(w2, { phone: "+20 101 234 5678" })).statusCode, 409, "same mobile on another account is rejected");
    assert.equal((await patch(w2, { email: "A@example.com" })).statusCode, 409, "same email rejected");
    assert.equal((await patch(w1, { email: "not-an-email" })).statusCode, 422);
    assert.equal((await patch(w1, { phone: "" })).statusCode, 200);
    assert.equal((await prof(w1)).phone, null);
    assert.equal((await patch(w2, { phone: "01012345678" })).statusCode, 200, "freed number can be used");
  } finally { await app.close(); await pool.end(); const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await a.end(); }
});
