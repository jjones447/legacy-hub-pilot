# Caregiver support journey, increment 1: needs and next steps

Source for step 1 of the [journey plan](caregiver-support-journey-plan.md) (legacy-caregiver-hub#158; schema and
access table c7543422085). Staff-only. Nothing changes until both gates below are passed, in this order.

## What it adds

- **Staff caregiver page, "Support needs and next steps":** the caregiver's needs (one of the seven approved
  types, or "other" with a short description), each with where it came from, its state and its full history;
  and the caregiver's follow-up tasks with an assignee (or explicit Unassigned), a linked need, the existing due
  date, and Done / Dismiss with a reason. Dismissed is not done.
- **Routes** (all `404` unless `CAREGIVER_JOURNEY` is `1`):
  - `GET /api/staff/caregiver/:id/journey`
  - `POST /api/staff/caregiver/:id/needs` `{ request_id, need_type, other_text?, source }`
  - `POST /api/staff/need/:id/state` `{ state, reason?, revision }`
  - `POST /api/staff/followup/:id/plan` `{ assignee | null, need_id | null, revision }`
  - `POST /api/staff/followup/:id/close` `{ status: done | dismissed, reason?, revision }`
- With the flag on, the queue's existing **Reviewed** button also records who completed the task and when, under the
  same guards as Done (active Staff, caregiver not archived). With the flag off it is unchanged.

## Rules the code enforces

- Every Staff open of the section writes a content-free `journey.view` audit row (actor, caregiver, time); if
  it can't be written, nothing is shown (SEC2 c7642746247 Q4). An archived caregiver's journey is hidden, not
  shown read-only; the records are kept.
- The actor is the verified Staff identity, rechecked as an **active** `staff_member` inside every write; a
  deactivated member or a service token writes nothing. An archived caregiver's journey cannot change.
- Each write is one D1 batch: the change, its history row and its audit row commit together or not at all.
- Saves are compare-and-swap on `revision`; a stale save is refused (`409 stale_revision`) and the page reloads.
- A retried "Add need" with the same `request_id` is one need; the same id with different content is refused.
- "Met", "closed by choice" and reopening need a reason. At most one open need per type (except "other").
- Need history is append-only at the engine. Free text goes to `audit_log` as length + SHA-256 only.
- Same-origin JSON only, 4 KB at most. A database without 0024 answers `503 journey_unavailable`.

## Gates (not done by this change)

1. **Schema:** `schema/candidates/0024_caregiver_journey.sql` is additive (two tables, six nullable or defaulted
   `followup` columns). It is a candidate: `wrangler d1 migrations apply` does not pick it up. Its order after
   the newsletter candidate 0023 is the owner's call. Apply it to the **staging** database first, with a Time
   Travel bookmark taken before, under the step 0 staging authorization.
2. **Flag:** set `CAREGIVER_JOURNEY=1` on the test site only after the schema is applied there. Production needs
   its own release decision.

**Rollback:** unset `CAREGIVER_JOURNEY` (the routes answer 404 and the section disappears). The schema is
additive, so existing pages keep working with or without it.
