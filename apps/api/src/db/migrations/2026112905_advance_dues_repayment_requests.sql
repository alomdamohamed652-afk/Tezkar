-- طلب سداد سلفة من المستحقات: العامل يطلب، الإدارة توافق أو ترفض. لا يتغير أي رصيد قبل الموافقة.
-- لا تعديل في جداول موجودة؛ جدول جديد وصلاحيتان فقط. آمن لإعادة التشغيل.
CREATE TABLE IF NOT EXISTS advance_dues_repayment_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id),
  advance_id UUID NOT NULL REFERENCES advance_requests(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  requested_by UUID NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by UUID REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  settlement_id UUID REFERENCES employee_earnings_settlements(id),
  advance_repayment_id UUID REFERENCES advance_repayments(id),
  CHECK ((status='APPROVED') = (settlement_id IS NOT NULL))
);

-- طلب واحد معلق لكل سلفة.
CREATE UNIQUE INDEX IF NOT EXISTS uq_advance_dues_repayment_pending
  ON advance_dues_repayment_requests(advance_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS idx_advance_dues_repayment_employee
  ON advance_dues_repayment_requests(employee_id, requested_at DESC);

INSERT INTO permissions(code,module,entity,action,scope) VALUES
 ('advances.dues_repay.request_own','payroll','advance_dues_repayment','request','own'),
 ('advances.dues_repay.decide','payroll','advance_dues_repayment','decide','all')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code='advances.dues_repay.request_own'
WHERE r.code IN ('worker','shift_leader')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.code='advances.dues_repay.decide'
WHERE r.code IN ('admin','manager')
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('2026112905_advance_dues_repayment_requests') ON CONFLICT(version) DO NOTHING;
