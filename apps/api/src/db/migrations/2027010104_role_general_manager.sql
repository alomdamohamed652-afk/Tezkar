-- The general manager follows the whole system and decides nothing.
-- He gets every reading permission: view, dashboard and print across all modules and
-- reports. He gets no approve, review, reject, sign, create, edit, manage, delete,
-- cancel, pay, settle, transfer, restore, reopen, request or assignment permission.

INSERT INTO roles (code, name, is_system)
VALUES ('general_manager', 'المدير العام', TRUE)
ON CONFLICT (code) DO NOTHING;

-- Grant by action, so a section added later with a view permission is covered without
-- touching this file again (samples.view is granted as soon as it exists).
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'general_manager'
  AND p.action IN ('view', 'dashboard', 'print')
ON CONFLICT DO NOTHING;
