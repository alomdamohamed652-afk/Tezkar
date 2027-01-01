-- The price the manager types for a sample line is what the worker is paid for it, so it
-- lands in the same earnings ledger as approved production: a new entry type, keyed to
-- the sample line, one entry per line.

ALTER TABLE employee_earnings_ledger
  DROP CONSTRAINT IF EXISTS employee_earnings_ledger_entry_type_check;

ALTER TABLE employee_earnings_ledger
  ADD CONSTRAINT employee_earnings_ledger_entry_type_check
  CHECK (entry_type IN ('PRODUCTION_APPROVAL','WORKER_PAYMENT','ADJUSTMENT','SAMPLE_PRODUCTION'));

ALTER TABLE employee_earnings_ledger
  ADD COLUMN IF NOT EXISTS sample_production_line_id UUID REFERENCES sample_production_lines(id);

ALTER TABLE employee_earnings_ledger
  DROP CONSTRAINT IF EXISTS employee_earnings_source_chk;

ALTER TABLE employee_earnings_ledger
  ADD CONSTRAINT employee_earnings_source_chk CHECK (
    (entry_type = 'PRODUCTION_APPROVAL' AND production_entry_id IS NOT NULL AND worker_payment_id IS NULL)
    OR (entry_type = 'WORKER_PAYMENT' AND worker_payment_id IS NOT NULL AND production_entry_id IS NULL)
    OR (entry_type = 'ADJUSTMENT' AND production_entry_id IS NULL AND worker_payment_id IS NULL)
    OR (
      entry_type = 'SAMPLE_PRODUCTION'
      AND sample_production_line_id IS NOT NULL
      AND production_entry_id IS NULL
      AND worker_payment_id IS NULL
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_employee_earnings_sample
  ON employee_earnings_ledger(sample_production_line_id)
  WHERE sample_production_line_id IS NOT NULL;
