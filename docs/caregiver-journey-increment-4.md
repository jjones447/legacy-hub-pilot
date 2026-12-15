# Caregiver support journey, increment 4: staff follow-up list and basic counts

Source for step 4 of the [journey plan](caregiver-support-journey-plan.md)
(legacy-caregiver-hub#158; schema and access table c7543422085; SEC2 rulings c7642746247 and
r6356480796). **No new storage** — this increment is a read-only projection over the
increment 1–3 tables plus the existing `followup` task table. Nothing changes until both
gates below are passed, in this order.

## What it adds

- **Staff page section "Follow-up list and counts"** (`staff.html` + `staff.js`): a hidden
  section near the top of the staff console that fills from one read. Rows link back to the
  caregiver record through the existing `view-caregiver` action.
- **Route** (404 unless `CAREGIVER_JOURNEY` is `1`):
  - `GET /api/staff/journey-queue` — the whole surface in one payload: `queue` rows plus a
    `counts` block, `generated_at`, and a `coverage` note.

## Queue rows (two sources, non-archived caregivers only)

- **Open `followup` tasks needing attention** — overdue (due date passed), due soon
  (within 7 days), or unassigned. Done/dismissed tasks and archived caregivers are
  excluded. Rows carry kind, due date, assignee-presence flags and the linked need id.
- **Answered feedback asking for follow-up** — `helped` of `not_at_all`/`a_little`, or any
  `next_need_type` pick (the caregiver's own "would another kind of support help next?").
  Declined, not-asked, helped-at-least-somewhat-with-no-next-need, and archived-caregiver
  rows are not queued. Rows carry the helped scale code, the next-need **category code**,
  respondent and dates — never the comment.

Rows sort attention-first: overdue → unassigned → due soon → feedback signals, oldest
first inside each band.

## Counts (coverage labels + small-number suppression)

- Open/total needs and caregivers with needs; support received (deliveries + attended
  registrations); open/overdue/unassigned follow-ups; feedback answered / declined /
  not-asked / not-yet-answered against eligible services.
- Derived counts — "said it helped" (`somewhat` + `a_lot`, per the approved numerator rule;
  everything else reported separately), "asked for another kind of support", and median
  days from first need to first received support — are **withheld (`suppressed: true`,
  `value: null`) whenever their base is under 5**. The UI renders them as
  "fewer than 5 — withheld".
- **"Said it helped" renders as "N of M who answered that question."** M counts only rows
  that actually answered the helped question — skipped (null) partial answers and
  per-question "Prefer not to answer" are excluded from both the numerator base and the
  suppression floor (ct-2 c7744203150).
- **Time to first support excludes negative pairs.** Need→first-support pairs where the
  support predates the need (or cannot be parsed) are excluded from the median and counted
  in `days_to_first_support.excluded`, noted in `coverage.note` — never clamped.
- `coverage.note` states the rules in words: non-archived caregivers only; unanswered,
  declined and not-asked services are never counted as negative feedback; counts under
  five responses are withheld.

## Rules the code enforces

- **No free text and no contact details anywhere in the payload** — no comment,
  `other_text`, reasons, `evidence_ref`, staff emails, or phone data; first names and
  category codes only. Sensitive need categories appear as category codes only, and
  `other_text` never appears (SEC2 r6356480796).
- **Staff read only; no export, no write path.** The route is GET-only and changes
  nothing.
- **Active-staff gate and content-free audit.** Deactivated staff get 403; each
  successful read writes one `journey.queue.view` audit row with null before/after — who
  opened the queue and when, never what it contained.
- **Fail closed.** Without the 0024–0026 candidates the route answers 503
  `journey_unavailable`, never a fallback (`isJourneySchemaMissing` covers missing
  columns too, since `followup` gains journey columns in 0024).
- **Flag default off.** `CAREGIVER_JOURNEY` must be `1`; the section self-hides on any
  non-OK response.

## Gates (unchanged)

Candidate schemas 0024–0026 stay in `schema/candidates/` for the owner's staging-first
apply; `CAREGIVER_JOURNEY` stays off in production; distinct-App merge only; no deploy or
D1 apply from the writer seat. The queue is staff-only, so no portal flag or customer
sign-off applies to this increment itself — but the counts it shows depend on the same
approved wording and suppression rules reviewed for increments 1–3.
