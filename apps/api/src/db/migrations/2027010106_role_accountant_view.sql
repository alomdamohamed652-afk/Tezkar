-- The accountant follows the money and the paperwork around it.
-- This adds the reading permissions he was missing (his own tasks, adding an employee,
-- deliveries and receipts with their print, stock and items, payment requests, worker
-- settlements) and removes nothing: the three permissions Mohamed chose to keep stay.

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'accountant'
  AND p.code IN (
    'tasks.view_own',
    'employees.create',
    'deliveries.view',
    'deliveries.print',
    'warehouse.view',
    'warehouse.receipt.view',
    'warehouse.receipt.print',
    'products.view',
    'payment_requests.view',
    'worker_payments.view',
    'attendance.view',
    'production.view'
  )
ON CONFLICT DO NOTHING;
