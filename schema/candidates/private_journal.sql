-- Unnumbered candidate only. No auto-enrollment on journal access.
-- The trusted portal must issue this witness at sign-in and revoke it at
-- logout/session rotation. A signed cookie alone does not establish currency.
CREATE TABLE private_journal_session (
  session_digest TEXT PRIMARY KEY NOT NULL CHECK(length(session_digest) = 64),
  caregiver_id TEXT NOT NULL REFERENCES caregiver(id),
  expires_ms INTEGER NOT NULL CHECK(expires_ms > 0),
  revoked_ms INTEGER
) STRICT;

CREATE TABLE private_journal_entry (
  id TEXT PRIMARY KEY NOT NULL CHECK(length(id) = 36),
  caregiver_id TEXT NOT NULL REFERENCES caregiver(id),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 2147483647),
  sealed BLOB,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT,
  CHECK ((deleted_at IS NULL AND sealed IS NOT NULL AND length(sealed) BETWEEN 1 AND 12288)
      OR (deleted_at IS NOT NULL AND sealed IS NULL))
) STRICT;
CREATE INDEX private_journal_owner_page
  ON private_journal_entry(caregiver_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TRIGGER private_journal_fence BEFORE UPDATE ON private_journal_entry
WHEN OLD.deleted_at IS NOT NULL OR NEW.id <> OLD.id OR NEW.caregiver_id <> OLD.caregiver_id
  OR NEW.created_at <> OLD.created_at OR NEW.revision <> OLD.revision + 1
BEGIN
  SELECT RAISE(ABORT, 'journal conflict');
END;

-- A later reactivation must not bring old sign-ins back to life.
CREATE TRIGGER private_journal_end_sessions AFTER UPDATE OF status ON caregiver
WHEN NEW.status <> 'active'
BEGIN
  UPDATE private_journal_session SET revoked_ms=CAST(unixepoch('now','subsec')*1000 AS INTEGER)
    WHERE caregiver_id=NEW.id AND revoked_ms IS NULL;
END;
CREATE INDEX private_journal_owner_sessions ON private_journal_session(caregiver_id)
  WHERE revoked_ms IS NULL;

-- An account leaving the synthetic cohort must sign in anew even if restored.
CREATE TRIGGER private_journal_source_change AFTER UPDATE OF source ON caregiver
WHEN NEW.source IS NOT OLD.source
BEGIN
  UPDATE private_journal_session SET revoked_ms=CAST(unixepoch('now','subsec')*1000 AS INTEGER)
    WHERE caregiver_id=NEW.id AND revoked_ms IS NULL;
END;
