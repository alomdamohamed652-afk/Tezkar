-- Employees and workers can submit their own advance request (amount + reason).
-- The request stays PENDING until a reviewer with advances.approve decides; approval, payout and repayment are unchanged.
INSERT INTO permissions(code,module,entity,action,scope) VALUES
 ('advances.request_own','payroll','advance','request','own')
ON CONFLICT(code) DO NOTHING;

-- Granted to every role that can already view its own advances.
INSERT INTO role_permissions(role_id,permission_id)
SELECT DISTINCT rp.role_id,np.id
  FROM role_permissions rp
  JOIN permissions vp ON vp.id=rp.permission_id AND vp.code='advances.view_own'
  CROSS JOIN permissions np
 WHERE np.code='advances.request_own'
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('2026113001_advances_request_own') ON CONFLICT(version) DO NOTHING;
