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

// Multi-role scoping, both halves of the rule:
//
// - An account whose only role is worker is a worker: it cannot record production
//   for anyone but itself. An account that also holds a production role is staff:
//   it records for the employee it picks, and the production list is not narrowed
//   to its own records. It gets no permission the assigned roles do not carry.
// - The employees directory keeps one row per employee with the whole role set,
//   and editing other fields never rewrites that set.
test("multi-role scoping: worker rule, employee directory and role-preserving edits", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_multi_role_scope_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-multi-role-scope-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { userRoutes }, { employeeRoutes }, { productionRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/users/users.routes.js"),
        import("../src/modules/employees/employees.routes.js"),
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
    await server.register(userRoutes);
    await server.register(employeeRoutes);
    await server.register(productionRoutes);

    const suffix = randomBytes(4).toString("hex");
    const adminPassword = "Test-MultiRoleScope-2026!";
    const mkUser = async (username: string) => (await apiPool!.query(
      "INSERT INTO users(username,password_hash,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,TRUE,FALSE,FALSE) RETURNING id",
      [username, hashPassword(adminPassword)]
    )).rows[0];
    const mkRole = async (codes: string[]) => {
      const role = (await apiPool!.query(
        "INSERT INTO roles(code,name) VALUES($1,$2) RETURNING id,code",
        ["r_" + randomBytes(4).toString("hex"), "test role"]
      )).rows[0];
      for (const code of codes) {
        await apiPool!.query("INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2", [role.id, code]);
      }
      return role;
    };
    const login = async (username: string, password: string) => {
      const res = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
      assert.equal(res.statusCode, 200, res.body);
      const setCookie = res.headers["set-cookie"];
      assert.ok(setCookie);
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    };

    // The manager role carries the system permission admin.
    const adminUser = await mkUser("scope-admin-" + suffix);
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [adminUser.id]);
    const adminCookie = await login("scope-admin-" + suffix, adminPassword);

    // A directory editor that is not the system permission admin.
    const editorRole = await mkRole(["employees.view", "employees.edit"]);
    const editor = await mkUser("scope-editor-" + suffix);
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)", [editor.id, editorRole.id]);
    const editorCookie = await login("scope-editor-" + suffix, adminPassword);

    // A limited production role: create + view, nothing administrative.
    const productionRole = await mkRole(["production.create", "production.view"]);

    const createEmployee = async (fullName: string, roleCodes: string[]) => {
      const res = await server.inject({
        method: "POST", url: "/api/employees", headers: { cookie: adminCookie },
        payload: { fullName, roleCodes }
      });
      assert.equal(res.statusCode, 201, res.body);
      return res.json().data as { employee: { id: string; code: string }; credentials: { username: string; password: string; roleCodes: string[] } };
    };

    const plainWorker = await createEmployee("Scope Plain Worker", ["worker"]);
    const otherWorker = await createEmployee("Scope Other Worker", ["worker"]);
    const multiWorker = await createEmployee("Scope Multi Worker", ["worker", productionRole.code]);
    const strictWorker = await createEmployee("Scope Strict Worker", ["worker"]);
    assert.deepEqual([...multiWorker.credentials.roleCodes].sort(), [productionRole.code, "worker"].sort());

    // The directory lists one row per employee, carrying the whole role set.
    const directory = await server.inject({ method: "GET", url: "/api/employees", headers: { cookie: adminCookie } });
    assert.equal(directory.statusCode, 200, directory.body);
    const rows = directory.json().data as { id: string; role_code: string | null; role_codes: string[] }[];
    const multiRows = rows.filter(row => row.id === multiWorker.employee.id);
    assert.equal(multiRows.length, 1, "a multi-role employee is listed once, not once per role");
    assert.deepEqual([...multiRows[0].role_codes].sort(), [productionRole.code, "worker"].sort());
    assert.equal(rows.length, new Set(rows.map(row => row.id)).size, "no employee is duplicated by its roles");

    // Editing another field keeps the roles, even for a privileged set and an actor
    // who is not the system permission admin.
    const phoneOnly = await server.inject({
      method: "PATCH", url: "/api/employees/" + multiWorker.employee.id, headers: { cookie: editorCookie },
      payload: { fullName: "Scope Multi Worker Renamed", phone: "01000000000" }
    });
    assert.equal(phoneOnly.statusCode, 200, phoneOnly.body);
    const rolesAfterPhone = await apiPool.query(
      `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        JOIN users u ON u.id=ur.user_id WHERE u.employee_id=$1 ORDER BY r.code`,
      [multiWorker.employee.id]
    );
    assert.deepEqual(rolesAfterPhone.rows.map((row: { code: string }) => row.code), [productionRole.code, "worker"].sort());

    // An unchanged role set is a no-op too, so the same account can keep saving.
    const sameRoles = await server.inject({
      method: "PATCH", url: "/api/employees/" + multiWorker.employee.id, headers: { cookie: adminCookie },
      payload: { roleCodes: [productionRole.code, "worker"] }
    });
    assert.equal(sameRoles.statusCode, 200, sameRoles.body);
    const rolesAfterSame = await apiPool.query(
      "SELECT COUNT(*)::int AS total FROM user_roles ur JOIN users u ON u.id=ur.user_id WHERE u.employee_id=$1",
      [multiWorker.employee.id]
    );
    assert.equal(rolesAfterSame.rows[0].total, 2, "sending the current set does not duplicate assignments");

    // Adding a privileged role is a real change and needs the system admin, also
    // when it rides along with other codes in the same set.
    const changedByEditor = await server.inject({
      method: "PATCH", url: "/api/employees/" + multiWorker.employee.id, headers: { cookie: editorCookie },
      payload: { roleCodes: ["worker", "manager"] }
    });
    assert.equal(changedByEditor.statusCode, 403, changedByEditor.body);
    assert.match(changedByEditor.body, /RBAC_ADMIN_REQUIRED/);
    const rolesAfterRefusal = await apiPool.query(
      `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        JOIN users u ON u.id=ur.user_id WHERE u.employee_id=$1 ORDER BY r.code`,
      [multiWorker.employee.id]
    );
    assert.deepEqual(rolesAfterRefusal.rows.map((row: { code: string }) => row.code), [productionRole.code, "worker"].sort(),
      "a refused change leaves the role set untouched");

    const changedByAdmin = await server.inject({
      method: "PATCH", url: "/api/employees/" + plainWorker.employee.id, headers: { cookie: adminCookie },
      payload: { roleCodes: ["worker", productionRole.code] }
    });
    assert.equal(changedByAdmin.statusCode, 200, changedByAdmin.body);
    const promoted = await apiPool.query(
      `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        JOIN users u ON u.id=ur.user_id WHERE u.employee_id=$1 ORDER BY r.code`,
      [plainWorker.employee.id]
    );
    assert.deepEqual(promoted.rows.map((row: { code: string }) => row.code), [productionRole.code, "worker"].sort());

    // Production fixture: stage, shift, product, rate and an order stage.
    const unit = (await apiPool.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    const rateGroup = (await apiPool.query("INSERT INTO rate_groups(name) VALUES('Scope rate group') RETURNING id")).rows[0];
    const shift = (await apiPool.query(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('Scope shift','08:00','16:00',$1) RETURNING id",
      [rateGroup.id]
    )).rows[0];
    const stage = (await apiPool.query("INSERT INTO stages(name) VALUES('Scope stage') RETURNING id")).rows[0];
    const product = (await apiPool.query(
      "INSERT INTO products(name,product_type,unit_id,track_inventory) VALUES('Scope product','FINISHED_GOOD',$1,TRUE) RETURNING id",
      [unit.id]
    )).rows[0];
    const wageType = (await apiPool.query("SELECT id FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    await apiPool.query(
      `INSERT INTO rates(product_id,stage_id,rate_group_id,wage_type_id,unit_id,rate,effective_range,is_active,created_by)
       VALUES($1,$2,$3,$4,$5,10,daterange(CURRENT_DATE-1,CURRENT_DATE+30,'[)'),TRUE,$6)`,
      [product.id, stage.id, rateGroup.id, wageType.id, unit.id, adminUser.id]
    );
    const order = (await apiPool.query(
      "INSERT INTO production_orders(customer_name,order_date,status,created_by) VALUES('Scope order',CURRENT_DATE,'IN_PROGRESS',$1) RETURNING id",
      [adminUser.id]
    )).rows[0];
    const orderStage = (await apiPool.query(
      `INSERT INTO order_stages(order_id,stage_id,sequence_no,status,output_product_id,planned_quantity,is_final_product)
       VALUES($1,$2,1,'PENDING',$3,500,TRUE) RETURNING id`,
      [order.id, stage.id, product.id]
    )).rows[0];
    const workDate = new Date().toISOString().slice(0, 10);

    // A worker-only account: no production.create, so recording anything is refused.
    const plainCookie = await login(strictWorker.credentials.username, strictWorker.credentials.password);
    const plainAttempt = await server.inject({
      method: "POST", url: "/api/production", headers: { cookie: plainCookie },
      payload: {
        employeeId: otherWorker.employee.id, orderStageId: orderStage.id, stageId: stage.id,
        shiftId: shift.id, workDate, quantity: 1, allowDuplicate: true
      }
    });
    assert.equal(plainAttempt.statusCode, 403, "a worker-only account records nothing: " + plainAttempt.body);

    // A worker that also holds a production role is staff: it records for the
    // employee it picks instead of being forced back onto its own record.
    const multiCookie = await login(multiWorker.credentials.username, multiWorker.credentials.password);
    const staffAttempt = await server.inject({
      method: "POST", url: "/api/production", headers: { cookie: multiCookie },
      payload: {
        employeeId: otherWorker.employee.id, orderStageId: orderStage.id, stageId: stage.id,
        shiftId: shift.id, workDate, quantity: 1, allowDuplicate: true
      }
    });
    assert.equal(staffAttempt.statusCode, 201, staffAttempt.body);
    const recordedFor = await apiPool.query(
      "SELECT employee_id FROM production_entries WHERE id=$1",
      [staffAttempt.json().data.id]
    );
    assert.equal(recordedFor.rows[0].employee_id, otherWorker.employee.id,
      "the multi-role account records for the employee it selected, not for itself");

    // The production list is not narrowed to its own records either.
    const staffList = await server.inject({ method: "GET", url: "/api/production?limit=20", headers: { cookie: multiCookie } });
    assert.equal(staffList.statusCode, 200, staffList.body);
    const listedEmployees = (staffList.json().data as { employee_id: string }[]).map(entry => entry.employee_id);
    assert.ok(listedEmployees.includes(otherWorker.employee.id), "staff sees production recorded for other workers");

    // ...and it still gets nothing its roles do not carry.
    const directoryAttempt = await server.inject({ method: "GET", url: "/api/employees", headers: { cookie: multiCookie } });
    assert.equal(directoryAttempt.statusCode, 403, "no employees.view was granted");
    const createUserAttempt = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: multiCookie },
      payload: { username: "sneak-" + suffix, password: "Test-Sneak-Password-2026!", roleCodes: ["manager"] }
    });
    assert.equal(createUserAttempt.statusCode, 403, "no users.create was granted");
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
