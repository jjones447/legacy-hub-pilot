-- 0024: caregiver support journey, increment 1 (legacy-caregiver-hub#158; schema and access table
-- c7543422085). Confirmed needs with provenance, and next steps on the existing followup task.
-- Candidate: not in the active migration chain. The number follows the newsletter candidate 0023;
-- the owner confirms the order and moves it into schema/ only for an authorized apply (staging first).
--
-- Additive only: two new tables and new nullable/defaulted followup columns. No existing column
-- is dropped, renamed or retyped, and followup kind/detail/due/status keep their meaning
-- (dismissed is still not done). Rows that were done before this migration keep a NULL
-- completed_at/completed_by: the completion time was never recorded, so it stays unknown.
--
-- caregiver_need: one row per need a caregiver brought, with where it came from (source) and
-- whether it is confirmed. Staff-entered needs are confirmed; an imported or proposed need would
-- be confirmed = 0. state changes are compare-and-swap on revision. 'met' needs a reason;
-- attendance alone never marks a need met. At most one open or in-progress need per caregiver
-- and type, except 'other', where each row names a different need.
-- caregiver_need_event: append-only history (engine-enforced, like audit_log), one row per
-- revision, so the initial need and every change are kept rather than overwritten.
-- Free text (other_text, met_reason, event reason, disposition_reason) is bounded here and is
-- written to audit_log only as length + SHA-256.

CREATE TABLE IF NOT EXISTS caregiver_need (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  caregiver_id  TEXT NOT NULL REFERENCES caregiver(id),
  need_type     TEXT NOT NULL CHECK (need_type IN ('respite', 'dementia_behaviors', 'stress_emotional',
                  'education_practical', 'wellness', 'social_support_groups', 'other')),
  other_text    TEXT,
  state         TEXT NOT NULL DEFAULT 'open'
                CHECK (state IN ('open', 'in_progress', 'met', 'closed_by_choice')),
  met_reason    TEXT CHECK (met_reason IS NULL OR length(met_reason) BETWEEN 1 AND 500),
  source        TEXT NOT NULL CHECK (source IN ('caregiver_portal', 'staff_phone', 'staff_in_person',
                  'staff_other', 'intake_import')),
  confirmed     INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
  revision      INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  create_key    TEXT NOT NULL UNIQUE,                 -- client request id: a retried create is one row
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  created_by    TEXT NOT NULL,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by    TEXT NOT NULL,
  CHECK ((need_type = 'other' AND length(other_text) BETWEEN 1 AND 200)
      OR (need_type <> 'other' AND other_text IS NULL)),
  CHECK (state <> 'met' OR met_reason IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS caregiver_need_one_active
  ON caregiver_need (caregiver_id, need_type)
  WHERE state IN ('open', 'in_progress') AND need_type <> 'other';

CREATE TABLE IF NOT EXISTS caregiver_need_event (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  need_id       INTEGER NOT NULL REFERENCES caregiver_need(id),
  revision      INTEGER NOT NULL,
  state         TEXT NOT NULL,
  actor         TEXT NOT NULL,
  reason        TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 500),
  at            TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (need_id, revision)
);

CREATE TRIGGER IF NOT EXISTS caregiver_need_event_no_update
  BEFORE UPDATE ON caregiver_need_event
  BEGIN SELECT RAISE(ABORT, 'caregiver_need_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS caregiver_need_event_no_delete
  BEFORE DELETE ON caregiver_need_event
  BEGIN SELECT RAISE(ABORT, 'caregiver_need_event is append-only'); END;

-- Next steps on the existing task. assignee is an explicit Staff email or NULL (unassigned);
-- the write path only accepts an active staff_member. revision makes plan and close
-- compare-and-swap.
ALTER TABLE followup ADD COLUMN need_id INTEGER REFERENCES caregiver_need(id);
ALTER TABLE followup ADD COLUMN assignee TEXT REFERENCES staff_member(email);
ALTER TABLE followup ADD COLUMN completed_at TEXT;
ALTER TABLE followup ADD COLUMN completed_by TEXT;
ALTER TABLE followup ADD COLUMN disposition_reason TEXT
  CHECK (disposition_reason IS NULL OR length(disposition_reason) BETWEEN 1 AND 500);
ALTER TABLE followup ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS followup_open_assignee ON followup (assignee) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS caregiver_need_caregiver ON caregiver_need (caregiver_id);
