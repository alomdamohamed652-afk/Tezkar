import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Payout accounts: max 3, default handling, edit/delete, own-only, personal data", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const name = "tezkar_pa_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = target.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-pa-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { payoutAccountRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/auth/payout-accounts.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(payoutAccountRoutes);
    const mk = async (n: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [n])).rows[0];
      const username = n.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const u = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [username, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='warehouse_staff'", [u.id]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return { uid: u.id as string, eid: e.id as string, cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]! };
    };
    const a = await mk("Worker A"); const b = await mk("Worker B");
    const call = (who: { cookie: string }, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => app!.inject({ method, url, headers: { cookie: who.cookie }, payload: payload as object | undefined });
    const acc = (n: number) => ({ method: "INSTAPAY", beneficiaryName: "Worker A " + n, accountRef: "acct" + n + "00" });
    let r = await call(a, "POST", "/api/account/payout-accounts", acc(1)); assert.equal(r.statusCode, 201, r.body);
    const id1 = JSON.parse(r.body).data.id; assert.equal(JSON.parse(r.body).data.isDefault, true, "first account is default");
    r = await call(a, "POST", "/api/account/payout-accounts", acc(2)); const id2 = JSON.parse(r.body).data.id; assert.equal(JSON.parse(r.body).data.isDefault, false);
    assert.equal((await call(a, "POST", "/api/account/payout-accounts", acc(3))).statusCode, 201);
    r = await call(a, "POST", "/api/account/payout-accounts", acc(4)); assert.equal(r.statusCode, 409, "max 3");
    assert.equal((await call(a, "POST", `/api/account/payout-accounts/${id2}/default`)).statusCode, 200);
    let list = JSON.parse((await call(a, "GET", "/api/account/payout-accounts")).body).data;
    assert.equal(list.filter((x: { isDefault: boolean }) => x.isDefault).length, 1); assert.equal(list[0].id, id2);
    r = await call(a, "PATCH", `/api/account/payout-accounts/${id1}`, { accountRef: "edited999" }); assert.equal(JSON.parse(r.body).data.accountRef, "edited999");
    assert.equal((await call(b, "PATCH", `/api/account/payout-accounts/${id1}`, { accountRef: "hacked" })).statusCode, 404, "cannot touch another worker's account");
    assert.equal((await call(b, "DELETE", `/api/account/payout-accounts/${id1}`)).statusCode, 404);
    await db.query("INSERT INTO payment_requests(employee_id,amount,method,transfer_reference,beneficiary_name,requested_by,status) VALUES($1,10,'INSTAPAY','acct100','Worker A 1',$2,'PENDING')", [a.eid, a.uid]);
    assert.equal((await call(a, "DELETE", `/api/account/payout-accounts/${id2}`)).statusCode, 200);
    list = JSON.parse((await call(a, "GET", "/api/account/payout-accounts")).body).data;
    assert.equal(list.length, 2); assert.equal(list.filter((x: { isDefault: boolean }) => x.isDefault).length, 1, "a default is re-assigned after deleting the default");
    const pr = (await db.query("SELECT transfer_reference,beneficiary_name FROM payment_requests WHERE employee_id=$1", [a.eid])).rows[0];
    assert.equal(pr.beneficiary_name, "Worker A 1"); assert.equal(pr.transfer_reference, "acct100");
    assert.equal(JSON.parse((await call(a, "GET", "/api/account/personal")).body).data.incomplete, true);
    assert.equal((await call(a, "PATCH", "/api/account/personal", { birthDate: "2999-01-01" })).statusCode, 422);
    assert.equal((await call(a, "PATCH", "/api/account/personal", { birthDate: "1990-05-17", birthPlace: "الإسكندرية" })).statusCode, 200);
    const pd = JSON.parse((await call(a, "GET", "/api/account/personal")).body).data;
    assert.equal(pd.birthDate, "1990-05-17"); assert.equal(pd.birthPlace, "الإسكندرية"); assert.equal(pd.incomplete, false);
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (apiPool) await apiPool.end().catch(() => undefined);
    const a2 = new pg.Client({ connectionString: adminUrl }); await a2.connect();
    try { await a2.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await a2.end(); }
  }
});
