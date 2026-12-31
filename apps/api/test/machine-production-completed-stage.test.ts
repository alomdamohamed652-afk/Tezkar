import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const ordersRoutes = readFileSync(
  new URL("../src/modules/orders/orders.routes.ts", import.meta.url),
  "utf8",
);
const machinePage = readFileSync(
  new URL("../../web/app/machine-production/page.tsx", import.meta.url),
  "utf8",
);

function machinePostSource() {
  const start = ordersRoutes.indexOf('app.post("/api/machine-production"');
  assert.notEqual(start, -1, "machine production endpoint must exist");
  const end = ordersRoutes.indexOf('app.get("/api/machine-production"', start);
  assert.notEqual(end, -1, "machine production endpoint must be followed by its list endpoint");
  return ordersRoutes.slice(start, end);
}

test("machine production on a completed stage is recorded, not rejected", () => {
  const endpoint = machinePostSource();
  // The only remaining hard stops are cancelled stages/orders and draft orders.
  assert.match(endpoint, /stage_status==="CANCELLED"/);
  assert.match(endpoint, /ORDER_NOT_ACTIVE/);
  // A completed stage or order must not throw; it records the quantity and warns.
  assert.doesNotMatch(
    endpoint,
    /stage_status==="COMPLETED"[^}]*throw new AppError/,
    "a completed stage must not be rejected",
  );
  assert.match(endpoint, /machineOverageWarning = s\.stage_status==="COMPLETED"/);
  assert.match(endpoint, /machineOverageWarning = s\.stage_status==="COMPLETED"[\s\S]*?:\s*"الطلبية مكتملة/);
  // The warning travels back with the saved row so the screen can show it after saving.
  assert.match(endpoint, /\.\.\.\(machineOverageWarning\?\{warning:machineOverageWarning\}:\{\}\)/);
});

test("machine production keeps its idempotency guard so a retry cannot double count", () => {
  const endpoint = machinePostSource();
  assert.match(endpoint, /idempotencyKey/);
  assert.match(endpoint, /FROM machine_productions WHERE idempotency_key=\$1 FOR UPDATE/);
  assert.match(endpoint, /idempotentReplay/);
  // No financial recalculation was added around the completed-stage path.
  assert.doesNotMatch(endpoint, /stage_status==="COMPLETED"[\s\S]{0,400}(earning_amount|bonus_amount|deduction_amount)/);
});

test("the machine production screen warns before saving on a completed stage and after saving", () => {
  assert.match(machinePage, /status\?:string/);
  // Before saving: the selected stage is completed -> inline warning, no rejection.
  assert.match(
    machinePage,
    /\{selectedOrderStage\?\.status==="COMPLETED"&&<p role="status" className="alert warning"/,
  );
  assert.ok(machinePage.includes("المرحلة دي مكتملة"));
  // After saving: the server warning is shown and dismissible.
  assert.match(machinePage, /setOverageNotice\(saved\?\.warning \?\? ""\)/);
  assert.match(machinePage, /overageNotice&&<div role="status" aria-live="polite" className="alert warning"/);
  assert.ok(machinePage.includes("إغلاق التنبيه"));
});
