// Caregiver journey increment 2 (legacy-caregiver-hub#158): staff-only support timeline —
// recommended, scheduled and received — over candidate schema 0025 plus existing
// registration/event rows. Synthetic in-memory SQLite, NOT workerd/D1 acceptance.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as timeline from '../functions/_lib/journey-timeline.mjs';
import { onRequestGet as getStaff, onRequestPost as postStaff } from '../functions/api/staff/[[path]].js';

const schema = (name) => readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');
const STAFF = 'staff.one@example.invalid';
const OTHER_STAFF = 'staff.two@example.invalid';
const GONE_STAFF = 'staff.gone@example.invalid';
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
  }
  raw.exec("DELETE FROM staff_member WHERE email NOT LIKE '%@example.invalid'"); // synthetic Staff only
  raw.prepare('INSERT INTO staff_member(email, display_name) VALUES (?, ?), (?, ?)').run(STAFF, 'Staff One', OTHER_STAFF, 'Staff Two');
  raw.prepare("INSERT INTO staff_member(email, status) VALUES (?, 'deactivated')").run(GONE_STAFF);
  raw.exec(`INSERT INTO caregiver(id, first_name, status) VALUES ('cg1', 'Fictional', 'active'), ('cg2', 'Synthetic', 'active'),
    ('cg3', 'Archived', 'archived');
    INSERT INTO event(id, title, type, starts_at, ends_at) VALUES
      ('ev_gym', 'Gentle chair exercise', 'wellness', '2026-12-10T10:00:00Z', '2026-12-10T11:00:00Z'),
      ('ev_chat', 'Caregiver coffee chat', 'support_group', '2026-12-12T14:00:00Z', NULL),
      ('ev_off', 'Off-site workshop', 'caregiver_event', '2026-12-15T09:00:00Z', NULL);
    INSERT INTO registration(id, caregiver_id, event_id, status, source) VALUES
      (101, 'cg1', 'ev_gym', 'attended', 'site_form'),
      (102, 'cg1', 'ev_chat', 'registered', 'site_form'),
      (103, 'cg1', 'ev_off', 'cancelled', 'site_form'),
      (104, 'cg2', 'ev_gym', 'attended', 'site_form');
    ${migrate ? `INSERT INTO caregiver_need(id, caregiver_id, need_type, state, source, confirmed, create_key, created_by, updated_by)
      VALUES (501, 'cg1', 'respite', 'open', 'staff_phone', 1, 'need_seed_001', 'staff.one@example.invalid', 'staff.one@example.invalid');` : ''}`);
  db = d1(raw);
}
beforeEach(() => setup());
afterEach(() => raw.close());

const count = (table) => Number(raw.prepare(`SELECT count(*) n FROM ${table}`).get().n);
const rec = (extra = {}) => ({ request_id: 'req_rec_0001', service_type: 'Gentle chair exercise class',
  source: 'staff_phone', ...extra });
const delivery = (extra = {}) => ({ request_id: 'req_del_0001', service_type: 'In-home wellness visit',
  occurred_at: '2026-12-11', evidence_source: 'staff_in_person', evidence_ref: 'visit-log-77', ...extra });

test('candidate 0025 applies cleanly on top of 0024 and the tables exist', () => {
  for (const table of ['support_recommendation', 'support_delivery']) {
    assert.equal(raw.prepare(`SELECT count(*) n FROM sqlite_master WHERE type='table' AND name=?`).get(table).n, 1);
  }
});

test('the timeline projects recommendations, registrations and deliveries without double counting', async () => {
  const created = await timeline.createRecommendation(db, STAFF, 'cg1',
    rec({ need_id: 501 }));
  assert.equal(created.status, 201);
  await timeline.setRecommendationState(db, STAFF, created.recommendation.id,
    { state: 'scheduled', registration_id: 102, revision: 1 });
  await timeline.recordDelivery(db, STAFF, 'cg1', delivery({ need_id: 501 }));

  const read = await timeline.readTimeline(db, STAFF, 'cg1');
  assert.equal(read.status, 200);
  assert.equal(read.archived, false);
  const kinds = read.entries.map((e) => `${e.kind}:${e.state}`);
  // rec-1 folds registration 102 (scheduled); 101 attended -> received; 103 cancelled -> absent;
  // delivery -> received; cg2's registration never appears.
  assert.deepEqual(kinds.sort(), ['delivery:received', 'event:received', 'recommendation:scheduled'].sort());
  const folded = read.entries.find((e) => e.kind === 'recommendation');
  assert.equal(folded.registration.id, 102);
  assert.equal(folded.need_label, 'respite');
  assert.equal(read.entries.filter((e) => e.registration?.id === 102).length, 1, 'linked registration is not duplicated');
  assert.equal(count("audit_log WHERE action = 'journey.view'"), 1);
});

test('attended is received, registered is scheduled, no_show and cancelled are honest states', async () => {
  raw.exec(`INSERT INTO registration(id, caregiver_id, event_id, status, source) VALUES
    (105, 'cg1', 'ev_gym', 'no_show', 'site_form'),
    (106, 'cg1', 'ev_chat', 'attended', 'site_form')`);
  const read = await timeline.readTimeline(db, STAFF, 'cg1');
  const byReg = new Map(read.entries.filter((e) => e.kind === 'event').map((e) => [e.registration.id, e.state]));
  assert.equal(byReg.get(101), 'received');
  assert.equal(byReg.get(102), 'scheduled');
  assert.equal(byReg.get(105), 'no_show');
  assert.equal(byReg.get(106), 'received');
  assert.equal(byReg.has(103), false, 'cancelled registrations are not support received');
});

test('an archived caregiver timeline is hidden and still logged; unknown caregiver 404s', async () => {
  await timeline.createRecommendation(db, STAFF, 'cg1', rec());
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  const read = await timeline.readTimeline(db, STAFF, 'cg1');
  assert.deepEqual({ ...read }, { ok: true, status: 200, archived: true, needs: [], entries: [] });
  assert.equal(count('support_recommendation'), 1, 'the records are kept');
  assert.equal(count("audit_log WHERE action = 'journey.view'"), 1);
  assert.equal((await timeline.readTimeline(db, STAFF, 'cg404')).status, 404);
});

test('a retried recommendation is one row; the same key with different content conflicts', async () => {
  const first = await timeline.createRecommendation(db, STAFF, 'cg1', rec());
  assert.equal(first.status, 201);
  const again = await timeline.createRecommendation(db, OTHER_STAFF, 'cg1', rec());
  assert.equal(again.replayed, true);
  assert.equal(again.recommendation.id, first.recommendation.id);
  assert.equal((await timeline.createRecommendation(db, STAFF, 'cg1',
    rec({ service_type: 'Different service' }))).error, 'idempotency_conflict');
  assert.equal(count('support_recommendation'), 1);
  assert.equal(count("audit_log WHERE action = 'journey.recommendation.create'"), 1);
});

test('recommendation input is bounded: staff source only, need must belong to the caregiver', async () => {
  for (const [input, error] of [
    [rec({ request_id: 'x' }), /request_id/],
    [rec({ source: 'caregiver_portal' }), /how this recommendation was made/],
    [rec({ service_type: '' }), /the service/],
    [rec({ service_type: 'x'.repeat(121) }), /120 characters/],
    [rec({ need_id: 999 }), /need does not belong/],
    [rec({ need_id: 'abc' }), /need does not belong/],
  ]) assert.match((await timeline.createRecommendation(db, STAFF, 'cg1', input)).error, error);
  assert.equal(count('support_recommendation'), 0);
  raw.exec("INSERT INTO caregiver_need(id, caregiver_id, need_type, state, source, confirmed, create_key, created_by, updated_by) VALUES (502, 'cg2', 'respite', 'open', 'staff_phone', 1, 'need_seed_002', 'x', 'x')");
  assert.equal((await timeline.createRecommendation(db, STAFF, 'cg1', rec({ need_id: 502 }))).error,
    'That need does not belong to this caregiver.');
});

test('recommendation state is compare-and-swap; declined and withdrawn need a reason', async () => {
  const created = await timeline.createRecommendation(db, STAFF, 'cg1', rec());
  const id = created.recommendation.id;
  assert.equal((await timeline.setRecommendationState(db, STAFF, id,
    { state: 'declined', revision: 1 })).error, 'Give a reason for this change.');
  assert.equal((await timeline.setRecommendationState(db, STAFF, id,
    { state: 'scheduled', revision: 99 })).error, 'stale_revision');
  const scheduled = await timeline.setRecommendationState(db, STAFF, id,
    { state: 'scheduled', registration_id: 101, revision: 1 });
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.recommendation.status, 'scheduled');
  assert.equal(scheduled.recommendation.registration_id, 101);
  assert.equal((await timeline.setRecommendationState(db, STAFF, id,
    { state: 'scheduled', registration_id: 104, revision: 2 })).error, 'registration_not_found',
    'a registration of another caregiver cannot be linked');
  const withdrawn = await timeline.setRecommendationState(db, STAFF, id,
    { state: 'withdrawn', reason: 'Synthetic withdrawal', revision: 2 });
  assert.equal(withdrawn.status, 200);
  const audit = raw.prepare(`SELECT after_json FROM audit_log WHERE action = 'journey.recommendation.state' ORDER BY rowid DESC LIMIT 1`).get();
  assert.doesNotMatch(audit.after_json, /Synthetic withdrawal/);
  assert.match(JSON.parse(audit.after_json).reason.sha256, /^[0-9a-f]{64}$/);
});

test('delivery is idempotent by request and by evidence_ref; minutes stays NULL', async () => {
  const first = await timeline.recordDelivery(db, STAFF, 'cg1', delivery());
  assert.equal(first.status, 201);
  assert.equal(first.delivery.minutes, null);
  const again = await timeline.recordDelivery(db, STAFF, 'cg1', delivery());
  assert.equal(again.replayed, true);
  assert.equal(again.delivery.id, first.delivery.id);
  const dupRef = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0002', evidence_ref: 'visit-log-77' }));
  assert.equal(dupRef.error, 'delivery_already_recorded');
  assert.equal(count('support_delivery'), 1);
  const bad = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0003', occurred_at: '11/12/2026' }));
  assert.match(bad.error, /YYYY-MM-DD/);
  const badSource = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0004', evidence_source: 'attended_event' }));
  assert.match(badSource.error, /how this delivery is known/);
});

test('a blank delivery reference stores an auto dedupe key; the field stays optional', async () => {
  const first = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0100', evidence_ref: null }));
  assert.equal(first.status, 201);
  assert.equal(first.delivery.evidence_ref, 'auto:req_del_0100');
  assert.equal(first.delivery.minutes, null);
  const replay = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0100', evidence_ref: '' }));
  assert.equal(replay.replayed, true);
  assert.equal(replay.delivery.id, first.delivery.id);
  const other = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0101', evidence_ref: '   ' }));
  assert.equal(other.status, 201);
  assert.equal(other.delivery.evidence_ref, 'auto:req_del_0101');
  assert.equal(count('support_delivery'), 2);
  const audit = raw.prepare(`SELECT after_json FROM audit_log WHERE action = 'journey.delivery.record'
    ORDER BY rowid DESC LIMIT 1`).get();
  assert.match(audit.after_json, /auto:req_del_0101/, 'system auto keys stay readable in audit');
});

test('evidence_ref dedupes per caregiver, auto: input is refused, and audit digests staff refs', async () => {
  assert.equal((await timeline.recordDelivery(db, STAFF, 'cg1', delivery())).status, 201);
  const otherCaregiver = await timeline.recordDelivery(db, STAFF, 'cg2',
    delivery({ request_id: 'req_del_0200' }));
  assert.equal(otherCaregiver.status, 201, 'the same ref may serve a different caregiver');
  assert.equal(count('support_delivery'), 2);
  const autoRef = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0201', evidence_ref: 'auto:forged' }));
  assert.equal(autoRef.error, 'Choose a different reference.');
  const autoRefCase = await timeline.recordDelivery(db, STAFF, 'cg1',
    delivery({ request_id: 'req_del_0202', evidence_ref: 'AUTO:forged' }));
  assert.equal(autoRefCase.error, 'Choose a different reference.');
  const audits = raw.prepare(`SELECT after_json FROM audit_log WHERE action = 'journey.delivery.record'`).all();
  for (const row of audits) {
    assert.doesNotMatch(row.after_json, /visit-log-77/, 'staff-entered refs are digested, never clear text');
    const parsed = JSON.parse(row.after_json);
    if (parsed.evidence_ref && typeof parsed.evidence_ref === 'object') {
      assert.match(parsed.evidence_ref.sha256, /^[0-9a-f]{64}$/);
    }
  }
});

test('delivery correction is compare-and-swap with a required reason; minutes is not writable', async () => {
  const first = await timeline.recordDelivery(db, STAFF, 'cg1', delivery());
  const id = first.delivery.id;
  assert.equal((await timeline.correctDelivery(db, STAFF, id,
    { occurred_at: '2026-12-12', reason: null, revision: 1 })).error, 'Give a reason for this correction.');
  assert.equal((await timeline.correctDelivery(db, STAFF, id,
    { occurred_at: '2026-12-12', reason: 'Synthetic correction', revision: 7 })).error, 'stale_revision');
  const fixed = await timeline.correctDelivery(db, STAFF, id,
    { occurred_at: '2026-12-12', reason: 'Synthetic correction', revision: 1 });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.delivery.occurred_at, '2026-12-12');
  assert.equal(fixed.delivery.minutes, null);
  assert.equal((await timeline.correctDelivery(db, STAFF, id,
    { occurred_at: '2026-12-12', reason: 'x', revision: 2 })).error, 'no_change');
});

test('deactivated Staff and archived caregivers write nothing on every timeline write', async () => {
  assert.equal((await timeline.createRecommendation(db, GONE_STAFF, 'cg1', rec())).error, 'staff_inactive');
  assert.equal((await timeline.recordDelivery(db, GONE_STAFF, 'cg1', delivery())).error, 'staff_inactive');
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  assert.equal((await timeline.createRecommendation(db, STAFF, 'cg1', rec())).status, 404);
  assert.equal((await timeline.recordDelivery(db, STAFF, 'cg1', delivery())).status, 404);
  assert.equal(count('support_recommendation'), 0);
  assert.equal(count('support_delivery'), 0);
});

// Routes: flag gate, same-origin JSON, and the timeline endpoints end to end.
const post = (path, body, headers = {}) => new Request(`http://localhost${path}`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { Origin: 'http://localhost', 'Content-Type': 'application/json', 'x-dev-actor': STAFF, ...headers },
});
const env = (extra = {}) => ({ LEGACY_DB: db, ALLOW_DEV_CONSOLE: '1', CAREGIVER_JOURNEY: '1', ...extra });

test('with CAREGIVER_JOURNEY off the timeline routes are 404 and nothing is written', async () => {
  const off = env({ CAREGIVER_JOURNEY: undefined });
  assert.equal((await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/timeline'), env: off })).status, 404);
  for (const [path, body] of [
    ['/api/staff/caregiver/cg1/recommendations', rec()],
    ['/api/staff/caregiver/cg1/deliveries', delivery()],
    ['/api/staff/recommendation/1/state', { state: 'declined', reason: 'x', revision: 1 }],
    ['/api/staff/delivery/1/correct', { occurred_at: '2026-12-12', reason: 'x', revision: 1 }],
  ]) assert.equal((await postStaff({ request: post(path, body), env: off })).status, 404);
  assert.equal(count('support_recommendation') + count('support_delivery'), 0);
});

test('timeline routes enforce same-origin JSON and serve the projection', async () => {
  await timeline.createRecommendation(db, STAFF, 'cg1', rec());
  await timeline.recordDelivery(db, STAFF, 'cg1', delivery());
  const get = () => getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/timeline',
    { headers: { 'x-dev-actor': STAFF } }), env: env() });
  const read = await get();
  assert.equal(read.status, 200);
  const data = await read.json();
  assert.equal(data.ok, true);
  assert.equal(data.entries.length, 4, '101 attended + 102 scheduled + cancelled hidden + recommendation + delivery');

  const crossOrigin = await postStaff({ request: post('/api/staff/caregiver/cg1/recommendations',
    rec({ request_id: 'req_rec_9999' }), { Origin: 'https://other.invalid' }), env: env() });
  assert.equal(crossOrigin.status, 403);
  const badId = await postStaff({ request: post('/api/staff/recommendation/abc/state',
    { state: 'declined', reason: 'x', revision: 1 }), env: env() });
  assert.equal(badId.status, 400);
});

test('a database without 0025 answers 503 journey_unavailable, never a fallback', async () => {
  setup({ migrate: false });
  await assert.rejects(timeline.readTimeline(db, STAFF, 'cg1'), /no such table/i);
  const response = await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/timeline',
    { headers: { 'x-dev-actor': STAFF } }), env: env() });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: 'journey_unavailable' });
});
