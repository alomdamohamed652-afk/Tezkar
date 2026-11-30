-- Maintenance mode: a single-row switch. Additive only. Off by default.
CREATE TABLE IF NOT EXISTS maintenance_mode (
  id          BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  message     TEXT,
  enabled_by  UUID REFERENCES users(id),
  enabled_at  TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO maintenance_mode(id, enabled) VALUES (TRUE, FALSE) ON CONFLICT (id) DO NOTHING;

INSERT INTO permissions(code,module,entity,action,scope) VALUES
 ('system.maintenance.manage','system','maintenance','manage','all')
ON CONFLICT(code) DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
WHERE r.code = 'manager' AND p.code = 'system.maintenance.manage'
ON CONFLICT DO NOTHING;
