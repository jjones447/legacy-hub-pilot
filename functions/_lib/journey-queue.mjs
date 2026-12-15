// Caregiver support journey, increment 4 (legacy-caregiver-hub#158): the staff follow-up
// list and basic counts — a READ-ONLY projection per the access table c7543422085 and the
// SEC2 rulings c7642746247 / r6356480796. No new storage: everything derives from
// caregiver_need, followup, support_delivery, support_feedback (0024–0026) and the existing
// registration/event rows.
//
// Queue rows come from two sources, both for non-archived caregivers only:
//   - open followup tasks that are overdue, due soon, or unassigned;
//   - answered feedback that asks for follow-up: helped 'not_at_all'/'a_little' or a
//     next_need_type pick (the caregiver's own "would another kind of support help next?").
//
// Hard limits from the access table: NO free text and NO contact details anywhere in the
// payload — no comment, other_text, reasons, evidence_ref, names beyond first name, email
// or phone. Sensitive need categories appear as category codes only. Counts carry
// coverage/missing-data labels and small-number suppression (<5 -> withheld). Staff read
// only; there is no export and no write path.
//
// Used only when CAREGIVER_JOURNEY is '1'; the route answers 404 otherwise.

import { normalizeEmail } from './staff.js';
import { notInternalTestCaregiverSql } from './domain/caregivers.js';
import {
  NEED_TYPES, journeyEnabled, isJourneySchemaMissing,
} from './journey-needs.mjs';

export { journeyEnabled, isJourneySchemaMissing };

const LIVE_CAREGIVER = `c.status IS NOT 'archived' AND ${notInternalTestCaregiverSql('c')}`;
const ACTIVE_STAFF = "EXISTS (SELECT 1 FROM staff_member WHERE email = ? AND status = 'active')";
const SMALL_NUMBER = 5;

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

async function staffActive(db, actor) {
  return Boolean(await db.prepare(`SELECT 1 AS ok WHERE ${ACTIVE_STAFF}`).bind(actor).first());
}

// Counts whose base is smaller than SMALL_NUMBER are withheld, never shown.
function suppressedCount(value, base) {
  return base < SMALL_NUMBER ? { value: null, suppressed: true, base } : { value, suppressed: false, base };
}

function daysBetween(from, to) {
  const norm = (v) => {
    const s = String(v).replace(' ', 'T');
    return s.includes('T') || s.includes('Z') ? s : `${s}T00:00:00Z`;
  };
  const a = Date.parse(norm(from));
  const b = Date.parse(norm(to));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

// GET /api/staff/journey-queue — the whole staff follow-up surface in one read.
export async function readJourneyQueue(db, actorEmail) {
  const actor = normalizeEmail(actorEmail);
  if (!actor) return fail(400, 'staff identity required');
  if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
  // Content-free view audit: who opened the queue and when, never what it contained.
  await db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
    VALUES (?, 'journey.queue.view', 'caregiver_journey', 'queue', NULL, NULL)`).bind(actor).run();

  const today = new Date().toISOString().slice(0, 10);
  const soon = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  // --- Queue source 1: open follow-up tasks needing attention ---
  const { results: tasks } = await db.prepare(`SELECT f.id, f.caregiver_id, c.first_name,
      f.kind, f.due, f.assignee, f.need_id, f.created_at
    FROM followup f JOIN caregiver c ON c.id = f.caregiver_id
    WHERE f.status = 'open' AND ${LIVE_CAREGIVER}
    ORDER BY f.due IS NULL, f.due, f.id`).all();
  const taskRows = (tasks || []).map((t) => {
    const due = t.due ? String(t.due).slice(0, 10) : null;
    return {
      kind: 'task',
      id: t.id,
      caregiver_id: t.caregiver_id,
      caregiver_first_name: t.first_name || null,
      task_kind: t.kind,
      due,
      overdue: Boolean(due && due < today),
      due_soon: Boolean(due && due >= today && due <= soon),
      unassigned: t.assignee === null || t.assignee === undefined,
      need_id: t.need_id,
      created_at: t.created_at,
    };
  });

  // --- Queue source 2: feedback asking for follow-up ---
  const { results: feedbackRows } = await db.prepare(`SELECT fb.id, fb.caregiver_id, c.first_name,
      fb.service_kind, fb.service_id, fb.helped, fb.next_need_type, fb.respondent, fb.created_at,
      COALESCE(d.occurred_at, r.created_at) AS service_at
    FROM support_feedback fb
    JOIN caregiver c ON c.id = fb.caregiver_id
    LEFT JOIN support_delivery d ON fb.service_kind = 'delivery' AND d.id = fb.service_id
    LEFT JOIN registration r ON fb.service_kind = 'registration' AND r.id = fb.service_id
    WHERE fb.status = 'answered' AND ${LIVE_CAREGIVER}
      AND (fb.helped IN ('not_at_all', 'a_little') OR fb.next_need_type IS NOT NULL)
    ORDER BY fb.created_at, fb.id`).all();
  const feedbackQueue = (feedbackRows || []).map((f) => ({
    kind: 'feedback',
    id: f.id,
    caregiver_id: f.caregiver_id,
    caregiver_first_name: f.first_name || null,
    service_kind: f.service_kind,
    service_id: f.service_id,
    service_at: f.service_at || null,
    helped: f.helped || null, // scale code only (not_at_all / a_little / somewhat / a_lot / prefer_not)
    low_helped: f.helped === 'not_at_all' || f.helped === 'a_little',
    next_need_type: NEED_TYPES.includes(f.next_need_type) ? f.next_need_type : null,
    respondent: f.respondent,
    created_at: f.created_at,
  }));

  // Attention first: overdue tasks, then unassigned, then due-soon, then feedback signals
  // (low help or a requested next need), oldest first inside each band.
  const rank = (r) => (r.kind === 'task' ? (r.overdue ? 0 : r.unassigned ? 1 : r.due_soon ? 2 : 3) : 4);
  const queue = [...taskRows, ...feedbackQueue]
    .sort((a, b) => rank(a) - rank(b) || String(a.due || a.created_at || '').localeCompare(String(b.due || b.created_at || '')) || a.id - b.id);

  // --- Basic counts with coverage labels and small-number suppression ---
  const { results: needCounts } = await db.prepare(`SELECT
      SUM(CASE WHEN state IN ('open','in_progress') THEN 1 ELSE 0 END) AS open_needs,
      COUNT(*) AS total_needs,
      COUNT(DISTINCT caregiver_id) AS caregivers_with_needs
    FROM caregiver_need n JOIN caregiver c ON c.id = n.caregiver_id
    WHERE ${LIVE_CAREGIVER}`).all();
  const nc = needCounts?.[0] || {};

  const { results: serviceCounts } = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM support_delivery d JOIN caregiver c ON c.id = d.caregiver_id
        WHERE ${LIVE_CAREGIVER})
      + (SELECT COUNT(*) FROM registration r JOIN caregiver c ON c.id = r.caregiver_id
        WHERE r.status = 'attended' AND ${LIVE_CAREGIVER}) AS received,
      (SELECT COUNT(*) FROM followup f JOIN caregiver c ON c.id = f.caregiver_id
        WHERE f.status = 'open' AND ${LIVE_CAREGIVER}) AS open_tasks,
      (SELECT COUNT(*) FROM followup f JOIN caregiver c ON c.id = f.caregiver_id
        WHERE f.status = 'open' AND ${LIVE_CAREGIVER}
          AND f.due IS NOT NULL AND substr(f.due, 1, 10) < ?) AS overdue_tasks,
      (SELECT COUNT(*) FROM followup f JOIN caregiver c ON c.id = f.caregiver_id
        WHERE f.status = 'open' AND ${LIVE_CAREGIVER} AND f.assignee IS NULL) AS unassigned_tasks`
    ).bind(today).all();
  const sc = serviceCounts?.[0] || {};

  const { results: fbCounts } = await db.prepare(`SELECT
      COUNT(*) AS services_with_feedback,
      SUM(CASE WHEN fb.status = 'answered' THEN 1 ELSE 0 END) AS answered,
      SUM(CASE WHEN fb.status = 'declined' THEN 1 ELSE 0 END) AS declined,
      SUM(CASE WHEN fb.status = 'not_asked' THEN 1 ELSE 0 END) AS not_asked,
      SUM(CASE WHEN fb.status = 'answered' AND fb.helped IN ('somewhat','a_lot') THEN 1 ELSE 0 END) AS helped,
      SUM(CASE WHEN fb.status = 'answered' AND fb.helped IS NOT NULL AND fb.helped <> 'prefer_not' THEN 1 ELSE 0 END) AS answered_helped,
      SUM(CASE WHEN fb.status = 'answered' AND fb.helped IN ('not_at_all','a_little','not_sure','prefer_not') THEN 1 ELSE 0 END) AS helped_other_or_unsure,
      SUM(CASE WHEN fb.status = 'answered' AND fb.next_need_type IS NOT NULL THEN 1 ELSE 0 END) AS requested_next_need
    FROM support_feedback fb JOIN caregiver c ON c.id = fb.caregiver_id
    WHERE ${LIVE_CAREGIVER}`).all();
  const fc = fbCounts?.[0] || {};
  const totalFeedbackServices = Number(sc.received || 0);

  // Median days from a caregiver's first open need to their first received support,
  // over caregivers who have both. Withheld under the small-number floor.
  const { results: ttfRows } = await db.prepare(`WITH first_need AS (
      SELECT caregiver_id, MIN(created_at) AS first_need_at FROM caregiver_need GROUP BY caregiver_id
    ), first_received AS (
      SELECT caregiver_id, MIN(at) AS first_received_at FROM (
        SELECT caregiver_id, occurred_at AS at FROM support_delivery
        UNION ALL
        SELECT r.caregiver_id, COALESCE(e.starts_at, r.created_at) AS at
        FROM registration r JOIN event e ON e.id = r.event_id WHERE r.status = 'attended'
      ) GROUP BY caregiver_id
    )
    SELECT n.first_need_at, v.first_received_at
    FROM first_need n JOIN first_received v ON v.caregiver_id = n.caregiver_id
    JOIN caregiver c ON c.id = n.caregiver_id
    WHERE ${LIVE_CAREGIVER}`).all();
  const ttfAll = (ttfRows || []).map((r) => daysBetween(r.first_need_at, r.first_received_at));
  // Negative diffs (support recorded before the need) and unparseable pairs are excluded
  // and counted, never clamped into the median (ct-2 c7744203150).
  const ttfDays = ttfAll.filter((d) => d !== null && d >= 0).sort((a, b) => a - b);
  const ttfExcluded = ttfAll.length - ttfDays.length;
  const ttfMedian = ttfDays.length
    ? (ttfDays.length % 2 ? ttfDays[(ttfDays.length - 1) / 2]
      : Math.round((ttfDays[ttfDays.length / 2 - 1] + ttfDays[ttfDays.length / 2]) / 2))
    : null;

  return {
    ok: true,
    status: 200,
    generated_at: new Date().toISOString(),
    queue,
    counts: {
      needs: {
        open: Number(nc.open_needs || 0),
        total: Number(nc.total_needs || 0),
        caregivers: Number(nc.caregivers_with_needs || 0),
      },
      services_received: Number(sc.received || 0),
      followups: {
        open: Number(sc.open_tasks || 0),
        overdue: Number(sc.overdue_tasks || 0),
        unassigned: Number(sc.unassigned_tasks || 0),
      },
      feedback: {
        services_with_feedback: Number(fc.services_with_feedback || 0),
        services_eligible: totalFeedbackServices,
        answered: Number(fc.answered || 0),
        declined: Number(fc.declined || 0),
        not_asked: Number(fc.not_asked || 0),
        unanswered: Math.max(0, totalFeedbackServices - Number(fc.services_with_feedback || 0)),
        // "N of M who answered that question": M counts only rows that actually answered
        // the helped question — skipped (null) and per-question 'prefer_not' are excluded
        // from both numerator base and the <5 suppression floor (ct-2 c7744203150).
        helped_somewhat_or_lot: {
          ...suppressedCount(Number(fc.helped || 0), Number(fc.answered_helped || 0)),
          of: Number(fc.answered_helped || 0),
        },
        helped_other_or_unsure: suppressedCount(Number(fc.helped_other_or_unsure || 0), Number(fc.answered || 0)),
        requested_next_need: suppressedCount(Number(fc.requested_next_need || 0), Number(fc.answered || 0)),
      },
      days_to_first_support: { ...suppressedCount(ttfMedian, ttfDays.length), excluded: ttfExcluded },
    },
    coverage: {
      note: 'Counts cover non-archived caregivers only. Unanswered, declined and not-asked services are never counted as negative feedback. "Said it helped" counts only caregivers who answered that question. Counts based on fewer than 5 responses are withheld; need-to-first-support pairs where support predated the need are excluded from the median (see days_to_first_support.excluded).',
      feedback_window: 'all recorded feedback to date',
    },
  };
}
