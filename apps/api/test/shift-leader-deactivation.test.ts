import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function assertDisposableDatabaseUrl(value: string) {
  const url = new URL(value);
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "test DB must be local");
  assert.equal(url.pathname.slice(1), "postgres", "test DB admin connection must target postgres");
}

// Deactivating an employee closes the login but leaves the shift-leader assignment
// row in place, so the shift-leader lists have to exclude inactive people
// themselves — whether the person was deactivated from the employees screen
// (employees.is_active) or only had their login disabled from the users screen
// (users.is_active). A deactivated leader disappears from the leaders list, from
// the shift staff list and from the production leader picker, and cannot be chosen
// as the shift leader of a new production entry — while the assignment history
// stays untouched.
test("deactivated shift leader is not listed and cannot be selected", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_shift_leader_deact_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  const target = new URL(adminUrl);
  target.pathname = "/" + databaseName;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  let app: { close: () => Promise<void> } | undefined;

  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir,
      env: { ...process.env, DATABASE_URL: target.toString() },
      encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-shift-leader-deactivation-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { employeeRoutes }, { userRoutes }, { operationsMasterRoutes }, { productionRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/employees/employees.routes.js"),
        import("../src/modules/users/users.routes.js"),
        import("../src/modules/operations-master/operations-master.routes.js"),
        import("../src/modules/production/production.routes.js"),
        import("../src/modules/auth/auth.service.js"),
        import("../src/db/pool.js")
      ]);
    apiPool = poolModule.pool;

    const server = Fastify();
    app = server;
    await server.register(cookie, { secret: process.env.SESSION_SECRET });
    server.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await server.register(authRoutes);
    await server.register(employeeRoutes);
    await server.register(userRoutes);
    await server.register(operationsMasterRoutes);
    await server.register(productionRoutes);

    const suffix = randomBytes(4).toString("hex");
    const password = "Test-ShiftLeader-2026!";
    const manager = (await apiPool.query(
      "INSERT INTO users(username,password_hash,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,TRUE,FALSE,FALSE) RETURNING id",
      ["sl-admin-" + suffix, hashPassword(password)]
    )).rows[0];
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [manager.id]);
    const loginRes = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username: "sl-admin-" + suffix, password } });
    assert.equal(loginRes.statusCode, 200, loginRes.body);
    const setCookie = loginRes.headers["set-cookie"];
    assert.ok(setCookie);
    const adminCookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    const createEmployee = async (fullName: string) => {
      const res = await server.inject({
        method: "POST", url: "/api/employees", headers: { cookie: adminCookie },
        payload: { fullName, roleCode: "worker" }
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().data.employee as { id: string; full_name: string };
    };
    const leader = await createEmployee("Leader To Deactivate");
    const worker = await createEmployee("Shift Worker");

    const rateGroup = (await apiPool.query("INSERT INTO rate_groups(name) VALUES('Shift leader rate group') RETURNING id")).rows[0];
    const shift = (await apiPool.query(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('Shift leader test shift','08:00','16:00',$1) RETURNING id",
      [rateGroup.id]
    )).rows[0];
    const unit = (await apiPool.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    const stage = (await apiPool.query("INSERT INTO stages(name) VALUES('Shift leader stage') RETURNING id")).rows[0];
    const product = (await apiPool.query(
      "INSERT INTO products(name,product_type,unit_id,track_inventory) VALUES('Shift leader product','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unit.id]
    )).rows[0];
    const wageType = (await apiPool.query("SELECT id FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    await apiPool.query(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-1,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [product.id, stage.id, rateGroup.id, wageType.id, unit.id, manager.id]
    );
    const order = (await apiPool.query(
      "INSERT INTO production_orders(customer_name,order_date,status,created_by) VALUES('Shift leader order',CURRENT_DATE,'IN_PROGRESS',$1) RETURNING id",
      [manager.id]
    )).rows[0];
    const orderStage = (await apiPool.query(
      `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
       VALUES($1,$2,1,'PENDING',$3,100,TRUE) RETURNING id`,
      [order.id, stage.id, product.id]
    )).rows[0];
    const workDate = new Date().toISOString().slice(0, 10);

    const assignLeader = await server.inject({
      method: "POST", url: "/api/shifts/" + shift.id + "/leaders", headers: { cookie: adminCookie },
      payload: { employeeId: leader.id }
    });
    assert.equal(assignLeader.statusCode, 201, assignLeader.body);

    const leaderIds = async () => {
      const res = await server.inject({ method: "GET", url: "/api/shift-leaders", headers: { cookie: adminCookie } });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json().data as { employee_id: string }[]).map(row => row.employee_id);
    };
    const shiftStaffIds = async () => {
      const res = await server.inject({ method: "GET", url: "/api/shifts/" + shift.id + "/employees", headers: { cookie: adminCookie } });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json().data as { employee_id: string }[]).map(row => row.employee_id);
    };
    const lookupLeaderIds = async () => {
      const res = await server.inject({ method: "GET", url: "/api/production/lookup-data", headers: { cookie: adminCookie } });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json().data.shiftLeaders as { employee_id: string }[]).map(row => row.employee_id);
    };
    const recordProduction = (shiftLeaderEmployeeId: string | null) => server.inject({
      method: "POST", url: "/api/production", headers: { cookie: adminCookie },
      payload: {
        employeeId: worker.id, orderStageId: orderStage.id, stageId: stage.id, shiftId: shift.id,
        shiftLeaderEmployeeId, workDate, quantity: 1, allowDuplicate: true
      }
    });

    // While active the leader is listed everywhere and can be selected.
    assert.ok((await leaderIds()).includes(leader.id), "an active leader is listed");
    assert.ok((await shiftStaffIds()).includes(leader.id), "an active leader is listed as shift staff");
    assert.ok((await lookupLeaderIds()).includes(leader.id), "an active leader is offered to production entry");

    // Deactivating the employee must remove them from every list.
    const deactivate = await server.inject({
      method: "DELETE", url: "/api/employees/" + leader.id, headers: { cookie: adminCookie }
    });
    assert.equal(deactivate.statusCode, 200, deactivate.body);

    assert.ok(!(await leaderIds()).includes(leader.id), "a deactivated leader is not listed in the shift leaders list");
    assert.ok(!(await shiftStaffIds()).includes(leader.id), "a deactivated leader is not listed as shift staff");
    assert.ok(!(await lookupLeaderIds()).includes(leader.id), "a deactivated leader is not offered to production entry");

    const rejected = await recordProduction(leader.id);
    assert.equal(rejected.statusCode, 422, rejected.body);
    assert.match(rejected.body, /SHIFT_LEADER_NOT_ASSIGNED/);

    // Recording without a leader still works, so the fix does not narrow the flow.
    const withoutLeader = await recordProduction(null);
    assert.equal(withoutLeader.statusCode, 201, withoutLeader.body);

    // The assignment row is kept: the fix is a list filter, not a silent rewrite of
    // the history, so reactivating the employee restores the assignment.
    const assignment = await apiPool.query(
      "SELECT is_active FROM shift_leaders WHERE employee_id=$1 AND shift_id=$2",
      [leader.id, shift.id]
    );
    assert.equal(assignment.rowCount, 1);
    assert.equal(assignment.rows[0].is_active, true, "deactivation does not rewrite the assignment row");

    const reactivate = await server.inject({
      method: "POST", url: "/api/employees/" + leader.id + "/activate", headers: { cookie: adminCookie }
    });
    assert.equal(reactivate.statusCode, 200, reactivate.body);
    assert.ok((await leaderIds()).includes(leader.id), "reactivating the employee brings the assignment back");

    // The same person can also be disabled from the users screen, which closes the
    // login without touching the employee record: the lists follow that too.
    const leaderAccount = (await apiPool.query("SELECT id FROM users WHERE employee_id=$1", [leader.id])).rows[0];
    assert.ok(leaderAccount, "the employee has a login account");
    const disableLogin = await server.inject({
      method: "PATCH", url: "/api/users/" + leaderAccount.id, headers: { cookie: adminCookie },
      payload: { isActive: false }
    });
    assert.equal(disableLogin.statusCode, 200, disableLogin.body);
    assert.ok(!(await leaderIds()).includes(leader.id), "a leader whose login is disabled is not listed");
    assert.ok(!(await lookupLeaderIds()).includes(leader.id), "a leader whose login is disabled is not offered to production entry");

    const enableLogin = await server.inject({
      method: "PATCH", url: "/api/users/" + leaderAccount.id, headers: { cookie: adminCookie },
      payload: { isActive: true }
    });
    assert.equal(enableLogin.statusCode, 200, enableLogin.body);
    assert.ok((await leaderIds()).includes(leader.id), "enabling the login lists the leader again");
  } finally {
    if (app) await app.close();
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});
