-- Photos of a product: what the customer sees, and what the warehouse staff use to
-- recognise the item on the shelf. Same storage shape as the other attachments:
-- metadata plus a companion content table, compressed on upload. One photo per
-- product is the primary one, enforced by a partial unique index so the list has a
-- single picture to show first.

CREATE TABLE IF NOT EXISTS product_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  filename TEXT,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  uploaded_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_product_photos_product ON product_photos(product_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_photos_primary ON product_photos(product_id) WHERE is_primary;

CREATE TABLE IF NOT EXISTS product_photo_content (
  photo_id UUID PRIMARY KEY REFERENCES product_photos(id) ON DELETE CASCADE,
  content BYTEA NOT NULL
);

INSERT INTO schema_migrations(version) VALUES ('2027010110_product_photos')
ON CONFLICT(version) DO NOTHING;
