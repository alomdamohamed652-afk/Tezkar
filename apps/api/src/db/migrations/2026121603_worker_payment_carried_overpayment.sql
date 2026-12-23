-- A settlement that pays the worker more than the approved production covers carries the
-- difference on the worker's account. Until now that fact existed only in the payment's notes
-- text, so any rule that had to act on it had to match Arabic words in a free-text column.
-- This adds an explicit amount, backfills it once from the notes the carry flow wrote, and
-- leaves it at 0 for every ordinary settlement.
--
-- Safe to run twice: the column is added only when missing and the backfill only fills rows
-- that are still 0.

ALTER TABLE worker_payments
  ADD COLUMN IF NOT EXISTS carried_overpayment_amount NUMERIC(14,2) NOT NULL DEFAULT 0;

UPDATE worker_payments
   SET carried_overpayment_amount = ROUND(
         (regexp_match(notes, 'زيادة تسوية مرحّلة على حساب العامل: ([0-9]+(\.[0-9]+)?)'))[1]::numeric, 2)
 WHERE carried_overpayment_amount = 0
   AND notes LIKE '%زيادة تسوية مرحّلة على حساب العامل%'
   AND (regexp_match(notes, 'زيادة تسوية مرحّلة على حساب العامل: ([0-9]+(\.[0-9]+)?)'))[1] IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_worker_payments_carried
  ON worker_payments(employee_id) WHERE carried_overpayment_amount > 0;
