-- Responsibility tags ("الجودة", "الحسابات", "المخزن") that sit next to a person's name instead
-- of widening their role. One employee can carry several tags, and a tag can be used as a
-- notification audience so a message reaches everyone who owns that responsibility.

CREATE TABLE IF NOT EXISTS employee_tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS employee_tags_name_key ON employee_tags (lower(name));

CREATE TABLE IF NOT EXISTS employee_tag_assignments (
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES employee_tags(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, tag_id)
);

CREATE INDEX IF NOT EXISTS employee_tag_assignments_tag_idx ON employee_tag_assignments (tag_id);

INSERT INTO permissions (code, module, entity, action, scope)
VALUES ('employees.tags.manage', 'employees', 'employee_tag', 'manage', 'all')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE p.code = 'employees.tags.manage'
  AND r.code IN ('admin', 'manager')
ON CONFLICT DO NOTHING;
