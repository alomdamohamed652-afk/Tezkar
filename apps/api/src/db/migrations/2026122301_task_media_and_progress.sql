-- Task media (photos and voice notes), the per-person task progress view, and the rating a manager
-- gives a person.
--
-- Additive only: three new tables, new indexes, new permission codes and new role grants.
-- No existing table, column, row, constraint or policy is dropped, truncated or rewritten, so the
-- running application keeps working exactly as before if this migration is applied on its own.
--
-- Safe to run twice: every object is guarded with IF NOT EXISTS / ON CONFLICT DO NOTHING.
--
-- Files live in the database on purpose: the system already runs on a free plan with no object
-- storage, and a photo or a voice note is small after the browser compresses it. The metadata row
-- is kept apart from the bytes so listing a task never loads a file.

CREATE TABLE IF NOT EXISTS task_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  -- NULL means the file was attached to the task itself (the gallery), or sent in the chat without
  -- any text. surface says which of the two surfaces it belongs to.
  comment_id UUID REFERENCES task_comments(id) ON DELETE CASCADE,
  surface TEXT NOT NULL DEFAULT 'TASK' CHECK (surface IN ('TASK','CHAT')),
  kind TEXT NOT NULL CHECK (kind IN ('PHOTO','VOICE')),
  mime_type TEXT NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 80),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 1572864),
  duration_seconds NUMERIC(7,1),
  width INTEGER CHECK (width IS NULL OR (width > 0 AND width <= 20000)),
  height INTEGER CHECK (height IS NULL OR (height > 0 AND height <= 20000)),
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT task_attachments_voice_chk CHECK (
    (kind = 'VOICE' AND duration_seconds IS NOT NULL AND duration_seconds > 0 AND duration_seconds <= 900)
    OR (kind = 'PHOTO' AND duration_seconds IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS task_attachment_data (
  attachment_id UUID PRIMARY KEY REFERENCES task_attachments(id) ON DELETE CASCADE,
  content BYTEA NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_attachments_task ON task_attachments(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_attachments_comment ON task_attachments(comment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_task_attachments_surface ON task_attachments(task_id, surface, created_at);

ALTER TABLE task_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_attachment_data ENABLE ROW LEVEL SECURITY;

-- The rating is given by a person, never computed from the task counts: the counts are facts, the
-- rating is a judgement. Every rating is kept with who gave it and when, so it can be traced.
CREATE TABLE IF NOT EXISTS employee_task_ratings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  score SMALLINT NOT NULL CHECK (score BETWEEN 1 AND 5),
  note TEXT,
  rated_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT employee_task_ratings_note_chk CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500)
);

CREATE INDEX IF NOT EXISTS idx_employee_task_ratings_employee
  ON employee_task_ratings(employee_id, created_at DESC);

ALTER TABLE employee_task_ratings ENABLE ROW LEVEL SECURITY;

INSERT INTO permissions(code,module,entity,action,scope) VALUES
  ('tasks.media.upload','tasks','task_attachment','upload','own'),
  ('tasks.progress.view','tasks','task_progress','view','all'),
  ('tasks.progress.view_team','tasks','task_progress','view','own'),
  ('tasks.rating.give','tasks','employee_rating','create','all')
ON CONFLICT(code) DO NOTHING;

-- Everyone who can already read or comment on a task may also add a photo or a voice note to it.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager','hr','supervisor','production_manager','shift_leader','worker')
   AND p.code = 'tasks.media.upload'
ON CONFLICT DO NOTHING;

-- Whoever already sees every task sees every person's progress.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager','hr','production_manager')
   AND p.code = 'tasks.progress.view'
ON CONFLICT DO NOTHING;

-- A supervisor and a shift leader see the progress of the people on the shifts they lead.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('supervisor','shift_leader')
   AND p.code = 'tasks.progress.view_team'
ON CONFLICT DO NOTHING;

-- Who may rate: the person's direct supervisor and above. A shift leader rates the people on the
-- shifts he leads; a manager, HR and the production manager rate anyone. Nobody rates himself, which
-- the API enforces because it needs the rater's own employee record.
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('manager','hr','production_manager','supervisor','shift_leader')
   AND p.code = 'tasks.rating.give'
ON CONFLICT DO NOTHING;

INSERT INTO schema_migrations(version) VALUES ('2026122301_task_media_and_progress') ON CONFLICT DO NOTHING;
