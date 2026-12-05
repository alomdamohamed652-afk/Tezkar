// Audit retention. Only generic technical rows and auth session rows are ever removed.
// Business rows (every domain-specific audit entry), backup rows, and settlement/dues logs are never matched.
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }> };

export const TECH_OK_DAYS = 14;      // successful technical rows (api_request) incl. profile/session reads
export const TECH_FAILED_DAYS = 30;  // failed technical rows
export const AUTH_DAYS = 30;         // login / logout / login_failed

// A row is eligible only if it matches exactly one of these shapes. Backup-related routes are excluded explicitly.
const ELIGIBLE = `(
  (entity_type='api_request' AND module NOT ILIKE '%backup%'
     AND ((COALESCE(metadata->>'failed','false')<>'true' AND occurred_at < now() - make_interval(days => $1))
       OR (COALESCE(metadata->>'failed','false')='true' AND occurred_at < now() - make_interval(days => $2))))
  OR (module='auth' AND action IN ('login','logout','login_failed') AND occurred_at < now() - make_interval(days => $3))
)`;
const PARAMS = [TECH_OK_DAYS, TECH_FAILED_DAYS, AUTH_DAYS];

export async function previewAuditCleanup(db: Q) {
  const r = await db.query(
    `SELECT COUNT(*)::int AS eligible,
            COUNT(*) FILTER (WHERE entity_type='api_request')::int AS technical,
            COUNT(*) FILTER (WHERE module='auth')::int AS auth,
            MIN(occurred_at) AS oldest
       FROM audit_log WHERE ${ELIGIBLE}`, PARAMS);
  const total = await db.query("SELECT COUNT(*)::int AS n FROM audit_log");
  return { ...r.rows[0], totalRows: total.rows[0]?.n, retentionDays: { technicalOk: TECH_OK_DAYS, technicalFailed: TECH_FAILED_DAYS, auth: AUTH_DAYS } };
}

// Deletes in small batches so it never holds a long lock. Returns the number of rows removed.
export async function runAuditCleanup(db: Q, batch = 2000, maxBatches = 200): Promise<number> {
  let removed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const r = await db.query(
      `DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE ${ELIGIBLE} ORDER BY id LIMIT ${Math.trunc(batch)})`, PARAMS);
    const n = r.rowCount ?? 0;
    removed += n;
    if (n < batch) break;
  }
  return removed;
}
