-- Tezkar backup system (stage 1: protection + logs). Additive only: new tables, no change to existing tables.
-- backup_pins: one 6-digit PIN per system manager (scrypt hash only, never the PIN itself).
-- backup_runs: immutable log of every backup-page operation, with no secrets. Never cleaned by audit retention.
CREATE TABLE IF NOT EXISTS backup_pins (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  pin_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  failed_count INTEGER NOT NULL DEFAULT 0,
  lock_level INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  reset_requested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backup_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation TEXT NOT NULL,
  mode TEXT,
  status TEXT NOT NULL CHECK (status IN ('STARTED','SUCCEEDED','FAILED','DENIED')),
  actor_user_id UUID REFERENCES users(id),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error TEXT,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_created ON backup_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_runs_actor ON backup_runs(actor_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS backup_points (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schema_name TEXT NOT NULL UNIQUE,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  table_count INTEGER NOT NULL DEFAULT 0,
  row_count BIGINT NOT NULL DEFAULT 0,
  created_by UUID REFERENCES users(id),
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- backup_settings: small key/value store (scheduler on/off, retry counters). Scheduler is OFF unless a manager enables it with the PIN.
CREATE TABLE IF NOT EXISTS backup_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
