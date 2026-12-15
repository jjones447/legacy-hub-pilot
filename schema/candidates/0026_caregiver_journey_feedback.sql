-- 0026: caregiver support journey, increment 3 — the brief optional feedback question
-- (legacy-caregiver-hub#158; schema and access table c7543422085, SEC2 ruling c7642746247).
-- Candidate: not in the active migration chain. The number follows the journey candidates
-- 0024 and 0025; the owner confirms the order and moves it into schema/ only for an
-- authorized apply (staging first).
--
-- Additive only: one new table. No existing column is dropped, renamed or retyped.
--
-- support_feedback: one row per received service per instrument version — the access
-- table's "delivery_ref" is stored as service_kind + service_id so the target is a real
-- foreign reference: 'delivery' -> support_delivery.id, 'registration' -> registration.id
-- (attended only; registered/no_show/cancelled are not received evidence and cannot be
-- asked about). instrument_version is pinned server-side ('journey-feedback-v1') so a
-- future wording change is a new version, never an overwrite.
--
-- Two bounded scale answers are asked in v1 (helped / equipped — Shanelle's Dec 8 approved
-- wording, ct-2 c7743298403); supported stays a nullable unasked column until she approves
-- it. Questions may be answered partially — a skipped question is NULL, distinct from
-- 'Not at all'. An optional <=500-char comment and an optional next-need pick.
-- status distinguishes answered / declined /
-- not_asked — a declined or unasked service is never counted as negative feedback.
-- respondent separates a verified caregiver's own portal answer from a Staff-recorded
-- verbatim phone/in-person answer; Staff impressions are never stored as caregiver
-- answers. One row per (caregiver, service, instrument version); corrections are
-- compare-and-swap on revision with the full before/after in audit_log.
--
-- Free text never appears here; the comment is audited as length + SHA-256 only, and the
-- UI carries SEC2's helper text: "Please don't include medical details or other people's
-- names." No journal/wall text, notes or contact details are read or written.

CREATE TABLE IF NOT EXISTS support_feedback (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  caregiver_id       TEXT NOT NULL REFERENCES caregiver(id),
  service_kind       TEXT NOT NULL CHECK (service_kind IN ('delivery', 'registration')),
  service_id         INTEGER NOT NULL CHECK (service_id >= 1),
  instrument_version TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('answered', 'declined', 'not_asked')),
  helped             TEXT CHECK (helped IS NULL OR helped IN
                     ('not_at_all', 'a_little', 'somewhat', 'a_lot', 'not_sure', 'prefer_not')),
  equipped           TEXT CHECK (equipped IS NULL OR equipped IN
                     ('not_at_all', 'a_little', 'somewhat', 'a_lot', 'not_sure', 'prefer_not')),
  supported          TEXT CHECK (supported IS NULL OR supported IN
                     ('not_at_all', 'a_little', 'somewhat', 'a_lot', 'not_sure', 'prefer_not')),
  comment            TEXT CHECK (comment IS NULL OR length(comment) <= 500),
  next_need_type     TEXT CHECK (next_need_type IS NULL OR next_need_type IN
                     ('respite', 'dementia_behaviors', 'stress_emotional',
                      'education_practical', 'wellness', 'social_support_groups', 'other')),
  respondent         TEXT NOT NULL CHECK (respondent IN ('caregiver_portal', 'staff_recorded_verbatim')),
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  create_key         TEXT NOT NULL UNIQUE,               -- client request id: a retried create is one row
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by         TEXT NOT NULL,
  UNIQUE (caregiver_id, service_kind, service_id, instrument_version)
);

CREATE INDEX IF NOT EXISTS support_feedback_caregiver
  ON support_feedback (caregiver_id);
