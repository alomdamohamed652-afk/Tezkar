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

test("production log table keeps only the six visible columns and the order name", () => {
  const tableStart = page.indexOf("<table>", page.indexOf('<div className="table-wrap">'));
  assert.notEqual(tableStart, -1, "production log table must exist");
  const head = page.slice(tableStart, page.indexOf("</thead", tableStart));
  const headers = [...head.matchAll(/<th>([^<]*)<\/th>/g)].map(m => m[1]);
  assert.deepEqual(headers.slice(0, 7), ["رقم الإنتاج", "التاريخ", "الطلبية", "الموظف", "المرحلة", "الوردية", "الكمية"]);
  for (const moved of ["سجّله", "اعتمده", "مسؤول الوردية", "المنتج", "نوع الإنتاج"]) {
    assert.ok(!headers.includes(moved), `${moved} must not be a table column`);
  }
  assert.ok(!page.includes("stack-mobile"), "production log must keep its original table layout");
  assert.ok(!page.includes("data-label"), "production log must not add mobile card labels");
});

test("details view carries the recorder, approver, shift leader, product and production type", () => {
  const titleAt = page.indexOf('id="production-details-title"');
  assert.notEqual(titleAt, -1, "production details modal must exist");
  const modal = page.slice(titleAt, page.indexOf("</section>", titleAt));
  const required = ["سجّل السجل", "اعتمد السجل", "مسؤول الوردية", "المنتج", "نوع الإنتاج", "الموظف"];
  for (const label of required) {
    assert.ok(modal.includes(`<span>${label}</span>`), `details view must label ${label}`);
  }
  assert.match(modal, /<span>سجّل السجل<\/span><strong>\{detailsTarget\.submitted_by_name\|\|"—"\}<\/strong>/);
  assert.match(modal, /<span>اعتمد السجل<\/span><strong>\{detailsTarget\.approved_by_name\|\|"—"\}<\/strong>/);
  assert.match(modal, /<span>مسؤول الوردية<\/span><strong>\{detailsTarget\.shift_leader_name\|\|"—"\}<\/strong>/);
  assert.match(modal, /<span>نوع الإنتاج<\/span><strong>\{detailsTarget\.production_type_name\|\|"—"\}<\/strong>/);
  assert.match(modal, /<span>المنتج<\/span><strong>\{detailsTarget\.product_name\|\|"—"\}<\/strong>/);
  assert.ok(!/<span>سجّل السجل<\/span><strong>\{detailsTarget\.employee_name/.test(modal), "recorder must not fall back to the worker");
});

test("approval method comes from the recorded approval audit row, not from a missing name", () => {
  const endpoint = listQuerySource();
  assert.match(endpoint, /LEFT JOIN LATERAL \(/);
  assert.match(endpoint, /FROM audit_log a/);
  assert.match(endpoint, /a\.entity_type='production_entry' AND a\.entity_id=p\.id/);
  assert.match(endpoint, /a\.action IN \('approve','approve_direct'\)/);
  assert.match(endpoint, /ORDER BY a\.occurred_at DESC LIMIT 1/);
  assert.match(endpoint, /latest_approval\.action AS approval_source/);

  const titleAt = page.indexOf('id="production-details-title"');
  const modal = page.slice(titleAt, page.indexOf("</section>", titleAt));
  assert.ok(modal.includes("<span>طريقة الاعتماد</span>"), "details view must label the approval method");
  // The three states are driven by status + the recorded audit action.
  assert.match(modal, /detailsTarget\.approval_source==="approve_direct"\?"اعتماد فوري عند التسجيل"/);
  assert.match(modal, /detailsTarget\.approval_source==="approve"\?"اعتماد يدوي"/);
  assert.match(modal, /:"غير محدد المصدر"/);
  assert.match(modal, /detailsTarget\.status==="PENDING"\?"لم يُعتمد بعد"/);
  // Never decide the method from whether the approver name is empty.
  assert.ok(!/طريقة الاعتماد<\/span><strong>\{detailsTarget\.approved_by_name/.test(modal));
});
