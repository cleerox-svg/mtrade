-- Sign-in falls back to a case-insensitive email lookup on users when the
-- Google id is not yet known (first sign-in, or a row whose google_id changed).
-- The UNIQUE(email) autoindex uses BINARY collation and cannot serve
-- `email = ? COLLATE NOCASE`, so index that shape. Not UNIQUE: rows that differ
-- only by case may still exist (migration 0015's OR IGNORE left them alone).
CREATE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE);
