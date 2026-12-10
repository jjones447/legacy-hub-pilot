-- 0023 candidate: email list double opt-in (legacy-caregiver-hub #158). Additive only.
--
-- Candidate, not active: it lives outside the non-recursive `schema/` migration catalog, so
-- `wrangler d1 migrations apply` never picks it up. Apply it by hand to the TEST/staging
-- database before NEWSLETTER_DOUBLE_OPTIN=1 is set there. Production needs its own
-- disposition. The prefix does not reserve an active migration number.
--
-- A sign-up made while NEWSLETTER_DOUBLE_OPTIN is on waits here until the person opens the
-- emailed link and presses Confirm. Confirming moves the row into email_subscriber as
-- 'subscribed' and deletes it here, in one batch. email_subscriber itself is unchanged: no
-- rebuild, no new column and no change to its status CHECK constraint. Existing subscribers
-- are left exactly as they are.
--
-- email is stored normalized (trimmed, lower-cased) and is unique: one pending row per address.
-- consent_text is the consent line shown beside the form when the person asked to join.
-- confirm_token_hash is the SHA-256 (lowercase hex) of the emailed token. The token itself is
-- never stored, returned by an API, logged or written to the audit log.
-- last_sent_at and send_count throttle re-sends for an address that is already pending.
-- (source, external_ref) is the same idempotency key every other intake table uses.
-- Rows past expires_at are deleted by the next sign-up; they never become subscribers.

CREATE TABLE IF NOT EXISTS email_subscriber_pending (
  id                 TEXT PRIMARY KEY,                 -- pend_<uuid>
  email              TEXT NOT NULL UNIQUE,             -- normalized: trimmed, lower-cased
  first_name         TEXT,
  source             TEXT,
  external_ref       TEXT,
  consent_text       TEXT NOT NULL,
  confirm_token_hash TEXT NOT NULL UNIQUE,             -- 64 lowercase hex characters
  expires_at         TEXT NOT NULL,                    -- 'YYYY-MM-DD HH:MM:SS' UTC
  last_sent_at       TEXT NOT NULL,
  send_count         INTEGER NOT NULL DEFAULT 1 CHECK (send_count >= 1),
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, external_ref)
);

CREATE INDEX IF NOT EXISTS idx_email_subscriber_pending_expires ON email_subscriber_pending (expires_at);
