import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const routes = readFileSync(
  new URL("../src/modules/production/production.routes.ts", import.meta.url),
  "utf8",
);
const page = readFileSync(
  new URL("../../web/app/production/page.tsx", import.meta.url),
  "utf8",
);

function listQuerySource() {
  const start = routes.indexOf('app.get("/api/production"');
  assert.notEqual(start, -1, "production list endpoint must exist");
  const end = routes.indexOf('app.get("/api/production/my"', start);
  assert.notEqual(end, -1, "list endpoint must precede /api/production/my");
  return routes.slice(start, end);
}

test("production log resolves the order name from the order stage without inventing one", () => {
  const endpoint = listQuerySource();
  assert.match(endpoint, /LEFT JOIN order_stages os_order ON os_order\.id=p\.order_stage_id/);
  assert.match(endpoint, /LEFT JOIN production_orders po_order ON po_order\.id=os_order\.order_id/);
  assert.match(endpoint, /po_order\.order_name AS order_name/);
  assert.match(endpoint, /po_order\.code AS order_code/);
  // LEFT JOINs keep a record visible when it has no order; the API must not substitute a placeholder name.
  assert.doesNotMatch(endpoint, /COALESCE\(\s*po_order\.order_name\s*,/);
});

test("production log reports the real creator, separate from the worker and the approver", () => {
  const endpoint = listQuerySource();
  // Worker (whose name the production is recorded for) stays p.employee_id.
  assert.match(endpoint, /p\.employee_id/);
  // Creator comes from the submitting user account, never from the worker column.
  assert.match(endpoint, /LEFT JOIN users submitter ON submitter\.id=p\.submitted_by/);
  assert.match(endpoint, /LEFT JOIN employees submitter_employee ON submitter_employee\.id=submitter\.employee_id/);
  assert.match(
    endpoint,
    /COALESCE\(submitter_employee\.full_name,submitter\.username\) AS submitted_by_name/,
  );
  // Approver is a separate identity, resolved from approved_by.
  assert.match(endpoint, /LEFT JOIN users approver ON approver\.id=p\.approved_by/);
  assert.match(
    endpoint,
    /COALESCE\(approver_employee\.full_name,approver\.username\) AS approved_by_name/,
  );
  // An unknown creator must stay unknown: no fallback to the worker or a literal placeholder.
  assert.doesNotMatch(endpoint, /COALESCE\([^)]*submitted_by_name[^)]*p\.responsible_name/);
  assert.doesNotMatch(endpoint, /submitted_by_name[^\n]*'(غير معروف|unknown|—)'/);
});

test("production log table shows order, worker, recorder and approver as separate columns", () => {
  const tableStart = page.indexOf("<table>", page.indexOf('<div className="table-wrap">'));
  assert.notEqual(tableStart, -1, "production log table must exist");
  const head = page.slice(tableStart, page.indexOf("</thead", tableStart));
  for (const label of ["الطلبية", "باسم العامل", "سجّله", "اعتمده", "مسؤول الوردية"]) {
    assert.ok(head.includes(`<th>${label}</th>`), `missing header ${label}`);
  }
  const orderIndex = head.indexOf("<th>الطلبية</th>");
  const workerIndex = head.indexOf("<th>باسم العامل</th>");
  const recorderIndex = head.indexOf("<th>سجّله</th>");
  const approverIndex = head.indexOf("<th>اعتمده</th>");
  const leaderIndex = head.indexOf("<th>مسؤول الوردية</th>");
  assert.ok(orderIndex < workerIndex && workerIndex < recorderIndex && recorderIndex < approverIndex && approverIndex < leaderIndex);
  // The existing table layout is kept as-is: no card/stack treatment was added for these columns.
  assert.ok(!page.includes("stack-mobile"), "production log must keep its original table layout");
  assert.ok(!page.includes("data-label"), "production log must not add mobile card labels");
  assert.match(page, /\{x\.order_name\?/);
  assert.match(page, /\{x\.submitted_by_name\|\|/);
  assert.match(page, /\{x\.approved_by_name\|\|/);
  assert.match(page, /\{x\.employee_name\}/);
});
