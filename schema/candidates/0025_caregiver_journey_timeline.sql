-- 0025: caregiver support journey, increment 2 — support timeline (legacy-caregiver-hub#158;
-- schema and access table c7543422085). Staff-only recommended / scheduled / received
-- projection over existing registrations plus minimal non-event delivery evidence.
-- Candidate: not in the active migration chain. The number follows the journey candidate
-- 0024; the owner confirms the order and moves it into schema/ only for an authorized apply
-- (staging first).
--
-- Additive only: two new tables. No existing column is dropped, renamed or retyped.
--
-- support_recommendation: one row per support a Staff member recommended to a caregiver,
-- optionally linked to the need it serves and to the existing registration that schedules
-- it. status moves recommended -> scheduled | declined | withdrawn with compare-and-swap
-- on revision; declined and withdrawn keep their reason in audit_log as length + SHA-256.
-- A recommendation never asserts delivery: only support_delivery or an attended
-- registration is received evidence.
--
-- support_delivery: one row per non-event support actually received (in person, by phone,
-- or a confirmed referral). Event participation stays in registration; the timeline is a
-- projection, not a copy. (caregiver_id, evidence_ref) is UNIQUE so a retried or duplicated
-- record for the same caregiver is not counted twice while the same reference may legitimately
-- serve different caregivers; minutes stays NULL — respite hours remain unknown until #369's hours
-- storage is qualified and are never defaulted from an event's scheduled length.
-- Free text never appears here; reasons live in audit_log as length + SHA-256 only.

CREATE TABLE IF NOT EXISTS support_recommendation (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  caregiver_id    TEXT NOT NULL REFERENCES caregiver(id),
  need_id         INTEGER REFERENCES caregiver_need(id),
  service_type    TEXT NOT NULL CHECK (length(service_type) BETWEEN 1 AND 120),
  recommended_at  TEXT NOT NULL DEFAULT (datetime('now')),
  source          TEXT NOT NULL CHECK (source IN ('caregiver_portal', 'staff_phone',
                    'staff_in_person', 'staff_other', 'intake_import')),
  recorded_by     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'recommended'
                  CHECK (status IN ('recommended', 'scheduled', 'declined', 'withdrawn')),
  registration_id INTEGER REFERENCES registration(id),
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  create_key      TEXT NOT NULL UNIQUE,               -- client request id: a retried create is one row
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS support_recommendation_caregiver
  ON support_recommendation (caregiver_id);

CREATE TABLE IF NOT EXISTS support_delivery (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  caregiver_id    TEXT NOT NULL REFERENCES caregiver(id),
  need_id         INTEGER REFERENCES caregiver_need(id),
  service_type    TEXT NOT NULL CHECK (length(service_type) BETWEEN 1 AND 120),
  occurred_at     TEXT NOT NULL,
  evidence_source TEXT NOT NULL CHECK (evidence_source IN ('staff_in_person', 'staff_phone',
                    'referral_confirmed', 'other')),
  evidence_ref    TEXT NOT NULL,               -- external or client dedupe reference (per caregiver)
  recorded_by     TEXT NOT NULL,
  minutes         INTEGER CHECK (minutes IS NULL OR minutes >= 0),  -- unknown stays NULL; never defaulted from event length
  revision        INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  create_key      TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by      TEXT NOT NULL,
  UNIQUE (caregiver_id, evidence_ref)          -- the same ref may serve different caregivers
);

CREATE INDEX IF NOT EXISTS support_delivery_caregiver
  ON support_delivery (caregiver_id);
