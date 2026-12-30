-- #174. Candidate only, after 0001 and 0011. No grants, users or seed data.
-- The migration runner must reconcile the installed schema before applying.
-- A tombstone preserves owner-scoped retry keys and the moderation outcome,
-- never a copy of the removed post or its display label.
CREATE TABLE community_wall_post (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL REFERENCES caregiver(id),
  request_id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  author_label TEXT,
  body TEXT,
  removed_at INTEGER,
  removal TEXT CHECK (removal IN ('owner','guidelines','safety','spam')),
  moderator TEXT REFERENCES staff_member(email),
  UNIQUE(owner_id, request_id),
  CHECK (
    (removed_at IS NULL AND removal IS NULL AND moderator IS NULL AND
     author_label IS NOT NULL AND length(author_label) BETWEEN 1 AND 72 AND
     body IS NOT NULL AND length(body) BETWEEN 1 AND 2000)
    OR
    (removed_at IS NOT NULL AND removal IS NOT NULL AND body IS NULL AND author_label IS NULL
     AND ((removal = 'owner' AND moderator IS NULL) OR (removal <> 'owner' AND moderator IS NOT NULL)))
  )
);
CREATE INDEX community_wall_quota ON community_wall_post(owner_id, created_at);
CREATE INDEX community_wall_feed ON community_wall_post(seq DESC) WHERE removed_at IS NULL;

-- A hide has no report fields. A report is also a personal hide. The unique
-- pair makes retries inert, including after a moderator dismisses the report.
CREATE TABLE community_wall_hide (
  viewer_id TEXT NOT NULL REFERENCES caregiver(id),
  post_id TEXT NOT NULL REFERENCES community_wall_post(id),
  report_id TEXT UNIQUE,
  reason TEXT CHECK (reason IN ('spam','harassment','privacy','crisis','other')),
  reported_at INTEGER,
  dismissed_at INTEGER,
  dismissed_by TEXT REFERENCES staff_member(email),
  PRIMARY KEY(viewer_id, post_id),
  CHECK ((report_id IS NULL AND reason IS NULL AND reported_at IS NULL AND dismissed_at IS NULL)
      OR (report_id IS NOT NULL AND reason IS NOT NULL AND reported_at IS NOT NULL)),
  CHECK ((dismissed_at IS NULL) = (dismissed_by IS NULL))
);
CREATE INDEX community_wall_queue ON community_wall_hide(reported_at, report_id)
  WHERE reported_at IS NOT NULL AND dismissed_at IS NULL;

-- Explicit permission in addition to a current, verified, active Staff login.
CREATE TABLE community_wall_moderator (
  email TEXT PRIMARY KEY NOT NULL REFERENCES staff_member(email),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1))
);

-- Reactivation of a Staff account must not re-grant moderation.
CREATE TRIGGER community_wall_suspend_moderator AFTER UPDATE OF status ON staff_member
WHEN NEW.status <> 'active'
BEGIN
  UPDATE community_wall_moderator SET enabled = 0 WHERE email = NEW.email;
END;

-- A signed cookie alone cannot restore an earlier Wall login. The server
-- registers a digest only at successful portal sign-in, never on wall access.
CREATE TABLE community_wall_session (
  session_digest TEXT PRIMARY KEY NOT NULL CHECK(length(session_digest) = 64),
  caregiver_id TEXT NOT NULL REFERENCES caregiver(id),
  expires_ms INTEGER NOT NULL CHECK(expires_ms > 0),
  revoked_ms INTEGER
) STRICT;
CREATE INDEX community_wall_active_sessions ON community_wall_session(caregiver_id)
  WHERE revoked_ms IS NULL;

CREATE TRIGGER community_wall_end_sessions
AFTER UPDATE OF status, sanctuary_member, source ON caregiver
WHEN NEW.status <> 'active' OR NEW.sanctuary_member <> 1 OR NEW.source <> 'customer_test_synthetic_fixture'
BEGIN
  UPDATE community_wall_session SET revoked_ms = CAST(unixepoch('now','subsec')*1000 AS INTEGER)
    WHERE caregiver_id = NEW.id AND revoked_ms IS NULL;
END;

-- Reversible Staff decisions are separate from permanent deletion and
-- personal hides. Keep only decision metadata. No copy of a post or report.
CREATE TABLE community_wall_visibility (
  post_id TEXT NOT NULL REFERENCES community_wall_post(id),
  revision INTEGER NOT NULL CHECK (revision > 0),
  action TEXT NOT NULL CHECK (action IN ('hide', 'restore')),
  reason TEXT,
  moderator TEXT NOT NULL REFERENCES staff_member(email),
  decided_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY(post_id, revision),
  CHECK ((action = 'hide' AND reason IS NOT NULL AND reason IN ('spam','safety','guidelines'))
      OR (action = 'restore' AND reason IS NULL))
) STRICT, WITHOUT ROWID;

-- The latest decision determines visibility. An explicit insert check also
-- blocks REPLACE when recursive delete triggers are off. WITHOUT ROWID keeps
-- a replacement from colliding on a separate implicit row identifier.
CREATE TRIGGER community_wall_visibility_append BEFORE INSERT ON community_wall_visibility
WHEN NEW.revision <> 1 + COALESCE((
       SELECT MAX(revision) FROM community_wall_visibility WHERE post_id = NEW.post_id
     ), 0)
  OR NEW.action <> CASE WHEN NEW.revision % 2 = 1 THEN 'hide' ELSE 'restore' END
BEGIN
  SELECT RAISE(ABORT, 'invalid visibility transition');
END;

CREATE TRIGGER community_wall_visibility_keep_update BEFORE UPDATE ON community_wall_visibility
BEGIN
  SELECT RAISE(ABORT, 'visibility history is append only');
END;

CREATE TRIGGER community_wall_visibility_keep_delete BEFORE DELETE ON community_wall_visibility
BEGIN
  SELECT RAISE(ABORT, 'visibility history is append only');
END;
