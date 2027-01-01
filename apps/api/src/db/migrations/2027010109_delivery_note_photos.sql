-- Photos attached to a delivery note. Stored the same way as sample and task
-- attachments: metadata in one table, bytes in a companion table, compressed on
-- upload. A photo is proof of what left the factory, so it belongs to the note and
-- disappears with it; it is never part of the printed document.

CREATE TABLE IF NOT EXISTS delivery_note_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_permission_id UUID NOT NULL REFERENCES delivery_permissions(id) ON DELETE CASCADE,
  filename TEXT,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  uploaded_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_delivery_note_photos_note ON delivery_note_photos(delivery_permission_id, created_at);

CREATE TABLE IF NOT EXISTS delivery_note_photo_content (
  photo_id UUID PRIMARY KEY REFERENCES delivery_note_photos(id) ON DELETE CASCADE,
  content BYTEA NOT NULL
);

INSERT INTO schema_migrations(version) VALUES ('2027010109_delivery_note_photos')
ON CONFLICT(version) DO NOTHING;
