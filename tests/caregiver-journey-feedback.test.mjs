// Caregiver journey increment 3 (legacy-caregiver-hub#158): the brief optional feedback
// question after received support — candidate schema 0026 support_feedback. Synthetic
// in-memory SQLite, NOT workerd/D1 acceptance.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as feedback from '../functions/_lib/journey-feedback.mjs';
import { onRequestGet as getStaff, onRequestPost as postStaff } from '../functions/api/staff/[[path]].js';
import { onRequestGet as getPortal, onRequestPost as postPortal } from '../functions/api/portal/[[path]].js';

const schema = (name) => readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');
const STAFF = 'staff.one@example.invalid';
const GONE_STAFF = 'staff.gone@example.invalid';
const SECRET = 'synthetic-portal-secret';
const ORIGIN = 'http://localhost';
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
  raw.exec(`INSERT INTO caregiver(id, first_name, status) VALUES ('cg1', 'Fictional', 'active'), ('cg2', 'Synthetic', 'active'),
    ('cg3', 'Archived', 'archived');
    INSERT INTO event(id, title, type, starts_at, ends_at) VALUES
      ('ev_gym', 'Gentle chair exercise', 'wellness', '2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z'),
      ('ev_chat', 'Caregiver coffee chat', 'support_group', '2026-12-12T14:00:00Z', NULL);
    INSERT INTO registration(id, caregiver_id, event_id, status, source) VALUES
      (101, 'cg1', 'ev_gym', 'attended', 'site_form'),
      (102, 'cg1', 'ev_chat', 'registered', 'site_form'),
      (104, 'cg2', 'ev_gym', 'attended', 'site_form');
    ${migrate ? `INSERT INTO support_delivery(id, caregiver_id, service_type, occurred_at, evidence_source, evidence_ref, recorded_by, create_key, updated_by)
      VALUES (201, 'cg1', 'In-home wellness visit', '2026-12-11', 'staff_in_person', 'visit-log-77', '${STAFF}', 'del_seed_201', '${STAFF}'),
             (202, 'cg2', 'Other caregiver visit', '2026-12-11', 'staff_in_person', 'visit-log-78', '${STAFF}', 'del_seed_202', '${STAFF}');` : ''}`);
  db = d1(raw);
}
beforeEach(() => setup());
afterEach(() => raw.close());

const count = (table) => Number(raw.prepare(`SELECT count(*) n FROM ${table}`).get().n);
const portal = (extra = {}) => ({ actor: 'cg1', caregiverId: 'cg1', respondent: 'caregiver_portal', ...extra });
const staff = (extra = {}) => ({ actor: STAFF, caregiverId: 'cg1', respondent: 'staff_recorded_verbatim', ...extra });
const answered = (extra = {}) => ({
  request_id: 'req_fb_0001', service_kind: 'delivery', service_id: 201, status: 'answered',
  helped: 'a_lot', equipped: 'somewhat', supported: 'a_little', comment: 'Synthetic note',
  next_need_type: 'respite', ...extra,
});

test('candidate 0026 applies on top of 0024+0025 and the table exists', () => {
  assert.equal(raw.prepare(`SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='support_feedback'`).get().n, 1);
  const cols = raw.prepare(`PRAGMA table_info(support_feedback)`).all().map((c) => c.name);
  for (const col of ['service_kind', 'service_id', 'instrument_version', 'status', 'respondent',
    'revision', 'create_key', 'helped', 'equipped', 'supported', 'comment', 'next_need_type']) {
    assert.ok(cols.includes(col), col);
  }
});

test('a caregiver answers for a received delivery; the row records portal respondent', async () => {
  const created = await feedback.createFeedback(db, portal({ input: answered() }));
  assert.equal(created.status, 201);
  assert.equal(created.feedback.respondent, 'caregiver_portal');
  assert.equal(created.feedback.instrument_version, 'journey-feedback-v1');
  assert.equal(created.feedback.revision, 1);
  const audit = raw.prepare(`SELECT after_json FROM audit_log WHERE action='journey.feedback.record'`).get();
  assert.doesNotMatch(audit.after_json, /Synthetic note/, 'the comment is digested, never clear text');
  assert.match(JSON.parse(audit.after_json).comment.sha256, /^[0-9a-f]{64}$/);
});

test('only received evidence is askable: attended registration yes, scheduled/cancelled/recommendation no', async () => {
  const reg = await feedback.createFeedback(db, portal({ input: answered({
    request_id: 'req_fb_reg1', service_kind: 'registration', service_id: 101 }) }));
  assert.equal(reg.status, 201);
  for (const [kind, id] of [['registration', 102], ['registration', 999], ['delivery', 999], ['delivery', 202]]) {
    const bad = await feedback.createFeedback(db, portal({ caregiverId: 'cg1', input: answered({
      request_id: `req_fb_bad_${kind}_${id}`, service_kind: kind, service_id: id }) }));
    assert.equal(bad.status, 400, `${kind}:${id}`);
  }
  assert.equal(count('support_feedback'), 1);
});

test('answered needs at least one asked question; skipped stays null, distinct from not_at_all', async () => {
  assert.equal((await feedback.createFeedback(db, portal({ input: answered({ helped: null, equipped: null }) }))).error,
    'Answer at least one question, or choose declined.');
  const partial = await feedback.createFeedback(db, portal({ input: answered({ equipped: null }) }));
  assert.equal(partial.status, 201, 'one answered question is enough');
  assert.equal(partial.feedback.helped, 'a_lot');
  assert.equal(partial.feedback.equipped, null, 'skipped stays null');
  assert.equal((await feedback.createFeedback(db, portal({ input: answered({
    request_id: 'req_fb_sup1', service_kind: 'registration', service_id: 101,
    helped: null, equipped: null, supported: 'a_lot' }) }))).error,
    'Answer at least one question, or choose declined.', 'the unasked third question cannot satisfy answered');
  assert.equal((await feedback.createFeedback(db, portal({ input: answered({ status: 'declined' }) }))).error,
    'Declined and not-asked records carry no answers.');
  const declined = await feedback.createFeedback(db, portal({ input: {
    request_id: 'req_fb_dec1', service_kind: 'registration', service_id: 101, status: 'declined' } }));
  assert.equal(declined.status, 201);
  assert.equal(declined.feedback.helped, null);
  assert.equal((await feedback.createFeedback(db, portal({ input: answered({
    request_id: 'req_fb_na1', service_kind: 'registration', service_id: 101, status: 'not_asked' }) }))).error,
    'Choose answered or declined.', 'portal caregivers cannot mark not_asked');
  assert.equal((await feedback.createFeedback(db, staff({ caregiverId: 'cg2', input: {
    request_id: 'req_fb_na2', service_kind: 'registration', service_id: 104, status: 'not_asked' } }))).status, 201,
    'staff may mark a service not asked');
});

test('one row per caregiver+service+instrument: a second request id conflicts, a retry replays', async () => {
  const first = await feedback.createFeedback(db, portal({ input: answered() }));
  assert.equal(first.status, 201);
  const retry = await feedback.createFeedback(db, portal({ input: answered() }));
  assert.equal(retry.replayed, true);
  assert.equal(retry.feedback.id, first.feedback.id);
  const dup = await feedback.createFeedback(db, portal({ input: answered({ request_id: 'req_fb_0002' }) }));
  assert.equal(dup.error, 'feedback_already_recorded');
  const conflict = await feedback.createFeedback(db, portal({ input: answered({ helped: 'a_little' }) }));
  assert.equal(conflict.error, 'idempotency_conflict');
  assert.equal(count('support_feedback'), 1);
});

test('portal revise is compare-and-swap and owner-only; staff rows are never portal-revisable', async () => {
  const created = await feedback.createFeedback(db, portal({ input: answered() }));
  const id = created.feedback.id;
  assert.equal((await feedback.reviseFeedback(db, portal({ input: {
    feedback_id: id, revision: 9, status: 'answered', helped: 'a_lot', equipped: 'a_lot', supported: 'a_lot' } }))).error,
    'stale_revision');
  const fixed = await feedback.reviseFeedback(db, portal({ input: {
    feedback_id: id, revision: 1, status: 'answered', helped: 'a_lot', equipped: 'a_lot', supported: 'a_lot',
    comment: 'Updated note' } }));
  assert.equal(fixed.status, 200);
  assert.equal(fixed.feedback.revision, 2);
  assert.equal((await feedback.reviseFeedback(db, portal({ caregiverId: 'cg2', input: {
    feedback_id: id, revision: 2, status: 'declined' } }))).status, 404,
    'another caregiver cannot revise this answer');
  assert.equal((await feedback.reviseFeedback(db, staff({ input: {
    feedback_id: id, revision: 2, status: 'declined' } }))).status, 404,
    'staff cannot overwrite a caregiver portal answer');
});

test('staff record a verbatim answer and revise only staff-recorded rows', async () => {
  const created = await feedback.createFeedback(db, staff({ input: answered({
    request_id: 'req_fb_staff1', comment: 'Caregiver said on the phone: it helped a lot.' }) }));
  assert.equal(created.status, 201);
  assert.equal(created.feedback.respondent, 'staff_recorded_verbatim');
  const fixed = await feedback.reviseFeedback(db, staff({ input: {
    feedback_id: created.feedback.id, revision: 1, status: 'answered',
    helped: 'somewhat', equipped: 'somewhat', supported: 'somewhat' } }));
  assert.equal(fixed.status, 200);
  assert.equal((await feedback.reviseFeedback(db, portal({ input: {
    feedback_id: created.feedback.id, revision: 2, status: 'declined' } }))).status, 404,
    'a caregiver cannot revise a staff-recorded row');
  assert.equal((await feedback.createFeedback(db, { ...staff(), actor: GONE_STAFF,
    input: answered({ request_id: 'req_fb_staff2' }) })).error, 'staff_inactive');
});

test('archived caregivers cannot be asked or answered; reads stay honest', async () => {
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  assert.equal((await feedback.createFeedback(db, portal({ input: answered() }))).status, 409);
  assert.equal((await feedback.createFeedback(db, staff({ input: answered() }))).status, 409);
  const read = await feedback.readFeedback(db, STAFF, 'cg1');
  assert.equal(read.archived, true);
  assert.deepEqual(read.feedback, []);
  const portalRead = await feedback.readPortalFeedback(db, 'cg1');
  assert.equal(portalRead.archived, true);
  assert.deepEqual(portalRead.services, []);
  assert.equal(count("audit_log WHERE action = 'journey.view'"), 1);
});

test('portal read lists only received services, each with its feedback or null', async () => {
  await feedback.createFeedback(db, portal({ input: answered() }));
  const read = await feedback.readPortalFeedback(db, 'cg1');
  assert.equal(read.ok, true);
  const kinds = read.services.map((s) => `${s.kind}:${s.id}`);
  assert.deepEqual(kinds.sort(), ['delivery:201', 'registration:101'].sort(),
    'received delivery + attended registration only; scheduled 102 and cg2 rows excluded');
  const del = read.services.find((s) => s.kind === 'delivery');
  assert.equal(del.feedback.status, 'answered');
  const reg = read.services.find((s) => s.kind === 'registration');
  assert.equal(reg.feedback, null, 'an unanswered service is askable, not negative');
  assert.equal(read.services.length, 2);
  assert.equal(read.questions.length, 2, 'only the two approved questions are asked in v1');
  assert.deepEqual(read.questions.map((q) => q.prompt),
    ['Did this help with what you came to Legacy for?', 'Do you feel better equipped?']);
});

test('staff read audits journey.view and returns every row for the caregiver', async () => {
  await feedback.createFeedback(db, portal({ input: answered() }));
  await feedback.createFeedback(db, staff({ input: answered({
    request_id: 'req_fb_staff9', service_kind: 'registration', service_id: 101 }) }));
  const read = await feedback.readFeedback(db, STAFF, 'cg1');
  assert.equal(read.status, 200);
  assert.equal(read.feedback.length, 2);
  assert.equal(count("audit_log WHERE action = 'journey.view' AND entity_id = 'cg1'"), 1);
  assert.equal((await feedback.readFeedback(db, STAFF, 'cg404')).status, 404);
});

// Routes: flag gate, session ownership, same-origin JSON, and both surfaces end to end.
const staffPost = (path, body, headers = {}) => new Request(`${ORIGIN}${path}`, {
  method: 'POST', body: JSON.stringify(body),
  headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'x-dev-actor': STAFF, ...headers },
});
const staffEnv = (extra = {}) => ({ LEGACY_DB: db, ALLOW_DEV_CONSOLE: '1', CAREGIVER_JOURNEY: '1', ...extra });

async function portalCookie(id = 'cg1') {
  const exp = Date.now() + 60_000;
  const message = `${id}:${exp}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`session:${message}`));
  const hex = Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, '0')).join('');
  return `portal_session=${encodeURIComponent(`${message}:${hex}`)}`;
}

const portalReq = (path, { method = 'GET', cookie = null, body, origin = ORIGIN } = {}) => ({
  url: `${ORIGIN}${path}`,
  method,
  headers: {
    get: (name) => {
      const n = name.toLowerCase();
      if (n === 'cookie') return cookie;
      if (n === 'origin') return origin;
      if (n === 'content-type') return body !== undefined ? 'application/json' : null;
      return null;
    },
  },
  async json() { if (body === undefined) throw new Error('no body'); return body; },
});
const portalEnv = (extra = {}) => ({ LEGACY_DB: db, PORTAL_TOKEN_SECRET: SECRET, CAREGIVER_JOURNEY: '1', ...extra });

test('with CAREGIVER_JOURNEY off every feedback route is 404', async () => {
  const off = staffEnv({ CAREGIVER_JOURNEY: undefined });
  assert.equal((await getStaff({ request: new Request(`${ORIGIN}/api/staff/caregiver/cg1/feedback`,
    { headers: { 'x-dev-actor': STAFF } }), env: off })).status, 404);
  assert.equal((await postStaff({ request: staffPost('/api/staff/caregiver/cg1/feedback', answered()), env: off })).status, 404);
  assert.equal((await postStaff({ request: staffPost('/api/staff/feedback/1/revise',
    { feedback_id: 1, revision: 1, status: 'declined' }), env: off })).status, 404);
  const portalOff = portalEnv({ CAREGIVER_JOURNEY: undefined });
  assert.equal((await getPortal({ request: portalReq('/api/portal/journey-feedback',
    { cookie: await portalCookie() }), env: portalOff })).status, 404);
  assert.equal(count('support_feedback'), 0);
});

test('staff feedback routes enforce same-origin JSON and serve create/revise', async () => {
  const cross = await postStaff({ request: staffPost('/api/staff/caregiver/cg1/feedback', answered(),
    { Origin: 'https://other.invalid' }), env: staffEnv() });
  assert.equal(cross.status, 403);
  const created = await postStaff({ request: staffPost('/api/staff/caregiver/cg1/feedback',
    answered({ request_id: 'req_fb_route1' })), env: staffEnv() });
  assert.equal(created.status, 201);
  const { feedback: row } = await created.json();
  const revised = await postStaff({ request: staffPost(`/api/staff/feedback/${row.id}/revise`,
    { feedback_id: row.id, revision: 1, status: 'answered', helped: 'a_lot', equipped: 'a_lot',
      supported: 'a_lot' }), env: staffEnv() });
  assert.equal(revised.status, 200);
  const read = await getStaff({ request: new Request(`${ORIGIN}/api/staff/caregiver/cg1/feedback`,
    { headers: { 'x-dev-actor': STAFF } }), env: staffEnv() });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).feedback.length, 1);
});

test('portal routes require a session, enforce origin, and bind answers to the owner', async () => {
  assert.equal((await getPortal({ request: portalReq('/api/portal/journey-feedback'), env: portalEnv() })).status, 401);
  const cookie = await portalCookie('cg1');
  const cross = await postPortal({ request: portalReq('/api/portal/journey-feedback',
    { method: 'POST', cookie, body: answered(), origin: 'https://other.invalid' }), env: portalEnv() });
  assert.equal(cross.status, 403);
  const created = await postPortal({ request: portalReq('/api/portal/journey-feedback',
    { method: 'POST', cookie, body: answered() }), env: portalEnv() });
  assert.equal(created.status, 201);
  const { feedback: row } = await created.json();
  const other = await portalCookie('cg2');
  const stolen = await postPortal({ request: portalReq('/api/portal/journey-feedback-revise',
    { method: 'POST', cookie: other, body: { feedback_id: row.id, revision: 1, status: 'declined' } }),
    env: portalEnv() });
  assert.equal(stolen.status, 404, 'cg2 cannot revise cg1\'s answer');
  const revised = await postPortal({ request: portalReq('/api/portal/journey-feedback-revise',
    { method: 'POST', cookie, body: { feedback_id: row.id, revision: 1, status: 'answered',
      helped: 'a_lot', equipped: 'a_lot', supported: 'a_lot' } }), env: portalEnv() });
  assert.equal(revised.status, 200);
  const read = await getPortal({ request: portalReq('/api/portal/journey-feedback', { cookie }), env: portalEnv() });
  const data = await read.json();
  assert.equal(data.services.find((s) => s.kind === 'delivery').feedback.revision, 2);
});

test('a database without 0026 answers 503 journey_unavailable, never a fallback', async () => {
  setup({ migrate: false });
  await assert.rejects(feedback.readPortalFeedback(db, 'cg1'), /no such table/i);
  const response = await getStaff({ request: new Request(`${ORIGIN}/api/staff/caregiver/cg1/feedback`,
    { headers: { 'x-dev-actor': STAFF } }), env: staffEnv() });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'journey_unavailable' });
});
