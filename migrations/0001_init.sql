-- ============================================================================
--  YORVIQUE — D1 schema migration 0001
-- ----------------------------------------------------------------------------
--  Creates the `images` table, the single source of truth for every uploaded
--  image: its shareable id, Cloudinary location, content type, upload time,
--  expiration time, and deletion lifecycle.
--
--  Run with Wrangler against your D1 database:
--      npx wrangler d1 execute yorvique --remote --file=migrations/0001_init.sql
--  (replace `yorvique` with your database name; use --local for dev)
-- ============================================================================

CREATE TABLE IF NOT EXISTS images (
  -- The 22-char URL-safe random id used in /i/<id> and /d/<id> links.
  id              TEXT PRIMARY KEY,

  -- Cloudinary public_id (always prefixed with 'yorvique_').
  public_id       TEXT NOT NULL,

  -- Sanitised original filename (for Content-Disposition only).
  filename        TEXT NOT NULL,

  -- MIME type verified from magic bytes: image/jpeg | image/png |
  -- image/webp | image/gif.
  content_type    TEXT NOT NULL,

  -- File size in bytes (from Cloudinary's response).
  size            INTEGER NOT NULL,

  -- Upload completion time, ms since epoch. Expiration counts from here.
  uploaded_at     INTEGER NOT NULL,

  -- When the link stops working, ms since epoch. /i/<id> returns 410 after
  -- this moment, even before the cleanup worker has deleted the asset.
  expires_at      INTEGER NOT NULL,

  -- Cloudinary resource_type ('image') and format ('jpg'|'png'|'webp'|'gif').
  resource_type   TEXT NOT NULL,
  format          TEXT NOT NULL,

  -- Deletion lifecycle:
  --   'pending'   -> not yet deleted (active or expired-but-not-purged)
  --   'deleted'   -> Cloudinary confirmed deletion
  --   'failed'    -> last attempt errored; will be retried up to MAX_ATTEMPTS
  deletion_status       TEXT NOT NULL DEFAULT 'pending',
  deleted_at            INTEGER,
  deletion_attempts     INTEGER NOT NULL DEFAULT 0,
  last_deletion_error   TEXT
);

-- Used by /i/<id> and /api/meta/<id> lookups (covered by PRIMARY KEY).
-- Used by the cleanup worker to find expired-but-not-deleted rows.
CREATE INDEX IF NOT EXISTS idx_images_cleanup
  ON images(deletion_status, expires_at);
