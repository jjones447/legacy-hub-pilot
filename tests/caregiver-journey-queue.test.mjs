// Caregiver journey increment 4 (legacy-caregiver-hub#158): the staff follow-up list and
// basic counts — a read-only projection with no new storage. Synthetic in-memory SQLite,
// NOT workerd/D1 acceptance.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as queue from '../functions/_lib/journey-queue.mjs';
import { onRequestGet as getStaff } from '../functions/api/staff/[[path]].js';

const schema = (name) => readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');
const STAFF = 'staff.one@example.invalid';
const GONE_STAFF = 'staff.gone@example.invalid';
const ORIGIN = 'http://localhost';
const SECRET_COMMENT = 'synthetic-secret-comment-do-not-leak';
let raw;
let db;

function d1(handle) {
  const statement = (sql, params = []) => ({
    sql, params,
    async first() { return handle.prepare(sql).get(...params) ?? null; },
    async all() { return { results: handle.prepare(sql).all(...params) }; },
    async run() { return handle.prepare(sql).run(...params); },
  });
  return {
    prepare(sql) { return { ...statement(sql), bind: (...params) => statement(sql, params) }; },
    async batch(statements) {
      handle.exec('BEGIN');
      try {
        const results = [];
        for (const s of statements) results.push({ meta: s.run ? await s.run() : null });
        handle.exec('COMMIT');
        return results;
      } catch (error) {
        handle.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function setup({ migrate = true } = {}) {
  raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  for (const name of ['0001_init.sql', '0011_staff_member.sql']) raw.exec(schema(name));
  if (migrate) {
    raw.exec(schema('candidates/0024_caregiver_journey.sql'));
    raw.exec(schema('candidates/0025_caregiver_journey_timeline.sql'));
    raw.exec(schema('candidates/0026_caregiver_journey_feedback.sql'));
  }
  raw.exec("DELETE FROM staff_member WHERE email NOT LIKE '%@example.invalid'");
  raw.prepare('INSERT INTO staff_member(email, display_name) VALUES (?, ?)').run(STAFF, 'Staff One');
  raw.prepare("INSERT INTO staff_member(email, status) VALUES (?, 'deactivated')").run(GONE_STAFF);
  raw.exec(`INSERT INTO caregiver(id, first_name, status) VALUES
    ('cg1', 'Fictional', 'active'), ('cg2', 'Synthetic', 'active'), ('cg3', 'Archived', 'archived');
    INSERT INTO event(id, title, type, starts_at, ends_at) VALUES
      ('ev_gym', 'Gentle chair exercise', 'wellness', '2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z');
    INSERT INTO registration(id, caregiver_id, event_id, status, source) VALUES
      (101, 'cg1', 'ev_gym', 'attended', 'site_form'),
      (103, 'cg3', 'ev_gym', 'attended', 'site_form');`);
  if (migrate) {
    raw.exec(`INSERT INTO caregiver_need(id, caregiver_id, need_type, state, source, confirmed, create_key, created_by, updated_by, created_at, met_reason) VALUES
      (501, 'cg1', 'respite', 'open', 'staff_phone', 1, 'need_seed_501', '${STAFF}', '${STAFF}', '2026-12-01 09:00:00', NULL),
      (502, 'cg1', 'wellness', 'met', 'staff_phone', 1, 'need_seed_502', '${STAFF}', '${STAFF}', '2026-11-20 09:00:00', 'Synthetic met'),
      (503, 'cg3', 'respite', 'open', 'staff_phone', 1, 'need_seed_503', '${STAFF}', '${STAFF}', '2026-12-02 09:00:00', NULL),
      (504, 'cg2', 'education_practical', 'open', 'staff_phone', 1, 'need_seed_504', '${STAFF}', '${STAFF}', '2026-12-15 09:00:00', NULL);
    INSERT INTO followup(id, caregiver_id, kind, detail, due, status, source, need_id, assignee, created_at) VALUES
      (601, 'cg1', 'support_request', NULL, '2020-01-01', 'open', 'site_form', 501, NULL, '2026-12-03 09:00:00'),
      (602, 'cg2', 'call_back', NULL, '2999-01-01', 'open', 'site_form', NULL, '${STAFF}', '2026-12-04 09:00:00'),
      (603, 'cg1', 'membership_welcome', NULL, NULL, 'done', 'site_form', NULL, NULL, '2026-12-05 09:00:00'),
      (604, 'cg3', 'support_request', NULL, '2020-01-01', 'open', 'site_form', NULL, NULL, '2026-12-06 09:00:00');`);
  }
  if (migrate) {
    raw.exec(`INSERT INTO support_delivery(id, caregiver_id, service_type, occurred_at, evidence_source,
        evidence_ref, recorded_by, create_key, updated_by) VALUES
      (201, 'cg1', 'In-home wellness visit', '2026-12-11', 'staff_in_person', 'visit-log-77', '${STAFF}', 'del_seed_201', '${STAFF}'),
      (202, 'cg2', 'Other caregiver visit', '2026-12-11', 'staff_in_person', 'visit-log-78', '${STAFF}', 'del_seed_202', '${STAFF}');
    INSERT INTO support_feedback(id, caregiver_id, service_kind, service_id, instrument_version, status,
        helped, equipped, comment, next_need_type, respondent, create_key, updated_by) VALUES
      (701, 'cg1', 'delivery', 201, 'journey-feedback-v1', 'answered', 'a_little', 'somewhat',
        '${SECRET_COMMENT}', 'respite', 'caregiver_portal', 'fb_seed_701', '${STAFF}'),
      (702, 'cg1', 'registration', 101, 'journey-feedback-v1', 'answered', 'a_lot', NULL, NULL,
        NULL, 'staff_recorded_verbatim', 'fb_seed_702', '${STAFF}'),
      (703, 'cg2', 'delivery', 202, 'journey-feedback-v1', 'declined', NULL, NULL, NULL,
        NULL, 'caregiver_portal', 'fb_seed_703', '${STAFF}');`);
  }
  db = d1(raw);
}
beforeEach(() => setup());
afterEach(() => raw.close());

const staffEnv = (extra = {}) => ({ LEGACY_DB: db, ALLOW_DEV_CONSOLE: '1', CAREGIVER_JOURNEY: '1', ...extra });
const getQueue = (env = staffEnv(), actor = STAFF) => getStaff({
  request: new Request(`${ORIGIN}/api/staff/journey-queue`, { headers: { 'x-dev-actor': actor } }),
  env,
});

test('with CAREGIVER_JOURNEY off the queue route is 404', async () => {
  const response = await getQueue(staffEnv({ CAREGIVER_JOURNEY: undefined }));
  assert.equal(response.status, 404);
});

test('the queue surfaces overdue/unassigned tasks and feedback follow-up signals, archived excluded', async () => {
  const response = await getQueue();
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  const tasks = data.queue.filter((r) => r.kind === 'task');
  const feedbackRows = data.queue.filter((r) => r.kind === 'feedback');
  assert.deepEqual(tasks.map((t) => t.id).sort(), [601, 602], 'done task and archived caregiver task excluded');
  const overdue = tasks.find((t) => t.id === 601);
  assert.equal(overdue.overdue, true);
  assert.equal(overdue.unassigned, true);
  assert.equal(overdue.caregiver_first_name, 'Fictional');
  assert.equal(tasks.find((t) => t.id === 602).unassigned, false);
  // cg1 delivery feedback: low helped + a next-need pick -> follow-up signal.
  const fb = feedbackRows.find((r) => r.id === 701);
  assert.ok(fb, 'low-helped feedback with a next-need pick is queued');
  assert.equal(fb.low_helped, true);
  assert.equal(fb.next_need_type, 'respite');
  assert.equal(fb.respondent, 'caregiver_portal');
  // cg1 registration feedback helped a_lot with no next need -> not a follow-up signal.
  assert.equal(feedbackRows.some((r) => r.id === 702), false);
  // cg2 declined -> not a follow-up signal; archived cg3 has none.
  assert.equal(feedbackRows.some((r) => r.caregiver_id === 'cg3'), false);
});

test('no free text, contact details or sensitive detail codes leak into the payload', async () => {
  const data = await (await getQueue()).json();
  const body = JSON.stringify(data);
  assert.ok(!body.includes(SECRET_COMMENT), 'feedback comment never appears');
  assert.ok(!body.includes('@example.invalid'), 'no staff emails');
  assert.ok(!body.includes('visit-log-77'), 'no evidence refs');
  const feedbackRow = data.queue.find((r) => r.kind === 'feedback');
  for (const key of Object.keys(feedbackRow)) {
    assert.ok(!/comment|other_text|reason|email|phone|detail/.test(key), `unexpected key ${key}`);
  }
});

test('counts carry coverage labels and withhold small numbers', async () => {
  const data = await (await getQueue()).json();
  const c = data.counts;
  assert.equal(c.needs.open, 2, 'archived caregiver need excluded');
  assert.equal(c.needs.total, 3);
  assert.equal(c.needs.caregivers, 2);
  assert.equal(c.services_received, 3, '2 deliveries + 1 attended registration; archived caregiver excluded');
  assert.equal(c.followups.open, 2);
  assert.equal(c.followups.overdue, 1);
  assert.equal(c.followups.unassigned, 1);
  assert.equal(c.feedback.answered, 2);
  assert.equal(c.feedback.declined, 1);
  assert.equal(c.feedback.services_eligible, 3);
  assert.equal(c.feedback.unanswered, 0, 'every received service has a feedback row in this seed');
  // Only 2 answered -> every derived count is withheld.
  assert.equal(c.feedback.helped_somewhat_or_lot.suppressed, true);
  assert.equal(c.feedback.helped_somewhat_or_lot.value, null);
  assert.equal(c.feedback.requested_next_need.suppressed, true);
  assert.equal(c.days_to_first_support.suppressed, true);
  // cg2's need (2026-12-15) postdates its first support (2026-12-11): excluded, not clamped.
  assert.equal(c.days_to_first_support.excluded, 1);
  assert.match(data.coverage.note, /fewer than 5/);
  assert.match(data.coverage.note, /predated the need/);
});

test('with five or more answered rows the derived counts are shown', async () => {
  // Distinct service_ids keep the (caregiver, service, instrument) uniqueness intact.
  for (let i = 0; i < 3; i++) {
    raw.prepare(`INSERT INTO support_feedback(caregiver_id, service_kind, service_id, instrument_version,
        status, helped, next_need_type, respondent, create_key, updated_by) VALUES
      ('cg2', 'delivery', ?, 'journey-feedback-v1', 'answered', 'somewhat', 'wellness', 'caregiver_portal', ?, '${STAFF}')`)
      .run(203 + i, `fb_extra_${i}`);
  }
  // A partial answer (helped skipped) counts in `answered` but not in the helped base.
  raw.prepare(`INSERT INTO support_feedback(caregiver_id, service_kind, service_id, instrument_version,
      status, helped, equipped, respondent, create_key, updated_by) VALUES
    ('cg2', 'delivery', 206, 'journey-feedback-v1', 'answered', NULL, 'a_lot', 'caregiver_portal', 'fb_partial_1', '${STAFF}')`)
    .run();
  const data = await (await getQueue()).json();
  assert.equal(data.counts.feedback.answered, 6);
  assert.equal(data.counts.feedback.helped_somewhat_or_lot.suppressed, false);
  assert.equal(data.counts.feedback.helped_somewhat_or_lot.value, 4, 'a_lot + somewhat x3');
  assert.equal(data.counts.feedback.helped_somewhat_or_lot.of, 5,
    'the partial answer is excluded from "who answered that question"');
  assert.equal(data.counts.feedback.requested_next_need.value, 4, 'respite + wellness x3');
});

test('a database without the journey candidates answers 503 journey_unavailable', async () => {
  setup({ migrate: false });
  await assert.rejects(queue.readJourneyQueue(db, STAFF), /no such (table|column)/i);
  const response = await getQueue();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'journey_unavailable' });
});

test('deactivated staff cannot read the queue; the view is audited content-free', async () => {
  const denied = await getQueue(staffEnv(), GONE_STAFF);
  assert.equal(denied.status, 403);
  const response = await getQueue();
  assert.equal(response.status, 200);
  const audit = raw.prepare(`SELECT actor, action, entity, entity_id, before_json, after_json
    FROM audit_log WHERE action = 'journey.queue.view'`).all();
  assert.equal(audit.length, 1, 'only the successful read audits');
  const last = audit[audit.length - 1];
  assert.equal(last.actor, STAFF);
  assert.equal(last.before_json, null);
  assert.equal(last.after_json, null);
});
