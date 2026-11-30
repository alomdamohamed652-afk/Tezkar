-- Payout accounts and profile data. Additive only; no existing rows are changed.
ALTER TABLE payment_requests ADD COLUMN IF NOT EXISTS beneficiary_name TEXT;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS birth_date DATE;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS birth_place TEXT;
CREATE TABLE IF NOT EXISTS worker_payout_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  method TEXT NOT NULL CHECK (method IN ('VODAFONE_CASH','INSTAPAY','BANK')),
  beneficiary_name TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_worker_payout_accounts_employee ON worker_payout_accounts(employee_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_worker_payout_accounts_default ON worker_payout_accounts(employee_id) WHERE is_default;
