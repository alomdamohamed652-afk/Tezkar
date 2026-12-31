-- Notifications: one centre for every notification, and the same notification also
-- reaches the phone as a web push.
--
-- notification_types is the registry the centre and the preferences screen are built
-- from: adding a type later is one row here, no code change in the UI.
-- push_subscriptions holds one row per browser/phone that agreed to receive pushes.
-- push_deliveries records what happened to each push, so a silent failure is visible.
--
-- Sending is off until the VAPID keys exist in the API environment: the tables and the
-- notification centre work without them, and the push starts the moment they are set.

CREATE TABLE IF NOT EXISTS notification_types (
  code TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  description TEXT,
  audiences TEXT[] NOT NULL,
  default_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO notification_types (code, label, description, audiences, default_enabled)
VALUES
  ('production.recorded', 'اتسجل لك إنتاج', 'لما يتسجل إنتاج باسم العامل', ARRAY['WORKER'], TRUE),
  ('production.approved', 'إنتاجك اتعتمد', 'لما سجل الإنتاج يتعتمد ويظهر في مستحقاته', ARRAY['WORKER'], TRUE),
  ('production.rejected', 'سجل إنتاجك اترفض', 'لما سجل الإنتاج يترفض، ومعاه السبب', ARRAY['WORKER'], TRUE),
  ('sample.credited', 'اتعتمد لك سطر عينة', 'لما سطر عينة للعامل يتعتمد بسعر', ARRAY['WORKER'], TRUE),
  ('settlement.done', 'تم التسوية', 'لما تسوية العامل تتعمل أو تتصرف', ARRAY['WORKER','ACCOUNTANT'], TRUE),
  ('salary.paid', 'المرتب اتصرف', 'لما المرتب يتصرف للعامل', ARRAY['WORKER','ACCOUNTANT','ADMIN'], TRUE),
  ('earnings.changed', 'مستحقاتك اتغيرت', 'خصم سلفة أو تعديل يدوي على حساب العامل', ARRAY['WORKER'], TRUE),
  ('approval.pending', 'إذن مستني قرارك', 'إذن تسليم أو صرف أو قبض أو سلفة أو عهدة أو فاتورة مستني قرار', ARRAY['APPROVER','ADMIN'], TRUE),
  ('sample.created', 'عينة جديدة', 'عينة جديدة اتسجلت لعميل', ARRAY['GM','PRODUCTION_MANAGER','ACCOUNTANT','ADMIN'], TRUE),
  ('delivery.created', 'إذن تسليم اتعمل', 'إذن تسليم جديد اتعمل', ARRAY['DELIVERIES','GM','ACCOUNTANT','ADMIN'], TRUE),
  ('delivery.released', 'إذن تسليم خرج', 'إذن تسليم خرج من المخزن', ARRAY['DELIVERIES','GM','ACCOUNTANT','ADMIN'], TRUE),
  ('receipt.created', 'إذن استلام للمخزن', 'استلام جديد دخل المخزن', ARRAY['WAREHOUSE','ACCOUNTANT','GM','ADMIN'], TRUE),
  ('receipt.returned', 'مرتجع للمخزن', 'مرتجع اتسجل على المخزن', ARRAY['WAREHOUSE','ACCOUNTANT','GM','ADMIN'], TRUE),
  ('order.created', 'طلبية جديدة', 'طلبية جديدة اتسجلت', ARRAY['GM','PRODUCTION_MANAGER','ACCOUNTANT','ADMIN'], TRUE),
  ('order.ready', 'طلبية جاهزة', 'الكمية المنجزة للطلبية وصلت المطلوب', ARRAY['GM','PRODUCTION_MANAGER','ACCOUNTANT','ADMIN'], TRUE),
  ('overdue.sample', 'عينة متأخرة', 'عينة عدّت ميعادها', ARRAY['GM','PRODUCTION_MANAGER','ACCOUNTANT','ADMIN'], TRUE),
  ('overdue.order', 'طلبية متأخرة', 'طلبية عدّت ميعاد التسليم', ARRAY['GM','PRODUCTION_MANAGER','ACCOUNTANT','ADMIN'], TRUE),
  ('report.daily', 'تقرير آخر اليوم', 'ملخص اليوم للتشغيل والمالية', ARRAY['GM','ACCOUNTANT','ADMIN'], TRUE),
  ('system.event', 'حدث على النظام', 'مستخدم أو صلاحية أو بيانات أساسية أو نسخة احتياطية أو إغلاق فترة', ARRAY['ADMIN'], TRUE),
  ('system.error', 'خطأ على النظام', 'مهمة مجدولة فشلت أو خطأ خلفي متكرر', ARRAY['ADMIN'], TRUE)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL REFERENCES notification_types(code) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, type)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(user_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS push_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id UUID REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  notification_id UUID REFERENCES user_notifications(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('SENT','FAILED','GONE')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_deliveries_notification
  ON push_deliveries(notification_id);

-- The notification centre filters by type, so the list query needs this order.
CREATE INDEX IF NOT EXISTS idx_user_notifications_user_type
  ON user_notifications(user_id, type, created_at DESC);
