import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const adminUrl = process.env.TEST_DATABASE_URL;
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Any field that would expose money, cost, wages or worker data if it ever leaked into a customer
// response. The portal answers only from a whitelist, so this guard should never fire.
const forbiddenKey = /price|cost|wage|salary|earning|amount|value|rate|profit|margin|worker|employee|net|total_cost/i;

function collectKeys(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, found);
  } else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      found.push(key);
      collectKeys(child, found);
    }
  }
  return found;
}

function assertNoMoneyFields(payload: unknown, where: string) {
  const leaked = collectKeys(payload).filter(key => forbiddenKey.test(key));
  assert.deepEqual(leaked, [], `${where} must not expose money, cost, wage or worker fields`);
}

function assertDisposableDatabaseUrl(value: string) {
  const url = new URL(value);
  assert.ok(url.protocol === "postgres:" || url.protocol === "postgresql:");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase()), "test DB must be local");
  assert.equal(url.pathname.slice(1), "postgres", "test DB admin connection must target disposable admin database postgres");
}

test("customer portal isolates customers, signs order links and never returns money", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  assert.ok(adminUrl);
  assertDisposableDatabaseUrl(adminUrl);
  const name = "tezkar_customer_portal_" + randomBytes(6).toString("hex");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  const target = new URL(adminUrl);
  target.pathname = "/" + name;
  let apiPool: typeof import("../src/db/pool.js").pool | undefined;
  try {
    const migration = spawnSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: apiDir, env: { ...process.env, DATABASE_URL: target.toString() }, encoding: "utf8"
    });
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);

    process.env.DATABASE_URL = target.toString();
    process.env.WEB_ORIGIN = "http://localhost:3000";
    process.env.SESSION_SECRET = "test-only-customer-portal-session-secret";
    process.env.NODE_ENV = "test";

    const [{ default: Fastify }, { default: cookie }, { authRoutes }, { customerPortalRoutes }, { hashPassword }, poolModule] = await Promise.all([
      import("fastify"), import("@fastify/cookie"),
      import("../src/modules/auth/auth.routes.js"),
      import("../src/modules/customer-portal/customer-portal.routes.js"),
      import("../src/modules/auth/auth.service.js"),
      import("../src/db/pool.js")
    ]);
    apiPool = poolModule.pool;
    const app = Fastify();
    await app.register(cookie, { secret: process.env.SESSION_SECRET });
    app.setErrorHandler((error, _request, reply) => {
      const status = typeof error.statusCode === "number" && error.statusCode < 500 ? error.statusCode : 500;
      reply.code(status).send({ error: { code: error.code ?? "ERROR", message: error.message } });
    });
    await app.register(authRoutes);
    await app.register(customerPortalRoutes);

    try {
      // --- Catalog: the customer role may only ever read its own orders.
      const customerGrants = (await apiPool.query(
        `SELECT p.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id
          WHERE r.code='customer' ORDER BY p.code`
      )).rows.map(r => r.code as string);
      assert.deepEqual(customerGrants, ["customer_portal.message.send_own", "customer_portal.view_own"]);
      const managerGrants = (await apiPool.query(
        `SELECT p.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id
          WHERE r.code='manager' AND p.code LIKE 'customer_portal.%' ORDER BY p.code`
      )).rows.map(r => r.code as string);
      assert.deepEqual(managerGrants, ["customer_portal.link.create", "customer_portal.manage", "customer_portal.message.reply", "customer_portal.message.view", "customer_portal.view"]);

      // --- Fixtures: catalog rows the orders and delivery documents need.
      const unitId = (await apiPool.query("INSERT INTO units(code,name) VALUES($1,$2) RETURNING id", ["UNT-CP-" + randomBytes(3).toString("hex"), "قطعة"]).catch(async () =>
        apiPool!.query("INSERT INTO units(name) VALUES($1) RETURNING id", ["قطعة"]))).rows[0].id as string;
      const warehouseId = (await apiPool.query("INSERT INTO warehouses(name) VALUES($1) RETURNING id", ["مخزن البوابة"])).rows[0].id as string;
      const locationId = (await apiPool.query("INSERT INTO warehouse_locations(warehouse_id,code,name) VALUES($1,$2,$3) RETURNING id", [warehouseId, "A1", "رف A1"])).rows[0].id as string;
      const mkProduct = async (label: string) => (await apiPool.query(
        "INSERT INTO products(name,product_type,unit_id) VALUES($1,'FINISHED_GOOD',$2) RETURNING id, code, name",
        [label, unitId]
      )).rows[0];
      const productA = await mkProduct("منتج البوابة أ");
      const productB = await mkProduct("منتج البوابة ب");

      const managerEmployee = (await apiPool.query("INSERT INTO employees(full_name) VALUES($1) RETURNING id", ["مدير بوابة العملاء"])).rows[0].id as string;
      const managerPassword = "Test-Portal-Mgr-2026!";
      const managerUsername = "portal-mgr-" + randomBytes(4).toString("hex");
      const managerUserId = (await apiPool.query(
        "INSERT INTO users(username,password_hash,employee_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
        [managerUsername, hashPassword(managerPassword), managerEmployee]
      )).rows[0].id as string;
      await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='manager'", [managerUserId]);

      const mkCustomerUser = async (customerId: string | null, password: string) => {
        const username = "portal-cus-" + randomBytes(4).toString("hex");
        const id = (await apiPool.query(
          "INSERT INTO users(username,password_hash,customer_id,is_active,is_bootstrap,must_complete_setup) VALUES($1,$2,$3,TRUE,FALSE,FALSE) RETURNING id",
          [username, hashPassword(password), customerId]
        )).rows[0].id as string;
        await apiPool.query("INSERT INTO user_roles(user_id,role_id) SELECT $1,id FROM roles WHERE code='customer'", [id]);
        return username;
      };

      async function login(username: string, password: string) {
        const response = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } });
        assert.equal(response.statusCode, 200, response.body);
        const setCookie = response.headers["set-cookie"];
        assert.ok(setCookie);
        return (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0];
      }

      const managerCookie = await login(managerUsername, managerPassword);

      // --- Staff create customers through the API.
      const createCustomer = async (customerName: string) => {
        const response = await app.inject({
          method: "POST", url: "/api/customers", headers: { cookie: managerCookie },
          payload: { name: customerName }
        });
        assert.equal(response.statusCode, 201, response.body);
        return response.json().data as { id: string; code: string; name: string };
      };
      const customerA = await createCustomer("عميل البوابة الأول");
      const customerB = await createCustomer("عميل البوابة الثاني");
      assert.match(customerA.code, /^CUS-\d{6}$/);

      const passwordA = "Test-Portal-Cus-A-2026!";
      const passwordB = "Test-Portal-Cus-B-2026!";
      const passwordNoLink = "Test-Portal-Cus-N-2026!";
      const userA = await mkCustomerUser(customerA.id, passwordA);
      const userB = await mkCustomerUser(customerB.id, passwordB);
      const userNoLink = await mkCustomerUser(null, passwordNoLink);

      const mkOrder = async (orderName: string, customerId: string | null, code?: string) => (await apiPool.query(
        "INSERT INTO production_orders(code,order_name,customer_name,customer_id,status,created_by) VALUES(COALESCE($1,'ORD-'||lpad(nextval('order_code_seq')::text,8,'0')),$2,$3,$4,'IN_PROGRESS',$5) RETURNING id, code",
        [code ?? null, orderName, customerId ? orderName : null, customerId, managerUserId]
      )).rows[0] as { id: string; code: string };

      const orderA = await mkOrder("طلبية العميل الأول", customerA.id);
      const orderB = await mkOrder("طلبية العميل الثاني", customerB.id);
      await apiPool.query("INSERT INTO production_order_lines(order_id,product_id,quantity,unit_id) VALUES($1,$2,100,$3)", [orderA.id, productA.id, unitId]);
      await apiPool.query("INSERT INTO production_order_lines(order_id,product_id,quantity,unit_id) VALUES($1,$2,50,$3)", [orderA.id, productB.id, unitId]);
      await apiPool.query("INSERT INTO production_order_lines(order_id,product_id,quantity,unit_id) VALUES($1,$2,10,$3)", [orderB.id, productA.id, unitId]);

      // One released delivery of 40 of product A, one draft document that must stay invisible.
      const releasedId = (await apiPool.query(
        "INSERT INTO delivery_permissions(code,destination,status,order_id,created_by,released_at,officer_name) VALUES($1,$2,'RELEASED',$3,$4,now(),$5) RETURNING id",
        ["DEL-CP-REL-" + randomBytes(3).toString("hex"), "عميل البوابة الأول", orderA.id, managerUserId, "مسؤول التسليم"]
      )).rows[0].id as string;
      await apiPool.query(
        "INSERT INTO delivery_permission_lines(delivery_permission_id,product_id,warehouse_id,location_id,quantity,unit_id) VALUES($1,$2,$3,$4,40,$5)",
        [releasedId, productA.id, warehouseId, locationId, unitId]
      );
      const draftId = (await apiPool.query(
        "INSERT INTO delivery_permissions(code,destination,status,order_id,created_by) VALUES($1,$2,'DRAFT',$3,$4) RETURNING id",
        ["DEL-CP-DRF-" + randomBytes(3).toString("hex"), "مسودة", orderA.id, managerUserId]
      )).rows[0].id as string;
      await apiPool.query(
        "INSERT INTO delivery_permission_lines(delivery_permission_id,product_id,warehouse_id,location_id,quantity,unit_id) VALUES($1,$2,$3,$4,99,$5)",
        [draftId, productB.id, warehouseId, locationId, unitId]
      );

      const cookieA = await login(userA, passwordA);
      const cookieB = await login(userB, passwordB);
      const cookieNoLink = await login(userNoLink, passwordNoLink);

      // --- Isolation: each customer sees only its own order.
      const listA = await app.inject({ method: "GET", url: "/api/customer-portal/orders", headers: { cookie: cookieA } });
      assert.equal(listA.statusCode, 200, listA.body);
      assert.deepEqual(listA.json().data.map((x: { code: string }) => x.code), [orderA.code]);
      assertNoMoneyFields(listA.json().data, "customer order list");

      const listB = await app.inject({ method: "GET", url: "/api/customer-portal/orders", headers: { cookie: cookieB } });
      assert.equal(listB.statusCode, 200, listB.body);
      assert.deepEqual(listB.json().data.map((x: { code: string }) => x.code), [orderB.code]);

      // Another customer's order answers exactly like a missing one, so codes cannot be probed.
      const foreign = await app.inject({ method: "GET", url: "/api/customer-portal/orders/" + orderB.code, headers: { cookie: cookieA } });
      assert.equal(foreign.statusCode, 404, foreign.body);
      const missing = await app.inject({ method: "GET", url: "/api/customer-portal/orders/ORD-99999999", headers: { cookie: cookieA } });
      assert.equal(missing.statusCode, 404, missing.body);
      assert.equal(foreign.json().error.code, missing.json().error.code);

      // --- Progress, per-product remaining and delivery documents.
      const detailA = await app.inject({ method: "GET", url: "/api/customer-portal/orders/" + orderA.code, headers: { cookie: cookieA } });
      assert.equal(detailA.statusCode, 200, detailA.body);
      const detail = detailA.json().data;
      assertNoMoneyFields(detail, "customer order detail");
      assert.equal(detail.code, orderA.code);
      assert.deepEqual(Object.keys(detail).sort(), [
        "code", "deliveryDocuments", "deliveryStartDate", "dueDate", "lastDeliveryDate",
        "lines", "orderDate", "orderName", "progress", "status"
      ]);
      assert.equal(detail.progress.required, 150);
      assert.equal(detail.progress.delivered, 40);
      assert.equal(detail.progress.percent, 26.7);
      const lineA = detail.lines.find((x: { productCode: string }) => x.productCode === productA.code);
      const lineB = detail.lines.find((x: { productCode: string }) => x.productCode === productB.code);
      assert.deepEqual(Object.keys(lineA).sort(), ["delivered", "ordered", "productCode", "productName", "remaining"]);
      assert.equal(lineA.ordered, 100);
      assert.equal(lineA.delivered, 40);
      assert.equal(lineA.remaining, 60);
      assert.equal(lineB.remaining, 50);
      assert.equal(detail.deliveryDocuments.length, 1, "only released or ready documents are visible");
      assert.equal(detail.deliveryDocuments[0].status, "RELEASED");
      assert.equal(detail.deliveryDocuments[0].officerName, "مسؤول التسليم");
      assert.equal(detail.deliveryDocuments[0].lines[0].quantity, 40);

      // --- One delivery document, opened by its code. Same isolation, and the
      // document carries the note fields only: never a money column.
      const documentA = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/" + detail.deliveryDocuments[0].code, headers: { cookie: cookieA }
      });
      assert.equal(documentA.statusCode, 200, documentA.body);
      const document = documentA.json().data;
      assert.deepEqual(Object.keys(document).sort(), [
        "code", "createdAt", "destination", "details", "lines", "notes", "officerName",
        "orderCode", "orderName", "pieceCount", "receiverName", "releasedAt", "sampleQuantity", "status", "totalWeight"
      ]);
      assert.equal(document.code, detail.deliveryDocuments[0].code);
      assert.equal(document.orderCode, orderA.code);
      assert.equal(document.officerName, "مسؤول التسليم");
      assert.equal(document.lines.length, 1);
      assert.equal(document.lines[0].productCode, productA.code);
      assert.equal(document.lines[0].quantity, 40);
      assert.equal(document.receiverName, null, "a document issued before the column keeps a blank receiver line");
      assertNoMoneyFields(document, "customer delivery document");

      // A named receiver comes back with the document, like the officer's name.
      const namedCode = "DEL-CP-RCV-" + randomBytes(3).toString("hex");
      await apiPool.query(
        "INSERT INTO delivery_permissions(code,destination,status,order_id,created_by,released_at,officer_name,receiver_name) VALUES($1,$2,'RELEASED',$3,$4,now(),$5,$6)",
        [namedCode, "عميل البوابة الأول", orderA.id, managerUserId, "مسؤول التسليم", "محمد المستلم"]
      );
      const namedDocument = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/" + namedCode, headers: { cookie: cookieA }
      });
      assert.equal(namedDocument.statusCode, 200, namedDocument.body);
      assert.equal(namedDocument.json().data.receiverName, "محمد المستلم");
      const namedInOrder = await app.inject({
        method: "GET", url: "/api/customer-portal/orders/" + orderA.code, headers: { cookie: cookieA }
      });
      const namedSummary = namedInOrder.json().data.deliveryDocuments.find((x: { code: string }) => x.code === namedCode);
      assert.equal(namedSummary.receiverName, "محمد المستلم");
      assert.equal(
        namedInOrder.json().data.deliveryDocuments.find((x: { code: string }) => x.code === document.code).receiverName,
        null
      );

      // A draft document is not a customer document.
      const draftCode = (await apiPool.query("SELECT code FROM delivery_permissions WHERE id=$1", [draftId])).rows[0].code as string;
      const draftDocument = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/" + draftCode, headers: { cookie: cookieA }
      });
      assert.equal(draftDocument.statusCode, 404, draftDocument.body);

      // Another customer's document answers exactly like a missing one.
      const foreignDocument = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/" + document.code, headers: { cookie: cookieB }
      });
      assert.equal(foreignDocument.statusCode, 404, foreignDocument.body);
      const missingDocument = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/DEL-99999999", headers: { cookie: cookieA }
      });
      assert.equal(missingDocument.statusCode, 404, missingDocument.body);
      assert.equal(foreignDocument.json().error.code, missingDocument.json().error.code);

      // An account with no customer link cannot read any document.
      const noLinkDocument = await app.inject({
        method: "GET", url: "/api/customer-portal/deliveries/" + document.code, headers: { cookie: cookieNoLink }
      });
      assert.equal(noLinkDocument.statusCode, 403, noLinkDocument.body);

      // --- A customer account can never reach staff endpoints.
      const customerCannotManage = await app.inject({
        method: "POST", url: "/api/customers", headers: { cookie: cookieA }, payload: { name: "عميل مزيّف" }
      });
      assert.equal(customerCannotManage.statusCode, 403, customerCannotManage.body);
      const customerCannotList = await app.inject({ method: "GET", url: "/api/customers", headers: { cookie: cookieA } });
      assert.equal(customerCannotList.statusCode, 403, customerCannotList.body);
      const customerCannotLink = await app.inject({
        method: "POST", url: "/api/customer-portal/orders/" + orderA.id + "/link", headers: { cookie: cookieA }, payload: {}
      });
      assert.equal(customerCannotLink.statusCode, 403, customerCannotLink.body);

      // An account with no customer link is refused with a clear code instead of an empty list.
      const unlinked = await app.inject({ method: "GET", url: "/api/customer-portal/orders", headers: { cookie: cookieNoLink } });
      assert.equal(unlinked.statusCode, 403, unlinked.body);
      assert.equal(unlinked.json().error.code, "CUSTOMER_LINK_REQUIRED");

      // --- Staff screen data: customers with their order and account counts.
      const staffCustomers = await app.inject({ method: "GET", url: "/api/customers", headers: { cookie: managerCookie } });
      assert.equal(staffCustomers.statusCode, 200, staffCustomers.body);
      const rowA = staffCustomers.json().data.find((c: { id: string }) => c.id === customerA.id);
      assert.equal(rowA.order_count, 1);
      assert.equal(rowA.account_count, 1);

      // --- Manual attach / detach, with a guard against stealing another customer's order.
      const attachToA = await app.inject({
        method: "POST", url: "/api/customers/" + customerA.id + "/orders", headers: { cookie: managerCookie },
        payload: { orderId: orderB.id, attach: true }
      });
      assert.equal(attachToA.statusCode, 409, attachToA.body);
      assert.equal(attachToA.json().error.code, "ORDER_HAS_ANOTHER_CUSTOMER");

      const detach = await app.inject({
        method: "POST", url: "/api/customers/" + customerA.id + "/orders", headers: { cookie: managerCookie },
        payload: { orderId: orderA.id, attach: false }
      });
      assert.equal(detach.statusCode, 200, detach.body);
      const afterDetach = await app.inject({ method: "GET", url: "/api/customer-portal/orders", headers: { cookie: cookieA } });
      assert.deepEqual(afterDetach.json().data, []);

      const reattach = await app.inject({
        method: "POST", url: "/api/customers/" + customerA.id + "/orders", headers: { cookie: managerCookie },
        payload: { orderId: orderA.id, attach: true }
      });
      assert.equal(reattach.statusCode, 200, reattach.body);

      // --- Signed link: opens the same order with no session at all.
      const created = await app.inject({
        method: "POST", url: "/api/customer-portal/orders/" + orderA.id + "/link", headers: { cookie: managerCookie }, payload: { ttlDays: 7 }
      });
      assert.equal(created.statusCode, 201, created.body);
      const token = created.json().data.token as string;
      assert.ok(token.length >= 40);
      assert.equal(created.json().data.url, "/customer/order?token=" + token);
      const stored = (await apiPool.query("SELECT token_hash, customer_id FROM order_access_tokens WHERE order_id=$1", [orderA.id])).rows[0];
      assert.notEqual(stored.token_hash, token, "only the hash is stored");
      assert.equal(stored.customer_id, customerA.id);

      const publicView = await app.inject({ method: "GET", url: "/api/public/order/" + token });
      assert.equal(publicView.statusCode, 200, publicView.body);
      assert.equal(publicView.json().data.code, orderA.code);
      assert.equal(publicView.json().data.progress.percent, 26.7);
      assert.ok(publicView.json().data.sharedUntil);
      assertNoMoneyFields(publicView.json().data, "public order link");
      const usedAt = (await apiPool.query("SELECT last_used_at FROM order_access_tokens WHERE order_id=$1", [orderA.id])).rows[0].last_used_at;
      assert.ok(usedAt, "opening the link records its use");

      const badToken = await app.inject({ method: "GET", url: "/api/public/order/" + "x".repeat(43) });
      assert.equal(badToken.statusCode, 404, badToken.body);

      // Revocation kills the link immediately.
      const links = await app.inject({ method: "GET", url: "/api/customer-portal/orders/" + orderA.id + "/links", headers: { cookie: managerCookie } });
      assert.equal(links.statusCode, 200, links.body);
      assert.equal(links.json().data.length, 1);
      assert.equal(links.json().data[0].token_hash, undefined, "the link list never returns a hash");
      const revoke = await app.inject({ method: "DELETE", url: "/api/customer-portal/links/" + links.json().data[0].id, headers: { cookie: managerCookie } });
      assert.equal(revoke.statusCode, 200, revoke.body);
      const revoked = await app.inject({ method: "GET", url: "/api/public/order/" + token });
      assert.equal(revoked.statusCode, 410, revoked.body);
      assert.equal(revoked.json().error.code, "LINK_REVOKED");
      const revokeAgain = await app.inject({ method: "DELETE", url: "/api/customer-portal/links/" + links.json().data[0].id, headers: { cookie: managerCookie } });
      assert.equal(revokeAgain.statusCode, 404, revokeAgain.body);

      // Expiry is enforced server-side too.
      const shortLived = await app.inject({
        method: "POST", url: "/api/customer-portal/orders/" + orderA.id + "/link", headers: { cookie: managerCookie }, payload: { ttlDays: 1 }
      });
      assert.equal(shortLived.statusCode, 201, shortLived.body);
      const shortToken = shortLived.json().data.token as string;
      await apiPool.query("UPDATE order_access_tokens SET expires_at = now() - interval '1 minute' WHERE order_id=$1 AND revoked_at IS NULL", [orderA.id]);
      const expired = await app.inject({ method: "GET", url: "/api/public/order/" + shortToken });
      assert.equal(expired.statusCode, 410, expired.body);
      assert.equal(expired.json().error.code, "LINK_EXPIRED");

      // --- Audit trail exists for every staff action on the portal.
      const audits = (await apiPool.query(
        "SELECT action FROM audit_log WHERE module='customer_portal' ORDER BY occurred_at"
      )).rows.map(r => r.action as string);
      for (const action of ["create", "attach_order", "detach_order", "create_order_link", "revoke_order_link"]) {
        assert.ok(audits.includes(action), `audit must record ${action}`);
      }
    } finally {
      await app.close();
    }
  } finally {
    if (apiPool) await apiPool.end();
    const cleanup = new pg.Client({ connectionString: adminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
});
