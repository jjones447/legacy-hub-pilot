// Caregiver support journey, increment 3 (legacy-caregiver-hub#158): the brief optional
// feedback question after actual support — candidate schema 0026 support_feedback, per the
// access table c7543422085 and SEC2 ruling c7642746247.
//
// Only used when CAREGIVER_JOURNEY is '1'; otherwise every feedback route answers 404.
// One row per (caregiver, service, instrument version): a verified caregiver answers for
// themself in the portal (respondent 'caregiver_portal'), or active Staff record a verbatim
// phone/in-person answer ('staff_recorded_verbatim'). Staff impressions are never stored
// as caregiver answers, and a declined / not_asked service is never counted as negative.
//
// Guards follow increments 1–2: the write is one D1 batch (row + audit together), active
// Staff and a non-archived caregiver are rechecked inside that statement, corrections are
// compare-and-swap on revision, and the free-text comment is audited as length + SHA-256
// only. Only received evidence can be asked about: a support_delivery row or an attended
// registration — never a recommendation, a scheduled registration or a no-show.

import { normalizeEmail } from './staff.js';
import {
  NEED_TYPES, REASON_MAX,
  journeyEnabled, isJourneySchemaMissing,
} from './journey-needs.mjs';

export { journeyEnabled, isJourneySchemaMissing };

export const INSTRUMENT_VERSION = 'journey-feedback-v1';
export const FEEDBACK_SCALE = ['not_at_all', 'a_little', 'somewhat', 'a_lot', 'not_sure', 'prefer_not'];
export const FEEDBACK_STATUSES = ['answered', 'declined', 'not_asked'];
// The reviewed questions, in order, with their plain-language prompts for UI copy.
// Wording is Shanelle's Dec 8 approved set verbatim (ct-2 c7743298403): two questions only —
// the third (supported) column stays nullable and unasked until she approves it.
export const FEEDBACK_QUESTIONS = [
  { key: 'helped', prompt: 'Did this help with what you came to Legacy for?' },
  { key: 'equipped', prompt: 'Do you feel better equipped?' },
];
// Columns kept for the unapproved third question: validated if ever sent, never asked in v1.
const UNASKED_KEYS = ['supported'];
export const FEEDBACK_SCALE_LABELS = {
  not_at_all: 'Not at all', a_little: 'A little', somewhat: 'Somewhat',
  a_lot: 'A lot', not_sure: 'Not sure', prefer_not: 'Prefer not to answer',
};
export const COMMENT_MAX = 500;

const ACTIVE_STAFF = "EXISTS (SELECT 1 FROM staff_member WHERE email = ? AND status = 'active')";
const LIVE_CAREGIVER = "EXISTS (SELECT 1 FROM caregiver WHERE id = ? AND status IS NOT 'archived')";
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SERVICE_KINDS = ['delivery', 'registration'];

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

function boundedText(value, max) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string') return { error: true };
  const text = value.trim();
  if (!text) return { value: null };
  if ([...text].length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return { error: true };
  return { value: text };
}

function revisionOf(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

async function textDigest(text) {
  if (text === null) return null;
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return { length: [...text].length, sha256: [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('') };
}

async function staffActive(db, actor) {
  return Boolean(await db.prepare(`SELECT 1 AS ok WHERE ${ACTIVE_STAFF}`).bind(actor).first());
}

// Validates the answer payload. 'answered' needs at least one of the two asked questions;
// skipped questions stay null — distinct from 'Not at all' (ct-2 c7743298403 item 3).
// 'declined' and 'not_asked' carry no answers at all — an unanswered service is never a
// negative score. Portal caregivers may only answer or decline; 'not_asked' is Staff-side.
function validateAnswers(input, { staff }) {
  const status = input?.status;
  if (!FEEDBACK_STATUSES.includes(status) || (!staff && status === 'not_asked')) {
    return { error: 'Choose answered or declined.' };
  }
  const out = { status, helped: null, equipped: null, supported: null };
  for (const key of [...FEEDBACK_QUESTIONS.map((q) => q.key), ...UNASKED_KEYS]) {
    const value = input?.[key];
    if (value === undefined || value === null || value === '') continue;
    if (!FEEDBACK_SCALE.includes(value)) return { error: 'Choose an answer from the list.' };
    out[key] = value;
  }
  const askedKeys = FEEDBACK_QUESTIONS.map((q) => q.key);
  if (status === 'answered' && !askedKeys.some((key) => out[key] !== null)) {
    return { error: 'Answer at least one question, or choose declined.' };
  }
  if (status !== 'answered' && (out.helped !== null || out.equipped !== null || out.supported !== null)) {
    return { error: 'Declined and not-asked records carry no answers.' };
  }
  const comment = boundedText(input?.comment, COMMENT_MAX);
  if (comment.error) return { error: `Keep the comment to ${COMMENT_MAX} characters or fewer.` };
  out.comment = comment.value;
  const nextNeed = input?.next_need_type;
  if (nextNeed !== undefined && nextNeed !== null && nextNeed !== '' && !NEED_TYPES.includes(nextNeed)) {
    return { error: 'Choose a next need from the list.' };
  }
  out.next_need_type = nextNeed || null;
  return { ok: true, answers: out };
}

// A feedback target must be received evidence for THIS caregiver: a support_delivery row,
// or an attended registration. Returns the display label parts for lists and audit-free UI.
async function feedbackTarget(db, caregiverId, kind, serviceId) {
  if (!SERVICE_KINDS.includes(kind) || !Number.isSafeInteger(serviceId) || serviceId < 1) {
    return { error: 'Choose the support this feedback is about.' };
  }
  if (kind === 'delivery') {
    const row = await db.prepare(`SELECT id, service_type, occurred_at FROM support_delivery
      WHERE id = ? AND caregiver_id = ?`).bind(serviceId, caregiverId).first();
    return row ? { kind, id: row.id, label: row.service_type, at: row.occurred_at } : { error: 'That support does not belong to this caregiver.' };
  }
  const row = await db.prepare(`SELECT r.id, e.title AS service_type, COALESCE(e.starts_at, r.created_at) AS at
    FROM registration r JOIN event e ON e.id = r.event_id
    WHERE r.id = ? AND r.caregiver_id = ? AND r.status = 'attended'`).bind(serviceId, caregiverId).first();
  return row ? { kind, id: row.id, label: row.service_type, at: row.at } : { error: 'That support does not belong to this caregiver.' };
}

const FEEDBACK_COLUMNS = `id, caregiver_id, service_kind, service_id, instrument_version, status,
  helped, equipped, supported, comment, next_need_type, respondent, revision, created_at, updated_at`;

// POST create — shared by the portal owner route and the Staff verbatim route.
// opts: { actor } is the staff email for staff_recorded_verbatim, or the caregiver id for
// caregiver_portal; { caregiverId } is the record owner (session-derived for portal).
export async function createFeedback(db, { actor, caregiverId, respondent, input }) {
  const staff = respondent === 'staff_recorded_verbatim';
  if (staff) {
    const email = normalizeEmail(actor);
    if (!email) return fail(400, 'staff identity required');
    actor = email;
  } else if (respondent !== 'caregiver_portal') {
    return fail(400, 'unknown respondent');
  }
  const requestId = input?.request_id;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail(400, 'request_id is required');
  const target = await feedbackTarget(db, caregiverId, input?.service_kind, input?.service_id);
  if (target.error) return fail(400, target.error);
  const checked = validateAnswers(input, { staff });
  if (checked.error) return fail(400, checked.error);
  const a = checked.answers;
  const key = `${respondent === 'staff_recorded_verbatim' ? 'staff' : 'portal'}:${caregiverId}:fb:${requestId}`;
  const commentDigest = await textDigest(a.comment);
  const replay = async () => {
    const row = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback WHERE create_key = ?`).bind(key).first();
    if (!row) return null;
    if (staff && !(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
    if (!live) return fail(409, 'caregiver_archived');
    const same = row.service_kind === target.kind && row.service_id === target.id
      && row.status === a.status && row.helped === a.helped && row.equipped === a.equipped
      && row.supported === a.supported && row.comment === a.comment
      && row.next_need_type === a.next_need_type;
    return same ? { ok: true, status: 200, replayed: true, feedback: row } : fail(409, 'idempotency_conflict');
  };
  const earlier = await replay();
  if (earlier) return earlier;
  const guard = staff
    ? `${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`
    : LIVE_CAREGIVER;
  const guardBinds = staff ? [actor, caregiverId] : [caregiverId];
  try {
    const [insert] = await db.batch([
      db.prepare(`INSERT INTO support_feedback (caregiver_id, service_kind, service_id,
          instrument_version, status, helped, equipped, supported, comment, next_need_type,
          respondent, revision, create_key, created_at, updated_at, updated_by)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, datetime('now'), datetime('now'), ?
        WHERE ${guard}`)
        .bind(caregiverId, target.kind, target.id, INSTRUMENT_VERSION, a.status, a.helped,
          a.equipped, a.supported, a.comment, a.next_need_type, respondent, key,
          staff ? actor : caregiverId, ...guardBinds),
      db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
        SELECT ?, 'journey.feedback.record', 'support_feedback', CAST(id AS TEXT), NULL, ?
        FROM support_feedback WHERE create_key = ? AND changes() = 1`)
        .bind(staff ? actor : caregiverId, JSON.stringify({
          caregiver_id: caregiverId, service_kind: target.kind, service_id: target.id,
          instrument_version: INSTRUMENT_VERSION, status: a.status, respondent,
          comment: commentDigest, next_need_type: a.next_need_type }), key),
    ]);
    if (!insert.meta.changes) {
      if (staff && !(await staffActive(db, actor))) return fail(403, 'staff_inactive');
      const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
      if (!live) return fail(409, 'caregiver_archived');
      return fail(400, target.error || 'Choose the support this feedback is about.');
    }
  } catch (error) {
    const winner = await replay();
    if (winner) return winner;
    if (/UNIQUE/i.test(String(error?.message))) return fail(409, 'feedback_already_recorded');
    throw error;
  }
  const row = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback WHERE create_key = ?`).bind(key).first();
  return { ok: true, status: 201, feedback: row };
}

// POST revise — compare-and-swap correction. Portal owners revise only their own
// caregiver_portal rows; Staff revise only staff_recorded_verbatim rows (a caregiver's own
// words are never overwritten by Staff). The comment digest is audited, never the text.
export async function reviseFeedback(db, { actor, caregiverId, respondent, input }) {
  const staff = respondent === 'staff_recorded_verbatim';
  if (staff) {
    const email = normalizeEmail(actor);
    if (!email) return fail(400, 'staff identity required');
    actor = email;
  } else if (respondent !== 'caregiver_portal') {
    return fail(400, 'unknown respondent');
  }
  const feedbackId = Number(input?.feedback_id);
  const revision = revisionOf(input?.revision);
  if (!Number.isSafeInteger(feedbackId) || feedbackId < 1) return fail(400, 'invalid feedback id');
  if (!revision) return fail(400, 'revision is required');
  const current = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback WHERE id = ?`)
    .bind(feedbackId).first();
  // Staff revise by feedback id alone (the row carries its caregiver); the portal owner must
  // match the session caregiver exactly.
  const ownerId = staff ? current?.caregiver_id : caregiverId;
  if (!current || current.respondent !== respondent
      || current.instrument_version !== INSTRUMENT_VERSION
      || (!staff && current.caregiver_id !== caregiverId)) {
    return fail(404, 'feedback not found');
  }
  caregiverId = ownerId;
  const checked = validateAnswers(input, { staff });
  if (checked.error) return fail(400, checked.error);
  const a = checked.answers;
  if (current.status === a.status && current.helped === a.helped && current.equipped === a.equipped
      && current.supported === a.supported && current.comment === a.comment
      && current.next_need_type === a.next_need_type) {
    return fail(409, 'no_change', { revision: current.revision });
  }
  const commentDigest = await textDigest(a.comment);
  const guard = staff
    ? `${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`
    : `${LIVE_CAREGIVER} AND caregiver_id = ?`;
  const guardBinds = staff ? [actor, caregiverId] : [caregiverId, caregiverId];
  const [update] = await db.batch([
    db.prepare(`UPDATE support_feedback SET status = ?, helped = ?, equipped = ?, supported = ?,
        comment = ?, next_need_type = ?, revision = revision + 1,
        updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND revision = ? AND respondent = ? AND instrument_version = ? AND ${guard}`)
      .bind(a.status, a.helped, a.equipped, a.supported, a.comment, a.next_need_type,
        staff ? actor : caregiverId, feedbackId, revision, respondent, INSTRUMENT_VERSION, ...guardBinds),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.feedback.revise', 'support_feedback', ?, ?, ? WHERE changes() = 1`)
      .bind(staff ? actor : caregiverId, String(feedbackId),
        JSON.stringify({ status: current.status, revision: current.revision,
          comment: await textDigest(current.comment) }),
        JSON.stringify({ status: a.status, revision: revision + 1,
          comment: commentDigest, next_need_type: a.next_need_type })),
  ]);
  if (!update.meta.changes) {
    if (staff && !(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
    if (!live) return fail(409, 'caregiver_archived');
    return fail(409, 'stale_revision', { revision: current.revision });
  }
  const row = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback WHERE id = ?`).bind(feedbackId).first();
  return { ok: true, status: 200, feedback: row };
}

// Staff read: every feedback row for the caregiver, with the same content-free
// journey.view audit row increment 2 writes on a timeline open.
export async function readFeedback(db, actorEmail, caregiverId) {
  const caregiver = await db.prepare('SELECT id, status FROM caregiver WHERE id = ?').bind(caregiverId).first();
  if (!caregiver) return fail(404, 'caregiver not found');
  await db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
    VALUES (?, 'journey.view', 'caregiver', ?, NULL, NULL)`).bind(normalizeEmail(actorEmail), caregiverId).run();
  if (caregiver.status === 'archived') return { ok: true, status: 200, archived: true, feedback: [] };
  const { results } = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback
    WHERE caregiver_id = ? ORDER BY created_at, id`).bind(caregiverId).all();
  return { ok: true, status: 200, archived: false, feedback: results || [] };
}

// Portal read: the caregiver's own received services (each with its feedback or null) plus
// their feedback rows. Only received evidence is askable; nothing else is exposed.
export async function readPortalFeedback(db, caregiverId) {
  const caregiver = await db.prepare(`SELECT id, status FROM caregiver WHERE id = ?`).bind(caregiverId).first();
  if (!caregiver) return fail(404, 'caregiver not found');
  if (caregiver.status === 'archived') return { ok: true, status: 200, archived: true, services: [], feedback: [] };
  const { results: deliveries } = await db.prepare(`SELECT id, service_type, occurred_at FROM support_delivery
    WHERE caregiver_id = ? ORDER BY occurred_at, id`).bind(caregiverId).all();
  const { results: registrations } = await db.prepare(`SELECT r.id, e.title AS service_type,
      COALESCE(e.starts_at, r.created_at) AS at
    FROM registration r JOIN event e ON e.id = r.event_id
    WHERE r.caregiver_id = ? AND r.status = 'attended' ORDER BY at, r.id`).bind(caregiverId).all();
  const { results: feedback } = await db.prepare(`SELECT ${FEEDBACK_COLUMNS} FROM support_feedback
    WHERE caregiver_id = ? ORDER BY created_at, id`).bind(caregiverId).all();
  const byService = new Map((feedback || []).map((f) => [`${f.service_kind}:${f.service_id}`, f]));
  const services = [
    ...(deliveries || []).map((d) => ({ kind: 'delivery', id: d.id, label: d.service_type, at: d.occurred_at,
      feedback: byService.get(`delivery:${d.id}`) || null })),
    ...(registrations || []).map((r) => ({ kind: 'registration', id: r.id, label: r.service_type, at: r.at,
      feedback: byService.get(`registration:${r.id}`) || null })),
  ].sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.kind.localeCompare(b.kind) || a.id - b.id);
  return { ok: true, status: 200, archived: false, services, feedback: feedback || [],
    instrument_version: INSTRUMENT_VERSION, questions: FEEDBACK_QUESTIONS, scale: FEEDBACK_SCALE_LABELS };
}
