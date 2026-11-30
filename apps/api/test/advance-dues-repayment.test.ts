import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Advance repayment from dues: request, approve non-cash settlement oldest-first, reject, guards, permissions", { skip: !adminUrl && "TEST_DATABASE_URL not set" }, async () => {
  assert.ok(adminUrl);
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(adminUrl).hostname.toLowerCase()));
  const name = "tezkar_adr_" + randomBytes(5).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const url = new URL(adminUrl); url.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: import("fastify").FastifyInstance | undefined;
  try {
    const mig = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiDir, env: { ...process.env, DATABASE_URL: url.toString() }, encoding: "utf8" });
    assert.equal(mig.status, 0, mig.stderr || mig.stdout);
    process.env.DATABASE_URL = url.toString(); process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-adv-dues-session-secret-0123456789"; process.env.NODE_ENV = "test";
    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { advanceDuesRepaymentRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"), import("../src/modules/auth/auth.routes.js"), import("../src/modules/advances/dues-repayment.routes.js"), import("../src/modules/auth/auth.service.js"), import("../src/db/pool.js")]);
    apiPool = poolModule.pool; const db = apiPool;
    app = Fastify(); await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((e, _r, reply) => { reply.code(typeof e.statusCode === "number" ? e.statusCode : 500).send({ error: { code: e.code ?? "ERROR", message: e.message } }); });
    await app.register(authRoutes); await app.register(advanceDuesRepaymentRoutes);
    const mk = async (u: string, role: string) => {
      const e = (await db.query("INSERT INTO employees(full_name,is_active) VALUES($1,TRUE) RETURNING id", [u])).rows[0];
      const user = (await db.query("INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id", [u, hashPassword("Test-Password-2026!"), e.id])).rows[0];
      await db.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code=$2", [user.id, role]);
      const r = await app!.inject({ method: "POST", url: "/api/auth/login", payload: { username: u, password: "Test-Password-2026!" } });
      assert.equal(r.statusCode, 200, r.body);
      const sc = r.headers["set-cookie"]; return (Array.isArray(sc) ? sc[0] : sc as string).split(";")[0]!;
    };
    const mgr = await mk("adrmgr", "manager"), worker = await mk("adrworker", "worker"), worker2 = await mk("adrworker2", "worker");
    const call = (m: "GET" | "POST", u: string, c: string, payload?: object) => app!.inject({ method: m, url: u, headers: { cookie: c }, payload });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const emp = async (u: string) => (await q("SELECT e.id AS eid,u.id AS uid FROM users u JOIN employees e ON e.id=u.employee_id WHERE u.username=$1", [u]))[0];
    const w = await emp("adrworker"), m = await emp("adrmgr"), w2 = await emp("adrworker2");
    const unit = (await q("SELECT id FROM units WHERE code='PCS' LIMIT 1"))[0];
    const product = (await q("INSERT INTO products(name,product_type,unit_id) VALUES('adr-p','FINISHED_GOOD',$1) RETURNING id", [unit.id]))[0];
    const stage = (await q("INSERT INTO stages(name) VALUES('adr-stage') RETURNING id"))[0];
    const rg = (await q("INSERT INTO rate_groups(name) VALUES('adr-rg') RETURNING id"))[0];
    const shift = (await q("INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('adr-shift','08:00','16:00',$1) RETURNING id", [rg.id]))[0];
    const wt = (await q("SELECT id FROM wage_types WHERE code='PER_PIECE' LIMIT 1"))[0];
    const rate = (await q("INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by) VALUES($1,$2,$3,$4,$5,100,daterange(CURRENT_DATE-5,CURRENT_DATE+30,'[)'),TRUE,$6) RETURNING id", [product.id, stage.id, rg.id, wt.id, unit.id, m.uid]))[0];
    const prod = async (employee: string, daysAgo: number, amount: number) => (await q(
      `INSERT INTO production_entries(employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,rate_id,rate_snapshot,wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,bonus_amount,deduction_amount,status,submitted_by,approved_by,approved_at)
       VALUES($1,$2,$3,$4,CURRENT_DATE-$5::int,1,$6,$7,$8,$9,'PER_PIECE','PER_PIECE',$8,0,0,'APPROVED',$10,$10,now()) RETURNING id`,
      [employee, product.id, stage.id, shift.id, daysAgo, unit.id, rate.id, amount, wt.id, m.uid]))[0].id as string;
    const older = await prod(w.eid, 1, 100), newer = await prod(w.eid, 0, 80);
    const adv = (await q("INSERT INTO advance_requests(employee_id,amount,reason,requested_by,status,paid_by,paid_at,repayment_status) VALUES($1,150,'adr test',$2,'PAID',$2,now(),'OPEN') RETURNING id", [w.eid, m.uid]))[0].id as string;
    const ledgerNet = async () => Number((await q("SELECT COALESCE(SUM(credit_amount-debit_amount),0) AS n FROM employee_earnings_ledger WHERE employee_id=$1", [w.eid]))[0].n);

    const my0r = await call("GET", "/api/advances/dues-repayment/my", worker); assert.equal(my0r.statusCode, 200, my0r.body); const my0 = JSON.parse(my0r.body).data;
    assert.equal(my0.availableDues, 180); assert.equal(Number(my0.advances[0].outstanding), 150);
    const netBefore = await ledgerNet();
    // permissions
    assert.equal((await call("GET", "/api/advances/dues-repayment/my", mgr)).statusCode, 403, "manager has no own-request permission");
    assert.equal((await call("GET", "/api/advances/dues-repayment/requests", worker)).statusCode, 403);
    // guards at request time
    assert.equal((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 200 })).statusCode, 409, "above available/outstanding");
    assert.equal((await call("POST", "/api/advances/dues-repayment/requests", worker2, { advanceId: adv, amount: 10 })).statusCode, 404, "another worker's advance");
    // reject path
    const r1 = JSON.parse((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 50 })).body).data;
    assert.equal(r1.status, "PENDING");
    assert.equal((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 10 })).statusCode, 409, "one pending per advance");
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r1.id}/approve`, worker)).statusCode, 403, "worker cannot approve");
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r1.id}/reject`, mgr, { reason: "x" })).statusCode, 422, "reason min length");
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r1.id}/reject`, mgr, { reason: "مش دلوقتي" })).statusCode, 200);
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM advance_repayments WHERE advance_id=$1", [adv]))[0].n, 0, "reject changes nothing");
    assert.equal(await ledgerNet(), netBefore);
    // approve 120: oldest first -> 100 from older, 20 from newer
    const r2 = JSON.parse((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 120 })).body).data;
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM user_notifications WHERE type='ADVANCE_DUES_REPAYMENT_REQUEST'"))[0].n >= 1, true, "managers notified");
    const ap = await call("POST", `/api/advances/dues-repayment/requests/${r2.id}/approve`, mgr);
    assert.equal(ap.statusCode, 200, ap.body);
    assert.equal(JSON.parse(ap.body).remaining, 30);
    const al = await q("SELECT production_entry_id,amount::float AS a FROM employee_earnings_settlement_allocations ORDER BY amount DESC");
    assert.deepEqual(al.map(x => [x.production_entry_id, x.a]), [[older, 100], [newer, 20]]);
    const st = (await q("SELECT gross_amount::float AS g,cash_paid_amount::float AS c,advance_repayment_amount::float AS r,worker_payment_id FROM employee_earnings_settlements"))[0];
    assert.deepEqual([st.g, st.c, st.r, st.worker_payment_id], [120, 0, 120, null]);
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM cash_custody_transactions"))[0].n, 0, "no cash/custody movement");
    assert.equal(await ledgerNet(), netBefore, "ledger credit+debit pair nets to zero");
    assert.equal((await q("SELECT repayment_status FROM advance_requests WHERE id=$1", [adv]))[0].repayment_status, "OPEN");
    const my1 = JSON.parse((await call("GET", "/api/advances/dues-repayment/my", worker)).body).data;
    assert.equal(my1.availableDues, 60, "available dues drop by the repaid amount"); assert.equal(Number(my1.advances[0].outstanding), 30);
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r2.id}/approve`, mgr)).statusCode, 409, "no double approval");
    assert.equal((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 31 })).statusCode, 409, "above remaining advance");
    // final 30 settles the advance; cancel path first
    const r3 = JSON.parse((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 30 })).body).data;
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r3.id}/cancel`, worker2)).statusCode, 404, "only the owner cancels");
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r3.id}/cancel`, worker)).statusCode, 200);
    const r4 = JSON.parse((await call("POST", "/api/advances/dues-repayment/requests", worker, { advanceId: adv, amount: 30 })).body).data;
    assert.equal((await call("POST", `/api/advances/dues-repayment/requests/${r4.id}/approve`, mgr)).statusCode, 200);
    assert.equal((await q("SELECT repayment_status FROM advance_requests WHERE id=$1", [adv]))[0].repayment_status, "SETTLED");
    assert.equal(await ledgerNet(), netBefore);
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_type='advance_dues_repayment_request'"))[0].n >= 6, true);
    // direct deduction by management from the advance details (no request needed)
    const adv2 = (await q("INSERT INTO advance_requests(employee_id,amount,reason,requested_by,status,paid_by,paid_at,repayment_status) VALUES($1,100,'adr direct',$2,'PAID',$2,now(),'OPEN') RETURNING id", [w.eid, m.uid]))[0].id as string;
    assert.equal((await call("POST", `/api/advances/${adv2}/repay-from-dues`, worker, { amount: 10 })).statusCode, 403, "worker cannot deduct directly");
    const info = JSON.parse((await call("GET", `/api/advances/dues-info/${w.eid}`, mgr)).body).data;
    assert.equal(info.availableDues, 30); assert.equal(info.advances.length, 1);
    assert.equal((await call("POST", `/api/advances/${adv2}/repay-from-dues`, mgr, { amount: 31 })).statusCode, 409, "above available dues");
    const dr = await call("POST", `/api/advances/${adv2}/repay-from-dues`, mgr, { amount: 30 });
    assert.equal(dr.statusCode, 200, dr.body); assert.equal(JSON.parse(dr.body).data.remaining, 70);
    assert.equal(await ledgerNet(), netBefore, "direct deduction nets to zero in the ledger");
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM cash_custody_transactions"))[0].n, 0, "direct deduction moves no custody");
    assert.equal((await q("SELECT repayment_status FROM advance_requests WHERE id=$1", [adv2]))[0].repayment_status, "OPEN");
    const list = JSON.parse((await call("GET", "/api/advances/dues-repayment/requests?status=APPROVED", mgr)).body).data;
    assert.equal(list.length, 2);
    void w2;
  } finally {
    await app?.close(); await apiPool?.end().catch(() => undefined);
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  }
});
