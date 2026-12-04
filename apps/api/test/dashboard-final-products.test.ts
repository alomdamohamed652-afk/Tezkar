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

// The dashboard product-analytics pickers list every final product that has production, with
// no cap: order line items, the final output of an order stage (explicit flag, or the last
// stage when nothing is flagged), and products registered as finished goods. Intermediate
// stage outputs, materials, inactive products and products without production stay out.
test("dashboard filter options list final products that have production", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const databaseName = "tezkar_dash_final_" + randomBytes(6).toString("hex");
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
    process.env.SESSION_SECRET = "test-only-dashboard-final-products-secret-32";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { dashboardRoutes }, { hashPassword }, poolModule] =
      await Promise.all([
        import("fastify"),
        import("@fastify/cookie"),
        import("../src/modules/auth/auth.routes.js"),
        import("../src/modules/dashboard/dashboard.routes.js"),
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
    await server.register(dashboardRoutes);

    const suffix = randomBytes(4).toString("hex");
    const password = "Test-Dashboard-Final-2026!";
    const user = (await apiPool.query(
      "INSERT INTO users(username,password_hash,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,TRUE,FALSE,FALSE) RETURNING id",
      ["dashboard-" + suffix, hashPassword(password)]
    )).rows[0];
    await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [user.id]);

    const login = await server.inject({ method: "POST", url: "/api/auth/login", payload: { username: "dashboard-" + suffix, password } });
    assert.equal(login.statusCode, 200, login.body);
    const setCookie = login.headers["set-cookie"];
    assert.ok(setCookie);
    const cookieHeader = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];

    const unit = (await apiPool.query("SELECT id FROM units WHERE code='PCS' LIMIT 1")).rows[0];
    assert.ok(unit, "seeded unit PCS must exist");
    const wageType = (await apiPool.query("SELECT id,code,method FROM wage_types WHERE method='PER_PIECE' LIMIT 1")).rows[0];
    assert.ok(wageType, "seeded per-piece wage type must exist");
    const employee = (await apiPool.query("INSERT INTO employees(full_name) VALUES('عامل اختبار الداشبورد') RETURNING id")).rows[0];
    const rateGroup = (await apiPool.query("INSERT INTO rate_groups(name) VALUES('مجموعة اختبار الداشبورد') RETURNING id")).rows[0];
    const shift = (await apiPool.query(
      "INSERT INTO shifts(name,start_time,end_time,rate_group_id) VALUES('وردية اختبار','08:00','16:00',$1) RETURNING id",
      [rateGroup.id]
    )).rows[0];

    const mkProduct = async (name: string, type: string, active = true) => (await apiPool.query(
      "INSERT INTO products(name,product_type,unit_id,is_active) VALUES($1,$2,$3,$4) RETURNING id",
      [name, type, unit.id, active]
    )).rows[0].id;
    const mkStage = async (name: string) => (await apiPool.query("INSERT INTO stages(name) VALUES($1) RETURNING id", [name])).rows[0].id;
    const mkOrder = async (name: string) => (await apiPool.query(
      "INSERT INTO production_orders(order_name,created_by,status) VALUES($1,$2,'IN_PROGRESS') RETURNING id",
      [name, user.id]
    )).rows[0].id;
    const mkStageRow = async (orderId: string, stageId: string, seq: number, outputProductId: string, isFinal: boolean) => apiPool!.query(
      "INSERT INTO order_stages(order_id,stage_id,sequence_no,output_product_id,is_final_product,status) VALUES($1,$2,$3,$4,$5,'IN_PROGRESS')",
      [orderId, stageId, seq, outputProductId, isFinal]
    );
    const mkEntry = async (productId: string, stageId: string) => apiPool!.query(
      `INSERT INTO production_entries(
         employee_id,product_id,stage_id,shift_id,work_date,quantity,unit_id,rate_snapshot,
         wage_type_id,wage_type_code_snapshot,wage_type_method_snapshot,earning_amount,
         status,submitted_by,approved_by,approved_at)
       VALUES($1,$2,$3,$4,CURRENT_DATE,10,$5,10,$6,$7,$8,100,'APPROVED',$9,$9,now())`,
      [employee.id, productId, stageId, shift.id, unit.id, wageType.id, wageType.code, wageType.method, user.id]
    );

    // 1) Explicit final stage output, with production.
    const flaggedFinal = await mkProduct("منتج نهائي بعلامة", "FINISHED_GOOD");
    // 2) Ordered line item that never appears on a stage, with production.
    const orderedProduct = await mkProduct("منتج في أمر الشغل", "FINISHED_GOOD");
    // 3) Intermediate stage output, registered as a finished good by mistake (the live case:
    //    semi-finished boxes carry the finished-good type but are recorded as a middle stage).
    const intermediate = await mkProduct("بين بوكس جاهز للتكييس", "FINISHED_GOOD");
    // 4) Last stage output on an order where nothing is flagged, with production.
    const derivedFinal = await mkProduct("منتج نهائي بالمرحلة الأخيرة", "FINISHED_GOOD");
    // 5) Active material that is neither ordered nor a stage output.
    const material = await mkProduct("حبر أبيض UV هارد", "RAW_MATERIAL");
    // 6) Inactive final product.
    const inactiveFinal = await mkProduct("منتج نهائي موقوف", "FINISHED_GOOD", false);
    // 7) Registered finished good with no production at all.
    const registeredOnly = await mkProduct("كارتون هدايا", "FINISHED_GOOD");

    const orderA = await mkOrder("أمر بعلامة نهائي");
    await apiPool.query(
      "INSERT INTO production_order_lines(order_id,product_id,quantity,unit_id) VALUES($1,$2,10,$3)",
      [orderA, orderedProduct, unit.id]
    );
    const intermediateStage = await mkStage("مرحلة وسيطة");
    const finalStage = await mkStage("مرحلة نهائية");
    await mkStageRow(orderA, intermediateStage, 1, intermediate, false);
    await mkStageRow(orderA, finalStage, 2, flaggedFinal, true);

    const orderB = await mkOrder("أمر بالمرحلة الأخيرة");
    const materialStage = await mkStage("مرحلة أولى");
    const lastStage = await mkStage("مرحلة أخيرة بدون علامة");
    await mkStageRow(orderB, materialStage, 1, material, false);
    await mkStageRow(orderB, lastStage, 2, derivedFinal, false);

    // Inactive final product sits on its own order so only the active filter excludes it.
    const orderC = await mkOrder("أمر منتج موقوف");
    const inactiveStage = await mkStage("مرحلة المنتج الموقوف");
    await mkStageRow(orderC, inactiveStage, 1, inactiveFinal, true);

    // Production for the final products, and for the intermediate one so its exclusion is
    // about being an intermediate output, not about missing production.
    await mkEntry(flaggedFinal, finalStage);
    await mkEntry(orderedProduct, finalStage);
    await mkEntry(derivedFinal, lastStage);
    await mkEntry(intermediate, intermediateStage);
    await mkEntry(material, materialStage);
    await mkEntry(inactiveFinal, inactiveStage);

    const res = await server.inject({ method: "GET", url: "/api/dashboard/filter-options", headers: { cookie: cookieHeader } });
    assert.equal(res.statusCode, 200, res.body);
    const names: string[] = JSON.parse(res.body).data.products.map((p: { name: string }) => p.name);

    assert.deepEqual(
      [...names].sort(),
      ["منتج في أمر الشغل", "منتج نهائي بعلامة", "منتج نهائي بالمرحلة الأخيرة"].sort(),
      "final products list mismatch"
    );
    assert.ok(names.includes("منتج نهائي بعلامة"), "explicit final stage output must be listed");
    assert.ok(names.includes("منتج في أمر الشغل"), "order line item must be listed");
    assert.ok(names.includes("منتج نهائي بالمرحلة الأخيرة"), "last stage output without a flag must be listed");
    assert.ok(!names.includes("بين بوكس جاهز للتكييس"), "an intermediate stage output stays out even when registered as a finished good");
    assert.ok(!names.includes("حبر أبيض UV هارد"), "material must be excluded");
    assert.ok(!names.includes("منتج نهائي موقوف"), "inactive product must be excluded");
    assert.ok(!names.includes("كارتون هدايا"), "a final product without production must be excluded");
    void registeredOnly;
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
