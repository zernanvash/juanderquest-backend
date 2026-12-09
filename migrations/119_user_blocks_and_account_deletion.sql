-- Migration 119 (Plan 133 WP-2): Play Store account deletion + user blocking + photo reports.
-- users.id is TEXT in this schema, so the block keys are TEXT too.

CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id <> blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks (blocked_id);

-- Self-service deletion anonymizes the row (ledger and moderation history keep their user_id).
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;

-- A report can target one gallery photo instead of the whole destination.
ALTER TABLE spot_reports ADD COLUMN IF NOT EXISTS photo_id TEXT NULL;

-- PGMEM_SKIP_BEGIN
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jdq_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE user_blocks TO jdq_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jdq_readonly') THEN
    GRANT SELECT ON TABLE user_blocks TO jdq_readonly;
  END IF;
END
$$;
-- PGMEM_SKIP_END
