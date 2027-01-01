-- An administrator can send a notification himself: a title, a message, the page it opens
-- when the recipient taps it, and who receives it (everyone, one role, or one user).

ALTER TABLE user_notifications ADD COLUMN IF NOT EXISTS link TEXT;

INSERT INTO notification_types (code, label, description, audiences, default_enabled)
VALUES ('admin.broadcast', 'إشعار من الإدارة', 'إشعار يبعته مدير النظام بنفسه', ARRAY['ALL'], TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO permissions (code, module, entity, action, scope)
VALUES ('notifications.broadcast', 'notifications', 'notification', 'broadcast', 'all')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE p.code = 'notifications.broadcast'
  AND r.code IN ('admin', 'manager')
ON CONFLICT DO NOTHING;
