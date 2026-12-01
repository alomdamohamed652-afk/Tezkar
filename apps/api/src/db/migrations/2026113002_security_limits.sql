CREATE TABLE IF NOT EXISTS security_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('account_device','account','device')),
  username TEXT,
  device_id TEXT,
  ip_address INET,
  reason TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('auto','manual')),
  level INTEGER NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  released_at TIMESTAMPTZ,
  released_by UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS security_blocks_active_idx ON security_blocks (kind, expires_at) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS security_blocks_created_idx ON security_blocks (created_at DESC);
ALTER TABLE security_blocks ENABLE ROW LEVEL SECURITY;

ALTER TABLE auth_login_attempts
  ADD COLUMN IF NOT EXISTS lock_level INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS level_updated_at TIMESTAMPTZ;
