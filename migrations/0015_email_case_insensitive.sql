-- Emails are now normalized (trim + lowercase) at sign-in and matched
-- case-insensitively against allowed_emails. Normalize stored values and
-- index the NOCASE lookup. Idempotent: rows already normalized are skipped,
-- and OR IGNORE leaves a row alone if its normalized form would collide with
-- an existing one (the NOCASE lookup still matches it).
UPDATE OR IGNORE allowed_emails SET email = lower(trim(email)) WHERE email <> lower(trim(email));
UPDATE OR IGNORE users SET email = lower(trim(email)) WHERE email IS NOT NULL AND email <> lower(trim(email));
CREATE INDEX IF NOT EXISTS idx_allowed_emails_email_nocase ON allowed_emails(email COLLATE NOCASE);
