# Caregiver support journey, increment 3: "how did it go?" feedback

Source for step 3 of the [journey plan](caregiver-support-journey-plan.md) (legacy-caregiver-hub#158;
schema and access table c7543422085; SEC2 ruling c7642746247). The first increment with a
caregiver-facing surface: after support is actually received, the caregiver may answer three
brief questions — or decline, or never be asked. Nothing changes until both gates below are
passed, in this order.

## What it adds

- **Caregiver portal card "How did it go?"** (`portal.html` + `app.js`): one entry per received
  service (a `support_delivery` row or an attended registration — never a recommendation,
  scheduled or no-show registration). Each entry shows the caregiver's saved answer, or a
  collapsed optional form: the two questions Shanelle approved verbatim on Dec 8
  ("Did this help with what you came to Legacy for?" / "Do you feel better equipped?"), an
  optional ≤500-char comment (with SEC2's "no medical details or other people's names"
  helper), and an optional next-need pick using the same seven labels as increment 1.
  Questions may be answered partially — a skipped question stays null, distinct from
  "Not at all"; the whole card is optional and per-question "Prefer not to answer" is the
  single decline path. The third question (`supported`) stays a nullable unasked column
  until she approves it (ct-2 c7743298403).
- **Staff caregiver page**: inside each received timeline entry, the same answers — a
  staff-recorded verbatim form, the caregiver's own portal answer shown read-only, or a
  "Correct this answer" form for staff-recorded rows only.
- **Routes** (all `404` unless `CAREGIVER_JOURNEY` is `1`):
  - `GET /api/portal/journey-feedback` — the signed-in caregiver's received services + answers
  - `POST /api/portal/journey-feedback` `{ request_id, service_kind, service_id, status, helped?, equipped?, supported?, comment?, next_need_type? }`
  - `POST /api/portal/journey-feedback-revise` `{ feedback_id, revision, ...same fields }`
  - `GET /api/staff/caregiver/:id/feedback`
  - `POST /api/staff/caregiver/:id/feedback` — staff verbatim record (same body as portal create)
  - `POST /api/staff/feedback/:id/revise` — staff correction of staff-recorded rows

## Rules the code enforces

- **Only received evidence is askable.** `service_kind` + `service_id` must resolve to a
  `support_delivery` row or an `attended` registration belonging to that caregiver.
- **A declined or never-asked service is not negative feedback.** `status` is
  `answered` / `declined` / `not_asked`; `answered` needs at least one of the two asked
  questions and may skip the rest (null, never "Not at all"). `declined` and `not_asked`
  carry no answers. Portal caregivers may only `answered` or `declined`; `not_asked` is a
  Staff-side marker.
- **Respondent is pinned server-side.** Portal answers are `caregiver_portal` (owner = verified
  session caregiver, exact id match on revise); Staff entries are `staff_recorded_verbatim`.
  Staff can never write or overwrite a caregiver's own words, and a caregiver cannot revise a
  staff-recorded row.
- **One row per (caregiver, service, instrument version).** `instrument_version` is pinned
  server-side (`journey-feedback-v1`) so a future wording change is a new version, never an
  overwrite. `create_key` makes a retried create one row; a second request id for the same
  service conflicts. Corrections are compare-and-swap on `revision`.
- Same guard set as increments 1–2: active-Staff / non-archived caregiver rechecks inside
  every write batch, one D1 batch per change (row + audit together), same-origin JSON,
  `journey.view` audit on staff reads, the comment audited as length + SHA-256 only, and
  `503 journey_unavailable` when 0026 is not applied.

## Gates (not done by this change)

1. **Schema:** `schema/candidates/0026_caregiver_journey_feedback.sql` is additive (one table,
   `support_feedback`), assumes candidates 0024 and 0025 applied first. The owner confirms the
   order and moves it into `schema/` only for an authorized apply (staging first).
2. **Flag:** `CAREGIVER_JOURNEY=1` stays off until 0026 is applied; the portal card renders
   only when the API answers, and hides itself on any failure.

**Rollback:** unset `CAREGIVER_JOURNEY` (routes answer 404; the card stays hidden). The schema
is additive, so existing pages keep working with or without it.
