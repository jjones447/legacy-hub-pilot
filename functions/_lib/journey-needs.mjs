// Caregiver support journey, increment 1 (legacy-caregiver-hub#158): confirmed needs with
// provenance, and next steps on the existing followup task (assignee, linked need, completion
// with a disposition reason). Storage is candidate schema 0024.
//
// Only used when CAREGIVER_JOURNEY is '1'; otherwise every journey route answers 404 and
// nothing changes. Each write is one D1 batch (one transaction): the row change, its history
// row and its audit row commit together or not at all. Each write rechecks, inside that
// statement, that the actor is a current active staff_member and that the caregiver is not
// archived, so a Staff member deactivated after sign-in cannot write. Changes are
// compare-and-swap on revision; a stale revision is refused, never merged. Free text goes to
// audit_log as length + SHA-256 only.

import { normalizeEmail } from './staff.js';

export const NEED_TYPES = ['respite', 'dementia_behaviors', 'stress_emotional', 'education_practical',
  'wellness', 'social_support_groups', 'other'];
export const NEED_STATES = ['open', 'in_progress', 'met', 'closed_by_choice'];
export const STAFF_NEED_SOURCES = ['staff_phone', 'staff_in_person', 'staff_other'];
export const OTHER_TEXT_MAX = 200;
export const REASON_MAX = 500;

const ACTIVE_STAFF = "EXISTS (SELECT 1 FROM staff_member WHERE email = ? AND status = 'active')";
const LIVE_CAREGIVER = "EXISTS (SELECT 1 FROM caregiver WHERE id = ? AND status IS NOT 'archived')";
const OWNER_TASK = 'portal_owner_support_request';
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function journeyEnabled(env) {
  return env?.CAREGIVER_JOURNEY === '1';
}

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

// Trimmed single-paragraph text within max characters; null when empty. Control characters
// other than newline and tab are refused rather than stored.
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

const NEED_COLUMNS = `id, caregiver_id, need_type, other_text, state, met_reason, source, confirmed, revision,
  created_at, created_by, updated_at, updated_by`;
const TASK_COLUMNS = `id, caregiver_id, kind, due, status, source, need_id, assignee, completed_at, completed_by,
  disposition_reason, revision, created_at`;

// GET /api/staff/caregiver/:id/journey. Followup detail text is not repeated here: the caregiver
// record already shows it, and the journey view needs only the task's planning fields.
// Every open that returns the section writes one content-free journey.view audit row (actor,
// caregiver, time; SEC2 c7642746247 Q4) after the reads and before the response: if that row
// cannot be written, nothing is shown, and a read that fails (no 0024) logs nothing.
// An archived caregiver's journey is hidden, not shown read-only: the records are kept, but no
// need, history or task planning field is returned.
export async function readJourney(db, actorEmail, caregiverId) {
  const caregiver = await db.prepare('SELECT id, status FROM caregiver WHERE id = ?').bind(caregiverId).first();
  if (!caregiver) return fail(404, 'caregiver not found');
  const viewed = () => db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
    VALUES (?, 'journey.view', 'caregiver', ?, NULL, NULL)`).bind(normalizeEmail(actorEmail), caregiverId).run();
  if (caregiver.status === 'archived') {
    await viewed();
    return { ok: true, status: 200, archived: true, needs: [], tasks: [], assignable_staff: [] };
  }
  const { results: needs } = await db.prepare(`SELECT ${NEED_COLUMNS} FROM caregiver_need
    WHERE caregiver_id = ? ORDER BY state IN ('met', 'closed_by_choice'), created_at, id`).bind(caregiverId).all();
  const { results: events } = await db.prepare(`SELECT e.need_id, e.revision, e.state, e.actor, e.reason, e.at
    FROM caregiver_need_event e JOIN caregiver_need n ON n.id = e.need_id
    WHERE n.caregiver_id = ? ORDER BY e.need_id, e.revision`).bind(caregiverId).all();
  const { results: tasks } = await db.prepare(`SELECT ${TASK_COLUMNS} FROM followup
    WHERE caregiver_id = ? ORDER BY status <> 'open', COALESCE(due, created_at), id`).bind(caregiverId).all();
  const { results: staff } = await db.prepare(`SELECT email, display_name FROM staff_member
    WHERE status = 'active' ORDER BY COALESCE(display_name, email) COLLATE NOCASE`).all();
  await viewed();
  const history = new Map();
  for (const event of events) {
    if (!history.has(event.need_id)) history.set(event.need_id, []);
    history.get(event.need_id).push(event);
  }
  return {
    ok: true,
    status: 200,
    archived: false,
    needs: needs.map((need) => ({ ...need, history: history.get(need.id) || [] })),
    tasks,
    assignable_staff: staff,
  };
}

// POST /api/staff/caregiver/:id/needs  { request_id, need_type, other_text?, source }
export async function createNeed(db, actorEmail, caregiverId, input) {
  const actor = normalizeEmail(actorEmail);
  const requestId = input?.request_id;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return fail(400, 'request_id is required');
  if (!NEED_TYPES.includes(input?.need_type)) return fail(400, 'Choose a need from the list.');
  if (!STAFF_NEED_SOURCES.includes(input?.source)) return fail(400, 'Say how this need was shared (phone, in person or other).');
  const other = boundedText(input.other_text, OTHER_TEXT_MAX);
  if (other.error) return fail(400, `Describe the need in ${OTHER_TEXT_MAX} characters or fewer.`);
  if ((input.need_type === 'other') !== (other.value !== null)) {
    return fail(400, input.need_type === 'other' ? 'Describe the other need.' : 'Only an "other" need takes a description.');
  }
  const key = `staff:${caregiverId}:${requestId}`;
  // A retry gets only a minimal acknowledgement, and only inside the same boundary as a new
  // create: current active Staff and a caregiver that is not archived (ct-3b r6310424222).
  const replay = async () => {
    const row = await db.prepare('SELECT id, caregiver_id, need_type, other_text, source FROM caregiver_need WHERE create_key = ?')
      .bind(key).first();
    if (!row) return null;
    if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
    const live = await db.prepare(`SELECT 1 AS ok WHERE ${LIVE_CAREGIVER}`).bind(caregiverId).first();
    if (!live) return fail(404, 'caregiver not found');
    const same = row.caregiver_id === caregiverId && row.need_type === input.need_type
      && row.other_text === other.value && row.source === input.source;
    return same ? { ok: true, status: 200, replayed: true, need: { id: row.id } } : fail(409, 'idempotency_conflict');
  };
  const earlier = await replay();
  if (earlier) return earlier;
  const digest = await textDigest(other.value);
  try {
    const [insert] = await db.batch([
      db.prepare(`INSERT INTO caregiver_need (caregiver_id, need_type, other_text, state, source, confirmed,
          revision, create_key, created_by, updated_by)
        SELECT ?, ?, ?, 'open', ?, 1, 1, ?, ?, ? WHERE ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`)
        .bind(caregiverId, input.need_type, other.value, input.source, key, actor, actor, actor, caregiverId),
      db.prepare(`INSERT INTO caregiver_need_event (need_id, revision, state, actor, reason)
        SELECT id, 1, 'open', ?, NULL FROM caregiver_need WHERE create_key = ? AND changes() = 1`).bind(actor, key),
      db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
        SELECT ?, 'journey.need.create', 'caregiver_need', CAST(id AS TEXT), NULL, ?
        FROM caregiver_need WHERE create_key = ? AND changes() = 1`)
        .bind(actor, JSON.stringify({ caregiver_id: caregiverId, need_type: input.need_type, source: input.source,
          state: 'open', other_text: digest }), key),
    ]);
    if (!insert.meta.changes) {
      if (!(await staffActive(db, actor))) return fail(403, 'staff_inactive');
      return fail(404, 'caregiver not found');
    }
  } catch (error) {
    // A concurrent retry with the same key, or a second open need of the same type.
    const winner = await replay();
    if (winner) return winner;
    if (/UNIQUE/i.test(String(error?.message))) return fail(409, 'need_already_open');
    throw error;
  }
  const need = await db.prepare(`SELECT ${NEED_COLUMNS} FROM caregiver_need WHERE create_key = ?`).bind(key).first();
  return { ok: true, status: 201, need };
}

// POST /api/staff/need/:id/state  { state, reason?, revision }
// 'met' and 'closed_by_choice' need a reason, and so does reopening a closed need.
export async function setNeedState(db, actorEmail, needId, input) {
  const actor = normalizeEmail(actorEmail);
  const target = input?.state;
  const revision = revisionOf(input?.revision);
  if (!NEED_STATES.includes(target)) return fail(400, 'Choose a need state from the list.');
  if (!revision) return fail(400, 'revision is required');
  const reason = boundedText(input.reason, REASON_MAX);
  if (reason.error) return fail(400, `Keep the reason to ${REASON_MAX} characters or fewer.`);
  const current = await db.prepare('SELECT caregiver_id, state, revision FROM caregiver_need WHERE id = ?').bind(needId).first();
  if (!current) return fail(404, 'need not found');
  if (current.state === target) return fail(409, 'no_change', { revision: current.revision });
  const closed = (state) => state === 'met' || state === 'closed_by_choice';
  if ((closed(target) || closed(current.state)) && reason.value === null) {
    return fail(400, target === 'met' ? 'Say how this need was met.' : 'Give a reason for this change.');
  }
  const digest = await textDigest(reason.value);
  const [update] = await db.batch([
    db.prepare(`UPDATE caregiver_need SET state = ?, met_reason = CASE WHEN ? = 'met' THEN ? ELSE NULL END,
        revision = revision + 1, updated_at = datetime('now'), updated_by = ?
      WHERE id = ? AND revision = ? AND state = ? AND ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`)
      .bind(target, target, reason.value, actor, needId, revision, current.state, actor, current.caregiver_id),
    db.prepare(`INSERT INTO caregiver_need_event (need_id, revision, state, actor, reason)
      SELECT id, revision, state, ?, ? FROM caregiver_need WHERE id = ? AND changes() = 1`)
      .bind(actor, reason.value, needId),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.need.state', 'caregiver_need', ?, ?, ? WHERE changes() = 1`)
      .bind(actor, String(needId), JSON.stringify({ state: current.state, revision }),
        JSON.stringify({ state: target, revision: revision + 1, reason: digest })),
  ]);
  if (!update.meta.changes) return refusal(db, actor, 'caregiver_need', needId, current.caregiver_id);
  const need = await db.prepare(`SELECT ${NEED_COLUMNS} FROM caregiver_need WHERE id = ?`).bind(needId).first();
  return { ok: true, status: 200, need };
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

// POST /api/staff/followup/:id/plan  { assignee: email|null, need_id: id|null, revision }
// Unassigned is explicit (null). The assignee must be active Staff, and a linked need must
// belong to the same caregiver; both are rechecked inside the update.
export async function planTask(db, actorEmail, taskId, input) {
  const actor = normalizeEmail(actorEmail);
  const revision = revisionOf(input?.revision);
  if (!revision) return fail(400, 'revision is required');
  if (!('assignee' in (input || {})) || !('need_id' in input)) return fail(400, 'assignee and need_id are required (null clears them)');
  const assignee = input.assignee === null ? null : (typeof input.assignee === 'string' ? normalizeEmail(input.assignee) : undefined);
  if (assignee === undefined || assignee === '') return fail(400, 'Choose a Staff member or Unassigned.');
  const needId = input.need_id === null ? null : (Number.isSafeInteger(input.need_id) && input.need_id >= 1 ? input.need_id : undefined);
  if (needId === undefined) return fail(400, 'Choose a need or none.');
  const task = await db.prepare('SELECT caregiver_id, status, assignee, need_id, revision FROM followup WHERE id = ?').bind(taskId).first();
  if (!task) return fail(404, 'followup not found');
  if (task.status !== 'open') return fail(409, `cannot plan a ${task.status} task`);
  if (task.assignee === assignee && task.need_id === needId) return fail(409, 'no_change', { revision: task.revision });
  if (assignee !== null && !(await staffActive(db, assignee))) return fail(400, 'assignee_not_active');
  if (needId !== null) {
    const need = await db.prepare('SELECT 1 AS ok FROM caregiver_need WHERE id = ? AND caregiver_id = ?').bind(needId, task.caregiver_id).first();
    if (!need) return fail(400, 'need_not_found');
  }
  const [update] = await db.batch([
    db.prepare(`UPDATE followup SET assignee = ?, need_id = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND status = 'open' AND ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}
        AND (? IS NULL OR ${ACTIVE_STAFF})
        AND (? IS NULL OR EXISTS (SELECT 1 FROM caregiver_need WHERE id = ? AND caregiver_id = followup.caregiver_id))`)
      .bind(assignee, needId, taskId, revision, actor, task.caregiver_id, assignee, assignee, needId, needId),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.task.plan', 'followup', ?, ?, ? WHERE changes() = 1`)
      .bind(actor, String(taskId), JSON.stringify({ assignee: task.assignee, need_id: task.need_id, revision }),
        JSON.stringify({ assignee, need_id: needId, revision: revision + 1 })),
  ]);
  if (!update.meta.changes) {
    const now = await db.prepare('SELECT status FROM followup WHERE id = ?').bind(taskId).first();
    if (now?.status !== 'open') return fail(409, `cannot plan a ${now?.status} task`);
    if (assignee !== null && !(await staffActive(db, assignee))) return fail(400, 'assignee_not_active');
    return refusal(db, actor, 'followup', taskId, task.caregiver_id);
  }
  return { ok: true, status: 200, task: await db.prepare(`SELECT ${TASK_COLUMNS} FROM followup WHERE id = ?`).bind(taskId).first() };
}

// POST /api/staff/followup/:id/close  { status: 'done'|'dismissed', reason?, revision }
// Records who completed it and when. Dismissing needs a reason: dismissed is not done.
// Portal support-request tasks keep their own status path (use_support_status).
export async function closeTask(db, actorEmail, taskId, input) {
  const actor = normalizeEmail(actorEmail);
  const target = input?.status;
  const revision = revisionOf(input?.revision);
  if (!['done', 'dismissed'].includes(target)) return fail(400, "status must be 'done' or 'dismissed'");
  if (!revision) return fail(400, 'revision is required');
  const reason = boundedText(input.reason, REASON_MAX);
  if (reason.error) return fail(400, `Keep the reason to ${REASON_MAX} characters or fewer.`);
  if (target === 'dismissed' && reason.value === null) return fail(400, 'Say why this task is being dismissed.');
  const task = await db.prepare('SELECT caregiver_id, status, source FROM followup WHERE id = ?').bind(taskId).first();
  if (!task) return fail(404, 'followup not found');
  if (task.source === OWNER_TASK) return fail(409, 'use_support_status');
  if (task.status !== 'open') return fail(409, `cannot resolve from status ${task.status}`);
  const digest = await textDigest(reason.value);
  const [update] = await db.batch([
    db.prepare(`UPDATE followup SET status = ?, completed_at = datetime('now'), completed_by = ?,
        disposition_reason = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND status = 'open' AND source IS NOT ? AND ${ACTIVE_STAFF} AND ${LIVE_CAREGIVER}`)
      .bind(target, actor, reason.value, taskId, revision, OWNER_TASK, actor, task.caregiver_id),
    db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
      SELECT ?, 'journey.task.close', 'followup', ?, ?, ? WHERE changes() = 1`)
      .bind(actor, String(taskId), JSON.stringify({ status: 'open', revision }),
        JSON.stringify({ status: target, revision: revision + 1, reason: digest })),
  ]);
  if (!update.meta.changes) {
    const now = await db.prepare('SELECT status FROM followup WHERE id = ?').bind(taskId).first();
    if (now?.status !== 'open') return fail(409, `cannot resolve from status ${now?.status}`);
    return refusal(db, actor, 'followup', taskId, task.caregiver_id);
  }
  return { ok: true, status: 200, task: await db.prepare(`SELECT ${TASK_COLUMNS} FROM followup WHERE id = ?`).bind(taskId).first() };
}

// The queue's Reviewed button with the journey on (0024 applied): the same transaction guards
// as closeTask (current active Staff, caregiver not archived), and it records completion.
export function queueResolveStatement(db, actorEmail, taskId, targetStatus) {
  const actor = normalizeEmail(actorEmail);
  return db.prepare(`UPDATE followup SET status = ?, completed_at = datetime('now'), completed_by = ?, revision = revision + 1
    WHERE id = ? AND status = 'open' AND source IS NOT ? AND ${ACTIVE_STAFF}
      AND EXISTS (SELECT 1 FROM caregiver WHERE id = followup.caregiver_id AND status IS NOT 'archived')`)
    .bind(targetStatus, actor, taskId, OWNER_TASK, actor);
}

// Why that guarded update changed nothing, for a task that is still open and not a portal task.
export async function queueResolveRefusal(db, actorEmail, taskId) {
  if (!(await staffActive(db, normalizeEmail(actorEmail)))) return fail(403, 'staff_inactive');
  const live = await db.prepare(`SELECT 1 AS ok FROM followup f JOIN caregiver c ON c.id = f.caregiver_id
    WHERE f.id = ? AND c.status IS NOT 'archived'`).bind(taskId).first();
  return live ? null : fail(409, 'caregiver_archived');
}

// Missing candidate tables or columns (0024 not applied) fail closed with one fixed code,
// never a fallback and never the database message, which can carry bound values.
export function isJourneySchemaMissing(error) {
  return /no such (table|column)/i.test(String(error?.message));
}
