-- Per-employee payroll approval.
-- Additive only: three nullable/defaulted columns on payroll_items, a backfill for
-- items that already belong to an approved or closed period, and a trigger update.
-- No existing value is changed or deleted.
ALTER TABLE payroll_items
  ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (approval_status IN ('DRAFT','APPROVED')),
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id);

-- Items of periods that were already approved or closed are approved items.
UPDATE payroll_items i
   SET approval_status='APPROVED',
       approved_at=COALESCE(i.approved_at,p.approved_at),
       approved_by=COALESCE(i.approved_by,p.approved_by)
  FROM payroll_periods p
 WHERE p.id=i.period_id AND p.status IN ('APPROVED','CLOSED') AND i.approval_status<>'APPROVED';

CREATE INDEX IF NOT EXISTS idx_payroll_items_approval ON payroll_items(period_id,approval_status);

-- Attendance snapshots freeze per item: the item is approved, or its period is.
CREATE OR REPLACE FUNCTION prevent_approved_payroll_attendance_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (
      SELECT 1 FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
      WHERE i.id=NEW.payroll_item_id
        AND (p.status IN ('APPROVED','CLOSED') OR i.approval_status='APPROVED')
    ) THEN
      RAISE EXCEPTION 'Approved payroll attendance snapshots are immutable'
        USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
      WHERE i.id=OLD.payroll_item_id
        AND (p.status IN ('APPROVED','CLOSED') OR i.approval_status='APPROVED')
    ) THEN
      RAISE EXCEPTION 'Approved payroll attendance snapshots are immutable'
        USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  ELSE
    IF EXISTS (
      SELECT 1 FROM payroll_items i JOIN payroll_periods p ON p.id=i.period_id
      WHERE i.id IN (OLD.payroll_item_id,NEW.payroll_item_id)
        AND (p.status IN ('APPROVED','CLOSED') OR i.approval_status='APPROVED')
    ) THEN
      RAISE EXCEPTION 'Approved payroll attendance snapshots are immutable'
        USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
END;
$$;

INSERT INTO schema_migrations(version)
VALUES ('2026120201_payroll_item_approval')
ON CONFLICT(version) DO NOTHING;
