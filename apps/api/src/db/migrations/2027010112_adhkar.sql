-- Adhkar: a saved list of short remembrances the system sends on its own, plus the settings
-- that decide when. The list also feeds the small in-app card, which rotates from the browser
-- cache so it never asks the server again while it turns.

CREATE TABLE IF NOT EXISTS adhkar (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  body TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'DHIKR' CHECK (kind IN ('DHIKR', 'SALAWAT')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS adhkar_body_key ON adhkar (body);

CREATE TABLE IF NOT EXISTS adhkar_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  interval_hours INTEGER NOT NULL DEFAULT 3 CHECK (interval_hours BETWEEN 1 AND 12),
  window_start_hour INTEGER NOT NULL DEFAULT 8 CHECK (window_start_hour BETWEEN 0 AND 23),
  window_end_hour INTEGER NOT NULL DEFAULT 22 CHECK (window_end_hour BETWEEN 1 AND 24),
  last_sent_at TIMESTAMPTZ,
  last_index INTEGER NOT NULL DEFAULT -1,
  updated_by UUID REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT adhkar_settings_window_check CHECK (window_start_hour < window_end_hour)
);

INSERT INTO adhkar_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

INSERT INTO notification_types (code, label, description, audiences, default_enabled)
VALUES ('adhkar', 'أذكار', 'ذكر أو صلاة على النبي بيتبعت من البرنامج على فترات', ARRAY['ALL'], TRUE)
ON CONFLICT (code) DO NOTHING;

INSERT INTO adhkar (body, kind, sort_order) VALUES
  ('سبحان الله وبحمده، سبحان الله العظيم', 'DHIKR', 1),
  ('لا إله إلا الله وحده لا شريك له، له الملك وله الحمد وهو على كل شيء قدير', 'DHIKR', 2),
  ('أستغفر الله العظيم وأتوب إليه', 'DHIKR', 3),
  ('لا حول ولا قوة إلا بالله', 'DHIKR', 4),
  ('اللهم صلِّ على محمد وعلى آل محمد كما صليت على إبراهيم وعلى آل إبراهيم', 'SALAWAT', 5),
  ('صلّى الله عليه وسلّم', 'SALAWAT', 6),
  ('اللهم اغفر لي ولوالدي وللمؤمنين والمؤمنات', 'DHIKR', 7),
  ('سبحان الله، والحمد لله، ولا إله إلا الله، والله أكبر', 'DHIKR', 8)
ON CONFLICT (body) DO NOTHING;
