import test from "node:test";
import assert from "node:assert/strict";
import { MAX_RESTORE_POINTS, planNewRestorePoint, snapshotSchemaName } from "../src/modules/backup/backup-points.js";

test("two restore points; a third replaces the oldest only after the new one is verified", () => {
  assert.equal(MAX_RESTORE_POINTS, 2);
  const a = { id: "a", schemaName: "snapshot_a", createdAt: new Date("2026-11-01") };
  const b = { id: "b", schemaName: "snapshot_b", createdAt: new Date("2026-11-10") };
  assert.deepEqual(planNewRestorePoint([]), { action: "create" });
  assert.deepEqual(planNewRestorePoint([a]), { action: "create" });
  const plan = planNewRestorePoint([b, a]);
  assert.equal(plan.action, "replace_oldest");
  assert.equal(plan.action === "replace_oldest" && plan.oldest.id, "a");
  assert.equal(plan.action === "replace_oldest" && plan.dropOnlyAfterNewVerified, true);
  assert.equal(snapshotSchemaName(new Date("2026-11-29T06:15:09Z")), "snapshot_20261129_061509");
});
