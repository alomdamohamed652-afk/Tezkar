import test from "node:test";
import assert from "node:assert/strict";
import { assertSafeBackupTarget, maskedTarget } from "../src/modules/backup/backup-guard.js";

const prod = "postgresql://postgres.abcprod:pw@aws-0-eu.pooler.supabase.com:6543/postgres";
test("backup target must differ from production", () => {
  assert.throws(() => assertSafeBackupTarget(prod, prod), /نفس قاعدة الإنتاج/);
  assert.throws(() => assertSafeBackupTarget(prod, "postgresql://postgres.abcprod:other@aws-0-eu.pooler.supabase.com:5432/postgres"), /نفس/);
  assert.throws(() => assertSafeBackupTarget("postgresql://postgres:pw@db.abcprod.supabase.co:5432/postgres", "postgresql://postgres:x@db.abcprod.supabase.co:5432/postgres"), /نفس/);
  assert.throws(() => assertSafeBackupTarget(prod, undefined), /غير مُعدّ/);
  assert.throws(() => assertSafeBackupTarget(prod, "mysql://x"), /PostgreSQL/);
  const ok = assertSafeBackupTarget(prod, "postgresql://postgres.abcbackup:pw@aws-0-eu.pooler.supabase.com:6543/postgres");
  assert.equal(ok.user, "postgres.abcbackup");
  assert.ok(!maskedTarget(ok).includes("pw"));
});
