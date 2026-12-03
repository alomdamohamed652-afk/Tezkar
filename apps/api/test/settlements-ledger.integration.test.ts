import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Settlements ledger: unions payments and earnings settlements, filters, permission, read-only", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  const name = "tezkar_ledger_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  const target = new URL(adminUrl); target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = target.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-ledger-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { settlementsLedgerRoutes }, { paymentsRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/payments/settlements-ledger.routes.js"), import("../src/modules/payments/payments.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(settlementsLedgerRoutes); await app.register(paymentsRoutes);
    const mk = async (n: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [n])).rows[0];
      const username = n.toLowerCase().replace(/ /g, "-") + "-" + randomBytes(3).toString("hex");
      const u = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [username, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [u.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"];
      return { uid: u.id as string, eid: e.id as string, cookie: (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]! };
    };
    await db.query("INSERT INTO roles(code,name) VALUES('instinct_viewer','Review only')");
    await db.query("INSERT INTO role_permissions(role_id,permission_id) SELECT r.id,p.id FROM roles r CROSS JOIN permissions p WHERE r.code='instinct_viewer'");
    const reviewer=await mk("Readonly Reviewer","instinct_viewer");
    const read=await app.inject({method:"GET",url:"/api/settlements-ledger",headers:{cookie:reviewer.cookie}});
    assert.equal(read.statusCode,200,read.body);
    // Deliberately all grants: the read-only boundary must still win before any body is used.
    for(const [method,url] of [["POST","/api/worker-payments/direct"],["POST","/api/payment-requests/00000000-0000-0000-0000-000000000000/reject"],["POST","/api/payment-methods"]] as const){
      const blocked=await app.inject({method,url,headers:{cookie:reviewer.cookie},payload:{}});
      assert.equal(blocked.statusCode,403,blocked.body);
      assert.equal(blocked.json().error.code,"READ_ONLY_ACCOUNT");
    }
    const mgr = await mk("Ledger Manager", "manager");
    const w1 = await mk("Worker One", "warehouse_staff"); const w2 = await mk("Worker Two", "warehouse_staff");
    await db.query("INSERT INTO worker_payments(employee_id,amount,gross_amount,advance_repayment_amount,method,paid_by,paid_at) VALUES($1,150,150,0,'CASH',$2,'2026-11-10T10:00:00Z')", [w1.eid, mgr.uid]);
    await db.query("INSERT INTO worker_payments(employee_id,amount,gross_amount,advance_repayment_amount,method,paid_by,paid_at) VALUES($1,60,70,10,'INSTAPAY',$2,'2026-11-12T10:00:00Z')", [w2.eid, mgr.uid]);
    await db.query("INSERT INTO employee_earnings_settlements(employee_id,gross_amount,cash_paid_amount,advance_repayment_amount,created_by,created_at) VALUES($1,100,80,20,$2,'2026-11-11T10:00:00Z')", [w1.eid, mgr.uid]);
    // A payment and its linked settlement are one event, even with different timestamps.
    const linkedPayment = (await db.query("SELECT id FROM worker_payments WHERE employee_id=$1", [w2.eid])).rows[0].id;
    const linkedSettlement = (await db.query("INSERT INTO employee_earnings_settlements(employee_id,gross_amount,cash_paid_amount,advance_repayment_amount,created_by,created_at,worker_payment_id) VALUES($1,70,60,10,$2,'2026-11-13T10:00:00Z',$3) RETURNING id", [w2.eid, mgr.uid, linkedPayment])).rows[0].id;
    // An unlinked settlement with the exact same employee, date and amounts stays independent.
    const independent = (await db.query("INSERT INTO employee_earnings_settlements(employee_id,gross_amount,cash_paid_amount,advance_repayment_amount,created_by,created_at) VALUES($1,70,60,10,$2,'2026-11-12T10:00:00Z') RETURNING id", [w2.eid, mgr.uid])).rows[0].id;
    const get = (url: string, who: { cookie: string }) => app!.inject({ method: "GET", url, headers: { cookie: who.cookie } });
    let r = await get("/api/settlements-ledger", mgr);
    assert.equal(r.statusCode, 200, r.body);
    let b = JSON.parse(r.body);
    assert.equal(b.total, 4);
    assert.equal(b.data.filter((x: { id: string }) => x.id === linkedPayment).length, 1);
    assert.ok(!b.data.some((x: { id: string }) => x.id === linkedSettlement), "linked settlement is not a second row");
    assert.ok(b.data.some((x: { id: string }) => x.id === independent), "never dedupe by amount/date");
    const merged = b.data.find((x: { id: string }) => x.id === linkedPayment);
    assert.equal(merged.settlementId, linkedSettlement);
    assert.match(merged.settlementCode, /^SET-[A-F0-9]{8}$/);
    assert.equal(merged.methodLabel, "إنستاباي");
    const page = JSON.parse((await get("/api/settlements-ledger?limit=1&offset=1", mgr)).body);
    assert.equal(page.total, 4, "count after dedup, before pagination");
    assert.equal(page.data.length, 1);
    const earnings = JSON.parse((await get("/api/settlements-ledger?kind=EARNINGS_SETTLEMENT", mgr)).body);
    assert.equal(earnings.total, 2, "kind filter includes only standalone earnings settlements");
    const linkedOnlyDate = JSON.parse((await get("/api/settlements-ledger?from=2026-11-13&to=2026-11-13", mgr)).body);
    assert.equal(linkedOnlyDate.total, 0, "linked settlement cannot reappear under its own date");
    r = await get("/api/settlements-ledger?employeeId=" + w1.eid, mgr); b = JSON.parse(r.body);
    assert.equal(b.total, 2);
    const es = b.data.find((x: { kind: string }) => x.kind === "EARNINGS_SETTLEMENT");
    assert.equal(es.cashAmount, 80); assert.equal(es.advanceAmount, 20); assert.equal(es.amount, 100);
    b = JSON.parse((await get("/api/settlements-ledger?kind=PAYMENT&from=2026-11-11&to=2026-11-12", mgr)).body);
    assert.equal(b.total, 1); assert.equal(b.data[0].methodLabel, "إنستاباي"); assert.equal(b.data[0].amount, 70); assert.equal(b.data[0].cashAmount, 60); assert.equal(b.data[0].advanceAmount, 10);
    const rc = await get("/api/worker-payments/" + b.data[0].id + "/settlement-receipt", mgr);
    assert.equal(rc.statusCode, 200, rc.body);
    const rcp = JSON.parse(rc.body).data.payment;
    assert.equal(rcp.amount, 60); assert.equal(rcp.grossAmount, 70); assert.equal(rcp.advanceAmount, 10);
    assert.equal((await get("/api/settlements-ledger", w1)).statusCode, 403, "worker cannot read the ledger");
    assert.equal((await db.query("SELECT count(*)::int n FROM worker_payments")).rows[0].n, 2, "read-only");
    assert.equal((await db.query("SELECT count(*)::int n FROM employee_earnings_settlements")).rows[0].n, 3, "no underlying records deleted");
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (apiPool) await apiPool.end().catch(() => undefined);
    const c = new pg.Client({ connectionString: adminUrl }); await c.connect();
    try { await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await c.end(); }
  }
});
