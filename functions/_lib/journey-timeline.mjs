// Caregiver support journey, increment 2 (legacy-caregiver-hub#158): the staff-only support
// timeline — recommended, scheduled and received — projected from support_recommendation,
// support_delivery (candidate schema 0025) and the existing registration/event tables.
// Storage is additive; event participation is never copied into delivery rows, and a
// recommendation linked to a registration is one timeline entry, not two.
//
// Only used when CAREGIVER_JOURNEY is '1'; otherwise every timeline route answers 404.
// Writes follow increment 1's rules: one D1 batch per change (row + audit together), the
// actor rechecked as a current active staff_member and the caregiver not archived inside
// that statement, compare-and-swap on revision, and free text audited as length + SHA-256.
// A recommendation never asserts delivery: only an attended registration or a
// support_delivery row is received evidence. minutes stays NULL — respite hours are
// unknown until #369's hours storage is qualified.

import { normalizeEmail } from './staff.js';
import {
  NEED_TYPES, STAFF_NEED_SOURCES, REASON_MAX, OTHER_TEXT_MAX,
  journeyEnabled, isJourneySchemaMissing,
} from './journey-needs.mjs';

export { journeyEnabled, isJourneySchemaMissing };

const ACTIVE_STAFF = "EXISTS (SELECT 1 FROM staff_member WHERE email = ? AND status = 'active')";
const LIVE_CAREGIVER = "EXISTS (SELECT 1 FROM caregiver WHERE id = ? AND status IS NOT 'archived')";
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SERVICE_TYPE_MAX = 120;
const EVIDENCE_REFS = ['staff_in_person', 'staff_phone', 'referral_confirmed', 'other'];
const REC_STATES = ['recommended', 'scheduled', 'declined', 'withdrawn'];
// occurred_at accepts a calendar date or a full ISO-8601 instant, bounded length.
const OCCURRED_AT = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

function boundedText(value, max) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string') return { error: true };
  const text = value.trim();
  if (!text) return { value: null };
  if ([...text].length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return { error: true };
  return { value: text };
}

function requiredText(value, max, label) {
  const text = boundedText(value, max);
  if (text.error) return { error: `Keep ${label} to ${max} characters or fewer.` };
  if (text.value === null) return { error: `Enter ${label}.` };
  return text;
}

function revisionOf(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function occurredAtOf(value) {
  if (typeof value !== 'string' || value.length > 40 || !OCCURRED_AT.test(value.trim())) return null;
  return value.trim();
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

// Why a guarded write changed nothing: inactive Staff, an archived caregiver, or a stale
// revision (someone else saved first). The caller reloads and decides again.
async function refusal(db, actor, table, id, caregiverId) {
  if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
  const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
  if (!live) return fail(409, 'caregiver_archived');
  const row = await db.prepare(`SELECT revision FROM ${table} WHERE id = ?`).bind(id).first();
  return fail(409, 'stale_revision', { revision: row?.revision ?? null });
}

async function needFor(db, caregiverId, needId) {
  if (needId === null || needId === undefined) return { need_id: null };
  if (!Number.isSafeInteger(needId) || needId < 1) return { error: 'need_not_found' };
  const need = await db.prepare('SELECT 1 AS ok FROM caregiver_need WHERE id = ? AND caregiver_id = ?')
    .bind(needId, caregiverId).first();
  return need ? { need_id: needId } : { error: 'need_not_found' };
}

const REC_COLUMNS = `id, caregiver_id, need_id, service_type, recommended_at, source, recorded_by,
  status, registration_id, revision, created_at, updated_at`;
const DELIVERY_COLUMNS = `id, caregiver_id, need_id, service_type, occurred_at, evidence_source,
  evidence_ref, recorded_by, minutes, revision, created_at, updated_at`;

// GET /api/staff/caregiver/:id/timeline. One content-free journey.view audit row gates the
// response exactly as the needs view does; an archived caregiver's timeline is hidden.
// The projection merges three sources without double counting: a recommendation that names
// a registration_id folds that registration into its own entry; every other non-cancelled
// registration, delivery and standalone recommendation is its own entry.
export async function readTimeline(db, actorEmail, caregiverId) {
  const caregiver = await db.prepare('SELECT id, status FROM caregiver WHERE id = ?').bind(caregiverId).first();
  if (!caregiver) return fail(404, 'caregiver not found');
  const viewed = () => db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
    VALUES (?, 'journey.view', 'caregiver', ?, NULL, NULL)`).bind(normalizeEmail(actorEmail), caregiverId).run();
  if (caregiver.status === 'archived') {
    await viewed();
    return { ok: true, status: 200, archived: true, needs: [], entries: [] };
  }
  const { results: needs } = await db.prepare(`SELECT id, need_type, other_text, state FROM caregiver_need
    WHERE caregiver_id = ? ORDER BY created_at, id`).bind(caregiverId).all();
  const { results: recommendations } = await db.prepare(`SELECT ${REC_COLUMNS} FROM support_recommendation
    WHERE caregiver_id = ? ORDER BY recommended_at, id`).bind(caregiverId).all();
  const { results: deliveries } = await db.prepare(`SELECT ${DELIVERY_COLUMNS} FROM support_delivery
    WHERE caregiver_id = ? ORDER BY occurred_at, id`).bind(caregiverId).all();
  const { results: registrations } = await db.prepare(`SELECT r.id, r.event_id, r.status, r.created_at,
      e.title AS event_title, e.type AS event_type, e.starts_at, e.ends_at
    FROM registration r JOIN event e ON e.id = r.event_id
    WHERE r.caregiver_id = ? ORDER BY e.starts_at, r.id`).bind(caregiverId).all();
  await viewed();

  const needName = new Map(needs.map((n) => [n.id, n.need_type === 'other' ? `Other: ${n.other_text || ''}` : n.need_type]));
  const linked = new Set(recommendations.map((r) => r.registration_id).filter((id) => id !== null));
  const entries = [];
  for (const rec of recommendations) {
    const reg = rec.registration_id !== null
      ? registrations.find((r) => r.id === rec.registration_id) || null : null;
    entries.push({
      kind: 'recommendation', id: `rec-${rec.id}`, state: rec.status,
      service_type: rec.service_type, need_id: rec.need_id,
      need_label: rec.need_id !== null ? (needName.get(rec.need_id) || null) : null,
      at: rec.recommended_at, source: rec.source, recorded_by: rec.recorded_by,
      revision: rec.revision,
      registration: reg ? {
        id: reg.id, event_id: reg.event_id, title: reg.event_title, type: reg.event_type,
        starts_at: reg.starts_at, ends_at: reg.ends_at, status: reg.status,
      } : null,
    });
  }
  for (const reg of registrations) {
    if (linked.has(reg.id) || reg.status === 'cancelled') continue;
    entries.push({
      kind: 'event', id: `reg-${reg.id}`,
      state: reg.status === 'attended' ? 'received' : reg.status === 'no_show' ? 'no_show' : 'scheduled',
      service_type: reg.event_title, need_id: null, need_label: null,
      at: reg.starts_at || reg.created_at, source: 'registration', recorded_by: null,
      registration: { id: reg.id, event_id: reg.event_id, title: reg.event_title, type: reg.event_type,
        starts_at: reg.starts_at, ends_at: reg.ends_at, status: reg.status },
    });
  }
  for (const delivery of deliveries) {
    entries.push({
      kind: 'delivery', id: `del-${delivery.id}`, state: 'received',
      service_type: delivery.service_type, need_id: delivery.need_id,
      need_label: delivery.need_id !== null ? (needName.get(delivery.need_id) || null) : null,
      at: delivery.occurred_at, source: delivery.evidence_source, recorded_by: delivery.recorded_by,
      evidence_ref: delivery.evidence_ref, minutes: delivery.minutes, revision: delivery.revision,
    });
  }
  entries.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id));
  return { ok: true, status: 200, archived: false, needs, entries };
}

// POST /api/staff/caregiver/:id/recommendations
// { request_id, service_type, need_id?, source } — a retried request_id is one row.
export async function createRecommendation(db, actorEmail, caregiverId, input) {
  const actor = normalizeEmail(actorEmail);
  const requestId = input?.request_id;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail(400, 'request_id is required');
  const service = requiredText(input?.service_type, SERVICE_TYPE_MAX, 'the service');
  if (service.error) return fail(400, service.error);
  if (!STAFF_NEED_SOURCES.includes(input?.source)) {
    return fail(400, 'Say how this recommendation was made (phone, in person or other).');
  }
  const need = await needFor(db, caregiverId, input?.need_id ?? null);
  if (need.error) return fail(400, 'That need does not belong to this caregiver.');
  const key = `staff:${caregiverId}:rec:${requestId}`;
  const replay = async () => {
    const row = await db.prepare(`SELECT id, caregiver_id, service_type, need_id, source FROM support_recommendation
      WHERE create_key = ?`).bind(key).first();
    if (!row) return null;
    if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
    if (!live) return fail(404, 'caregiver not found');
    const same = row.caregiver_id === caregiverId && row.service_type === service.value
      && row.need_id === need.need_id && row.source === input.source;
    return same ? { ok: true, status: 200, replayed: true, recommendation: { id: row.id } } : fail(409, 'idempotency_conflict');
  };
  const earlier = await replay();
  if (earlier) return earlier;
  try {
    const [insert] = await db.batch([
      db.prepare(`INSERT INTO support_recommendation (caregiver_id, need_id, service_type, source,
          recorded_by, status, revision, create_key, created_at, updated_at, updated_by)
        SELECT ?, ?, ?, ?, ?, 'recommended', 1, ?, datetime('now'), datetime('now'), ?
        WHERE ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}
          AND (? IS NULL OR EXISTS (SELECT 1 FROM caregiver_need WHERE id = ? AND caregiver_id = ?))`)
        .bind(caregiverId, need.need_id, service.value, input.source, actor, key, actor, actor, caregiverId,
          need.need_id, need.need_id, caregiverId),
      db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
        SELECT ?, 'journey.recommendation.create', 'support_recommendation', CAST(id AS TEXT), NULL, ?
        FROM support_recommendation WHERE create_key = ? AND changes() = 1`)
        .bind(actor, JSON.stringify({ caregiver_id: caregiverId, service_type: service.value,
          need_id: need.need_id, source: input.source, status: 'recommended' }), key),
    ]);
    if (!insert.meta.changes) {
      if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
      const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
      if (!live) return fail(404, 'caregiver not found');
      return fail(400, 'That need does not belong to this caregiver.');
    }
  } catch (error) {
    const winner = await replay();
    if (winner) return winner;
    if (/UNIQUE/i.test(String(error?.message))) return fail(409, 'idempotency_conflict');
    throw error;
  }
  const row = await db.prepare(`SELECT ${REC_COLUMNS} FROM support_recommendation WHERE create_key = ?`).bind(key).first();
  return { ok: true, status: 201, recommendation: row };
}

// POST /api/staff/recommendation/:id/state  { state, reason?, registration_id?, revision }
// 'scheduled' may link an existing registration of the same caregiver; 'declined' and
// 'withdrawn' require a reason. A recommendation is never 'received' — delivery evidence
// is separate.
export async function setRecommendationState(db, actorEmail, recId, input) {
  const actor = normalizeEmail(actorEmail);
  const target = input?.state;
  const revision = revisionOf(input?.revision);
  if (!REC_STATES.includes(target)) return fail(400, 'Choose a recommendation state from the list.');
  if (!revision) return fail(400, 'revision is required');
  const reason = boundedText(input.reason, REASON_MAX);
  if (reason.error) return fail(400, `Keep the reason to ${REASON_MAX} characters or fewer.`);
  if (['declined', 'withdrawn'].includes(target) && reason.value === null) {
    return fail(400, 'Give a reason for this change.');
  }
  let registrationId = null;
  if (input?.registration_id !== undefined && input.registration_id !== null) {
    if (!Number.isSafeInteger(input.registration_id) || input.registration_id < 1) {
      return fail(400, 'Choose an existing registration.');
    }
    registrationId = input.registration_id;
  }
  const current = await db.prepare(`SELECT caregiver_id, status, registration_id, revision
    FROM support_recommendation WHERE id = ?`).bind(recId).first();
  if (!current) return fail(404, 'recommendation not found');
  if (current.status === target && (registrationId === null || registrationId === current.registration_id)) {
    return fail(409, 'no_change', { revision: current.revision });
  }
  if (registrationId !== null) {
    const reg = await db.prepare('SELECT 1 AS ok FROM registration WHERE id = ? AND caregiver_id = ?')
      .bind(registrationId, current.caregiver_id).first();
    if (!reg) return fail(400, 'registration_not_found');
  }
  const digest = await textDigest(reason.value);
  const nextRegistration = registrationId === null ? current.registration_id : registrationId;
  const [update] = await db.batch([
    db.prepare(`UPDATE support_recommendation SET status = ?, registration_id = ?, revision = revision + 1,
        updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND revision = ? AND status = ? AND ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`)
      .bind(target, nextRegistration, actor, recId, revision, current.status, actor, current.caregiver_id),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.recommendation.state', 'support_recommendation', ?, ?, ? WHERE changes() = 1`)
      .bind(actor, String(recId), JSON.stringify({ status: current.status, revision,
        registration_id: current.registration_id }),
        JSON.stringify({ status: target, revision: revision + 1, registration_id: nextRegistration,
          reason: digest })),
  ]);
  if (!update.meta.changes) {
    if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    return refusal(db, actor, 'support_recommendation', recId, current.caregiver_id);
  }
  return { ok: true, status: 200,
    recommendation: await db.prepare(`SELECT ${REC_COLUMNS} FROM support_recommendation WHERE id = ?`).bind(recId).first() };
}

// POST /api/staff/caregiver/:id/deliveries
// { request_id, service_type, occurred_at, evidence_source, evidence_ref?, need_id? }
// evidence_ref is UNIQUE: a retried or duplicated record is refused, never counted twice.
// It is optional for staff who have no log or referral id; a blank ref stores an
// 'auto:<request_id>' dedupe key instead (still UNIQUE, never shown as a ref in the UI).
export async function recordDelivery(db, actorEmail, caregiverId, input) {
  const actor = normalizeEmail(actorEmail);
  const requestId = input?.request_id;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail(400, 'request_id is required');
  const service = requiredText(input?.service_type, SERVICE_TYPE_MAX, 'the service');
  if (service.error) return fail(400, service.error);
  const occurredAt = occurredAtOf(input?.occurred_at);
  if (!occurredAt) return fail(400, 'Enter the date the support was received (YYYY-MM-DD).');
  if (!EVIDENCE_REFS.includes(input?.evidence_source)) {
    return fail(400, 'Say how this delivery is known (in person, by phone, confirmed referral or other).');
  }
  const evidenceRef = boundedText(input?.evidence_ref, 120);
  if (evidenceRef.error) return fail(400, 'Keep the reference to 120 characters or fewer.');
  if (evidenceRef.value !== null && /^auto:/i.test(evidenceRef.value)) {
    return fail(400, 'Choose a different reference.');
  }
  const ref = evidenceRef.value ?? `auto:${requestId}`;
  // Auto keys are system-generated (user 'auto:' input is refused above), so only a
  // staff-entered ref is digested in audit; the auto key stays readable for dedupe review.
  const refAudit = ref.startsWith('auto:') ? ref : await textDigest(ref);
  const need = await needFor(db, caregiverId, input?.need_id ?? null);
  if (need.error) return fail(400, 'That need does not belong to this caregiver.');
  const key = `staff:${caregiverId}:del:${requestId}`;
  const replay = async () => {
    const row = await db.prepare(`SELECT id, caregiver_id, service_type, occurred_at, evidence_source,
        evidence_ref, need_id FROM support_delivery WHERE create_key = ?`).bind(key).first();
    if (!row) return null;
    if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
    if (!live) return fail(404, 'caregiver not found');
    const same = row.caregiver_id === caregiverId && row.service_type === service.value
      && row.occurred_at === occurredAt && row.evidence_source === input.evidence_source
      && row.evidence_ref === ref && row.need_id === need.need_id;
    return same ? { ok: true, status: 200, replayed: true, delivery: { id: row.id } } : fail(409, 'idempotency_conflict');
  };
  const earlier = await replay();
  if (earlier) return earlier;
  try {
    const [insert] = await db.batch([
      db.prepare(`INSERT INTO support_delivery (caregiver_id, need_id, service_type, occurred_at,
          evidence_source, evidence_ref, recorded_by, minutes, revision, create_key,
          created_at, updated_at, updated_by)
        SELECT ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, datetime('now'), datetime('now'), ?
        WHERE ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}
          AND (? IS NULL OR EXISTS (SELECT 1 FROM caregiver_need WHERE id = ? AND caregiver_id = ?))`)
        .bind(caregiverId, need.need_id, service.value, occurredAt, input.evidence_source,
          ref, actor, key, actor, actor, caregiverId, need.need_id, need.need_id, caregiverId),
      db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
        SELECT ?, 'journey.delivery.record', 'support_delivery', CAST(id AS TEXT), NULL, ?
        FROM support_delivery WHERE create_key = ? AND changes() = 1`)
        .bind(actor, JSON.stringify({ caregiver_id: caregiverId, service_type: service.value,
          occurred_at: occurredAt, evidence_source: input.evidence_source,
          evidence_ref: refAudit, need_id: need.need_id, minutes: null }), key),
    ]);
    if (!insert.meta.changes) {
      if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
      const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
      if (!live) return fail(404, 'caregiver not found');
      return fail(400, 'That need does not belong to this caregiver.');
    }
  } catch (error) {
    const winner = await replay();
    if (winner) return winner;
    if (/UNIQUE/i.test(String(error?.message))) return fail(409, 'delivery_already_recorded');
    throw error;
  }
  const row = await db.prepare(`SELECT ${DELIVERY_COLUMNS} FROM support_delivery WHERE create_key = ?`).bind(key).first();
  return { ok: true, status: 201, delivery: row };
}

// POST /api/staff/delivery/:id/correct  { occurred_at?, service_type?, need_id?, reason, revision }
// Corrections keep the same row under compare-and-swap; the reason is audited as
// length + SHA-256 only. minutes is never writable here — hours stay unknown.
export async function correctDelivery(db, actorEmail, deliveryId, input) {
  const actor = normalizeEmail(actorEmail);
  const revision = revisionOf(input?.revision);
  if (!revision) return fail(400, 'revision is required');
  const reason = boundedText(input?.reason, REASON_MAX);
  if (reason.error) return fail(400, `Keep the reason to ${REASON_MAX} characters or fewer.`);
  if (reason.value === null) return fail(400, 'Give a reason for this correction.');
  const current = await db.prepare(`SELECT caregiver_id, service_type, occurred_at, need_id, revision
    FROM support_delivery WHERE id = ?`).bind(deliveryId).first();
  if (!current) return fail(404, 'delivery not found');

  let serviceType = current.service_type;
  if (input?.service_type !== undefined) {
    const service = requiredText(input.service_type, SERVICE_TYPE_MAX, 'the service');
    if (service.error) return fail(400, service.error);
    serviceType = service.value;
  }
  let occurredAt = current.occurred_at;
  if (input?.occurred_at !== undefined) {
    occurredAt = occurredAtOf(input.occurred_at);
    if (!occurredAt) return fail(400, 'Enter the date the support was received (YYYY-MM-DD).');
  }
  let needId = current.need_id;
  if (input && 'need_id' in input) {
    const need = await needFor(db, current.caregiver_id, input.need_id ?? null);
    if (need.error) return fail(400, 'That need does not belong to this caregiver.');
    needId = need.need_id;
  }
  if (serviceType === current.service_type && occurredAt === current.occurred_at && needId === current.need_id) {
    return fail(409, 'no_change', { revision: current.revision });
  }
  const digest = await textDigest(reason.value);
  const [update] = await db.batch([
    db.prepare(`UPDATE support_delivery SET service_type = ?, occurred_at = ?, need_id = ?,
        revision = revision + 1, updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND revision = ? AND ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}
        AND (? IS NULL OR EXISTS (SELECT 1 FROM caregiver_need WHERE id = ? AND caregiver_id = support_delivery.caregiver_id))`)
      .bind(serviceType, occurredAt, needId, actor, deliveryId, revision, actor, current.caregiver_id,
        needId, needId),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.delivery.correct', 'support_delivery', ?, ?, ? WHERE changes() = 1`)
      .bind(actor, String(deliveryId), JSON.stringify({ service_type: current.service_type,
        occurred_at: current.occurred_at, need_id: current.need_id, revision }),
        JSON.stringify({ service_type: serviceType, occurred_at: occurredAt, need_id: needId,
          revision: revision + 1, reason: digest })),
  ]);
  if (!update.meta.changes) {
    if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    return refusal(db, actor, 'support_delivery', deliveryId, current.caregiver_id);
  }
  return { ok: true, status: 200,
    delivery: await db.prepare(`SELECT ${DELIVERY_COLUMNS} FROM support_delivery WHERE id = ?`).bind(deliveryId).first() };
}
