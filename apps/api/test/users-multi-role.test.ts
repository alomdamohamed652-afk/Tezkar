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

// Multi-role accounts: POST/PATCH /api/users accept roleCodes[], the account keeps
// every role it was given, and its permissions are the union of all of them.
test("user multi-role assignment: roleCodes[] is stored and permissions are the union of roles", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_multi_role_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-multi-role-session-secret-long";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { userRoutes }, { productionRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/users/users.routes.js"),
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
    await server.register(productionRoutes);

    const suffix = randomBytes(4).toString("hex");
    const password = "Test-MultiRole-2026!";
    const mkUser = async (username: string) => (await apiPool!.query(
      "INSERT INTO users(username,password_hash,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,TRUE,FALSE,FALSE) RETURNING id",
      [username, hashPassword(password)]
    )).rows[0];
    const login = async (username: string) => {
      const res = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
      assert.equal(res.statusCode, 200, res.body);
      const setCookie = res.headers["set-cookie"];
      assert.ok(setCookie);
      return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
    };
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

    // Actor: the manager role carries the system permission admin.
    const adminUser = await mkUser("admin-" + suffix);
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [adminUser.id]);
    const adminCookie = await login("admin-" + suffix);

    // A creator that is allowed to create accounts but is not the system permission admin.
    const creator = await mkUser("creator-" + suffix);
    const creatorRole = await mkRole(["users.create", "users.view"]);
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)", [creator.id, creatorRole.id]);
    const creatorCookie = await login("creator-" + suffix);

    // Two roles that each hold half of what the production screen needs.
    const createOnly = await mkRole(["production.create"]);
    const viewOnly = await mkRole(["production.view"]);

    const created = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: adminCookie },
      payload: {
        username: "multi-" + suffix, password, employeeId: null,
        roleCodes: [createOnly.code, viewOnly.code]
      }
    });
    assert.equal(created.statusCode, 201, created.body);
    const createdUser = created.json().data as { id: string; role_codes: string[] };
    assert.deepEqual([...createdUser.role_codes].sort(), [createOnly.code, viewOnly.code].sort());

    const listed = await server.inject({ method: "GET", url: "/api/users", headers: { cookie: adminCookie } });
    assert.equal(listed.statusCode, 200, listed.body);
    const listedUser = (listed.json().data as { username: string; role_codes: string[] }[])
      .find(user => user.username === "multi-" + suffix);
    assert.ok(listedUser, "the created account is listed");
    assert.equal(listedUser.role_codes.length, 2, "both roles are kept on the account");

    // Union of permissions: the production list needs production.view, which comes
    // from the second role only, while production.create comes from the first.
    const multiCookie = await login("multi-" + suffix);
    const productionList = await server.inject({
      method: "GET", url: "/api/production?limit=1", headers: { cookie: multiCookie }
    });
    assert.equal(productionList.statusCode, 200, "production.view from the second role must be effective: " + productionList.body);

    // Duplicate codes collapse into one assignment.
    const duplicated = await server.inject({
      method: "PATCH", url: "/api/users/" + createdUser.id, headers: { cookie: adminCookie },
      payload: { roleCodes: [createOnly.code, viewOnly.code, createOnly.code] }
    });
    assert.equal(duplicated.statusCode, 200, duplicated.body);
    const duplicatedRoles = await apiPool.query("SELECT COUNT(*)::int AS total FROM user_roles WHERE user_id=$1", [createdUser.id]);
    assert.equal(duplicatedRoles.rows[0].total, 2, "a repeated code must not duplicate the assignment");

    // Replacing the set removes the roles that are no longer listed.
    const replaced = await server.inject({
      method: "PATCH", url: "/api/users/" + createdUser.id, headers: { cookie: adminCookie },
      payload: { roleCodes: ["worker"] }
    });
    assert.equal(replaced.statusCode, 200, replaced.body);
    const replacedRoles = await apiPool.query(
      `SELECT r.code FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE ur.user_id=$1 ORDER BY r.code`,
      [createdUser.id]
    );
    assert.deepEqual(replacedRoles.rows.map((row: { code: string }) => row.code), ["worker"]);
    const afterReplace = await server.inject({
      method: "GET", url: "/api/production?limit=1", headers: { cookie: multiCookie }
    });
    assert.equal(afterReplace.statusCode, 403, "permissions must follow the new role set");

    // An empty role list is refused rather than leaving the account with no role.
    const emptyRoles = await server.inject({
      method: "PATCH", url: "/api/users/" + createdUser.id, headers: { cookie: adminCookie },
      payload: { roleCodes: [] }
    });
    assert.equal(emptyRoles.statusCode, 422, emptyRoles.body);

    // Unknown codes are refused with the code that failed.
    const unknownRole = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: adminCookie },
      payload: { username: "ghost-" + suffix, password, employeeId: null, roleCodes: ["worker", "no_such_role"] }
    });
    assert.equal(unknownRole.statusCode, 422, unknownRole.body);
    assert.match(unknownRole.body, /ROLE_NOT_FOUND/);

    // Privileged roles still need the system permission admin, also inside roleCodes[].
    const privilegedByCreator = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: creatorCookie },
      payload: { username: "sneaky-" + suffix, password, employeeId: null, roleCodes: ["worker", "manager"] }
    });
    assert.equal(privilegedByCreator.statusCode, 403, privilegedByCreator.body);
    assert.match(privilegedByCreator.body, /RBAC_ADMIN_REQUIRED/);

    // The plain worker role stays assignable by the same creator.
    const workerOnly = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: creatorCookie },
      payload: { username: "plainworker-" + suffix, password, employeeId: null, roleCodes: ["worker"] }
    });
    assert.equal(workerOnly.statusCode, 201, workerOnly.body);

    // The older single-role field still works.
    const legacyField = await server.inject({
      method: "POST", url: "/api/users", headers: { cookie: creatorCookie },
      payload: { username: "legacy-" + suffix, password, employeeId: null, roleCode: "worker" }
    });
    assert.equal(legacyField.statusCode, 201, legacyField.body);
    assert.deepEqual(legacyField.json().data.role_codes, ["worker"]);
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
