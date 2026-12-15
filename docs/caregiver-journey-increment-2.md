# Caregiver support journey, increment 2: support timeline

Source for step 2 of the [journey plan](caregiver-support-journey-plan.md) (legacy-caregiver-hub#158;
schema and access table c7543422085; SEC2 ruling c7642746247). Staff-only, like increment 1.
Nothing changes until both gates below are passed, in this order.

## What it adds

- **Staff caregiver page, "Support timeline"** inside the existing journey section: every support
  a caregiver was recommended, has scheduled, or actually received — projected from
  `support_recommendation`, `support_delivery` and the existing `registration`/`event` rows.
- **Routes** (all `404` unless `CAREGIVER_JOURNEY` is `1`):
  - `GET /api/staff/caregiver/:id/timeline`
  - `POST /api/staff/caregiver/:id/recommendations` `{ request_id, service_type, need_id?, source }`
  - `POST /api/staff/recommendation/:id/state` `{ state, reason?, registration_id?, revision }`
  - `POST /api/staff/caregiver/:id/deliveries` `{ request_id, service_type, occurred_at, evidence_source, evidence_ref?, need_id? }`
    (`evidence_ref` is optional; staff-entered refs beginning `auto:` are refused, and a staff
    ref is audited as length + SHA-256 only)
  - `POST /api/staff/delivery/:id/correct` `{ occurred_at?, service_type?, need_id?, reason, revision }`

## Rules the code enforces

- The timeline is a **projection, not a copy**: event participation stays in `registration`;
  `attended` reads as received, `registered` as scheduled, `no_show` as no-show, and `cancelled`
  never appears as support received.
- **No double counting:** a recommendation that links a `registration_id` folds that registration
  into its own entry; `(caregiver_id, evidence_ref)` is UNIQUE so a retried or duplicated
  delivery for the same caregiver is refused, never counted twice, while the same reference may
  serve different caregivers (a blank ref stores an `auto:<request_id>` dedupe key, and
  staff-entered `auto:` refs are refused so auto keys can never hide a real reference); a
  retried create with the same `request_id` is one row.
- **A recommendation never asserts delivery.** Only an attended registration or a
  `support_delivery` row is received evidence. `declined` and `withdrawn` need a reason.
- **Respite hours stay unknown:** `minutes` is NULL and is not writable through the correction
  route; it is never defaulted from an event's scheduled length (waits on #369's hours storage).
  The staff timeline says "Respite hours: not recorded yet" on respite-type entries until then,
  matching the Dec 10 written promise to Shanelle.
- Same guard set as increment 1: active-Staff recheck and non-archived caregiver inside every
  write, one D1 batch per change, compare-and-swap on `revision`, same-origin JSON ≤ 4 KB,
  `journey.view` audit on every open, free text audited as length + SHA-256 only, and
  `503 journey_unavailable` when 0025 is not applied.

## Gates (not done by this change)

1. **Schema:** `schema/candidates/0025_caregiver_journey_timeline.sql` is additive (two tables).
   It assumes candidate 0024 (`caregiver_need`) is applied first — the owner confirms the order
   and moves it into `schema/` only for an authorized apply (staging first, Time Travel bookmark).
2. **Flag:** `CAREGIVER_JOURNEY=1` on the test site only after both candidates are applied there.
   The caregiver portal view remains gated on #362; increments 1–2 are Staff-only (SEC2 Q1).

**Rollback:** unset `CAREGIVER_JOURNEY` (routes answer 404 and the section stays empty). The
schema is additive, so existing pages keep working with or without it.
