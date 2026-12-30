// Caregiver journey increment 1 (legacy-caregiver-hub#158): needs with provenance and task next
// steps. Synthetic in-memory SQLite with candidate schema 0024, NOT workerd/D1 acceptance.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as journey from '../functions/_lib/journey-needs.mjs';
import { onRequestGet as getStaff, onRequestPost as postStaff } from '../functions/api/staff/[[path]].js';

const schema = (name) => readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');
const STAFF = 'staff.one@example.invalid';
const OTHER_STAFF = 'staff.two@example.invalid';
const GONE_STAFF = 'staff.gone@example.invalid';
let raw;
let db;
let beforeBatch;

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
      await beforeBatch?.();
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
  if (migrate) raw.exec(schema('candidates/0024_caregiver_journey.sql'));
  raw.exec("DELETE FROM staff_member WHERE email NOT LIKE '%@example.invalid'"); // synthetic Staff only
  raw.prepare('INSERT INTO staff_member(email, display_name) VALUES (?, ?), (?, ?)').run(STAFF, 'Staff One', OTHER_STAFF, 'Staff Two');
  raw.prepare("INSERT INTO staff_member(email, status) VALUES (?, 'deactivated')").run(GONE_STAFF);
  raw.exec(`INSERT INTO caregiver(id, first_name, status) VALUES ('cg1', 'Fictional', 'active'), ('cg2', 'Synthetic', 'active'),
    ('cg3', 'Archived', 'archived');
    INSERT INTO followup(id, caregiver_id, kind, detail, due, source) VALUES
      (11, 'cg1', 'support_request', 'Synthetic task detail', '2026-12-20', 'site_form'),
      (12, 'cg1', 'support_request', 'Synthetic portal task', NULL, 'portal_owner_support_request'),
      (21, 'cg2', 'support_request', 'Another caregiver task', NULL, 'site_form');
    -- Make the unscheduled task predate the fixed due date regardless of the test clock.
    UPDATE followup SET created_at='2026-12-18 09:00:00' WHERE id=12;`);
  db = d1(raw);
  beforeBatch = null;
}
beforeEach(() => setup());
afterEach(() => raw.close());

const count = (table) => Number(raw.prepare(`SELECT count(*) n FROM ${table}`).get().n);
const need = (extra = {}) => ({ request_id: 'req_synthetic_0001', need_type: 'respite', source: 'staff_phone', ...extra });

test('a Staff need is stored confirmed, with its first history row and a text-free audit', async () => {
  const result = await journey.createNeed(db, 'Staff.One@Example.invalid', 'cg1',
    need({ need_type: 'other', other_text: 'Fictional private detail', request_id: 'req_other_0001' }));
  assert.equal(result.status, 201);
  assert.equal(result.need.state, 'open');
  assert.equal(result.need.confirmed, 1);
  assert.equal(result.need.created_by, STAFF);
  const history = raw.prepare('SELECT revision, state, actor FROM caregiver_need_event').all();
  assert.deepEqual(history.map((h) => ({ ...h })), [{ revision: 1, state: 'open', actor: STAFF }]);
  const audit = raw.prepare('SELECT action, after_json FROM audit_log').get();
  assert.equal(audit.action, 'journey.need.create');
  assert.doesNotMatch(audit.after_json, /Fictional private detail/);
  assert.equal(JSON.parse(audit.after_json).other_text.length, 24);
  assert.match(JSON.parse(audit.after_json).other_text.sha256, /^[0-9a-f]{64}$/);
});

test('a retried create is one need; the same key with a different payload conflicts', async () => {
  const first = await journey.createNeed(db, STAFF, 'cg1', need());
  const again = await journey.createNeed(db, STAFF, 'cg1', need());
  assert.equal(again.replayed, true);
  assert.equal(again.need.id, first.need.id);
  assert.equal((await journey.createNeed(db, STAFF, 'cg1', need({ source: 'staff_in_person' }))).error, 'idempotency_conflict');
  assert.equal(count('caregiver_need'), 1);
  assert.equal(count('caregiver_need_event'), 1);
  assert.equal(count('audit_log'), 1);
});

test('a retry answers a minimal acknowledgement, only inside the create boundary (ct-3b r6310424222 item 3)', async () => {
  const first = await journey.createNeed(db, STAFF, 'cg1', need());
  const again = await journey.createNeed(db, OTHER_STAFF, 'cg1', need());
  assert.deepEqual({ ...again, need: { ...again.need } }, { ok: true, status: 200, replayed: true, need: { id: first.need.id } });
  assert.equal((await journey.createNeed(db, GONE_STAFF, 'cg1', need())).error, 'staff_inactive');
  assert.equal((await journey.createNeed(db, GONE_STAFF, 'cg1', need({ source: 'staff_other' }))).error, 'staff_inactive',
    'an inactive caller learns nothing about the key, not even a conflict');
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  const archived = await journey.createNeed(db, STAFF, 'cg1', need());
  assert.deepEqual({ ...archived }, { ok: false, status: 404, error: 'caregiver not found' });
  assert.equal(count('caregiver_need'), 1);
});

test('a concurrent retry that wins first is reconciled, not duplicated', async () => {
  let winner;
  beforeBatch = async () => { beforeBatch = null; winner = await journey.createNeed(db, STAFF, 'cg1', need()); };
  const result = await journey.createNeed(db, STAFF, 'cg1', need());
  assert.equal(result.replayed, true);
  assert.equal(result.need.id, winner.need.id);
  assert.equal(count('caregiver_need'), 1);
});

test('one open need per type, except other; met needs free the type again', async () => {
  const first = await journey.createNeed(db, STAFF, 'cg1', need());
  assert.equal((await journey.createNeed(db, STAFF, 'cg1', need({ request_id: 'req_synthetic_0002' }))).error, 'need_already_open');
  for (const [n, text] of [[3, 'Synthetic A'], [4, 'Synthetic B']]) {
    const other = await journey.createNeed(db, STAFF, 'cg1', need({ request_id: `req_synthetic_000${n}`, need_type: 'other', other_text: text }));
    assert.equal(other.status, 201);
  }
  await journey.setNeedState(db, STAFF, first.need.id, { state: 'met', reason: 'Synthetic reason', revision: 1 });
  assert.equal((await journey.createNeed(db, STAFF, 'cg1', need({ request_id: 'req_synthetic_0005' }))).status, 201);
});

test('input is bounded and the source must be a Staff channel', async () => {
  for (const [input, error] of [
    [need({ need_type: 'diagnosis' }), /Choose a need/],
    [need({ source: 'caregiver_portal' }), /how this need was shared/],
    [need({ request_id: 'x' }), /request_id/],
    [need({ need_type: 'other' }), /Describe the other need/],
    [need({ other_text: 'Only other takes text' }), /Only an "other" need/],
    [need({ need_type: 'other', other_text: 'x'.repeat(201) }), /200 characters/],
    [need({ need_type: 'other', other_text: 'bad\u0007bell' }), /200 characters/],
  ]) assert.match((await journey.createNeed(db, STAFF, 'cg1', input)).error, error);
  assert.equal(count('caregiver_need'), 0);
});

test('deactivated Staff, a Staff member deactivated mid-write, and archived caregivers write nothing', async () => {
  assert.equal((await journey.createNeed(db, GONE_STAFF, 'cg1', need())).error, 'staff_inactive');
  assert.equal((await journey.createNeed(db, 'service:acceptance-check', 'cg1', need())).error, 'staff_inactive');
  assert.equal((await journey.createNeed(db, STAFF, 'cg3', need())).status, 404);
  beforeBatch = () => raw.prepare("UPDATE staff_member SET status = 'deactivated' WHERE email = ?").run(STAFF);
  assert.equal((await journey.createNeed(db, STAFF, 'cg1', need())).error, 'staff_inactive');
  for (const table of ['caregiver_need', 'caregiver_need_event', 'audit_log']) assert.equal(count(table), 0);
});

test('state changes are compare-and-swap, keep history, and need reasons to close or reopen', async () => {
  const { need: created } = await journey.createNeed(db, STAFF, 'cg1', need());
  assert.equal((await journey.setNeedState(db, STAFF, created.id, { state: 'in_progress', revision: 1 })).need.revision, 2);
  assert.equal((await journey.setNeedState(db, OTHER_STAFF, created.id, { state: 'met', reason: 'Late', revision: 1 })).error, 'stale_revision');
  assert.match((await journey.setNeedState(db, STAFF, created.id, { state: 'met', revision: 2 })).error, /how this need was met/);
  const met = await journey.setNeedState(db, STAFF, created.id, { state: 'met', reason: 'Synthetic met reason', revision: 2 });
  assert.equal(met.need.met_reason, 'Synthetic met reason');
  assert.match((await journey.setNeedState(db, STAFF, created.id, { state: 'open', revision: 3 })).error, /reason/);
  const reopened = await journey.setNeedState(db, OTHER_STAFF, created.id, { state: 'open', reason: 'Asked again', revision: 3 });
  assert.equal(reopened.need.met_reason, null);
  assert.equal((await journey.setNeedState(db, STAFF, created.id, { state: 'open', revision: 4 })).error, 'no_change');
  const history = raw.prepare('SELECT revision, state, actor FROM caregiver_need_event ORDER BY revision').all();
  assert.deepEqual(history.map((h) => [h.revision, h.state]), [[1, 'open'], [2, 'in_progress'], [3, 'met'], [4, 'open']]);
  assert.equal(history[3].actor, OTHER_STAFF);
  const audits = raw.prepare("SELECT after_json FROM audit_log WHERE action = 'journey.need.state'").all();
  assert.equal(audits.length, 3);
  assert.ok(audits.every((a) => !a.after_json.includes('Synthetic met reason') && !a.after_json.includes('Asked again')));
});

test('need history is append-only at the engine', async () => {
  await journey.createNeed(db, STAFF, 'cg1', need());
  assert.throws(() => raw.exec("UPDATE caregiver_need_event SET state = 'met'"), /append-only/);
  assert.throws(() => raw.exec('DELETE FROM caregiver_need_event'), /append-only/);
});

test('a need on an archived caregiver cannot change', async () => {
  const { need: created } = await journey.createNeed(db, STAFF, 'cg1', need());
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  assert.equal((await journey.setNeedState(db, STAFF, created.id, { state: 'in_progress', revision: 1 })).error, 'caregiver_archived');
  assert.equal(count('caregiver_need_event'), 1);
});

test('planning assigns active Staff or explicit Unassigned and links a need of the same caregiver', async () => {
  const { need: created } = await journey.createNeed(db, STAFF, 'cg1', need());
  const { need: foreign } = await journey.createNeed(db, STAFF, 'cg2', need({ request_id: 'req_synthetic_0009' }));
  const planned = await journey.planTask(db, STAFF, 11, { assignee: 'Staff.Two@example.invalid', need_id: created.id, revision: 1 });
  assert.equal(planned.task.assignee, OTHER_STAFF);
  assert.equal(planned.task.need_id, created.id);
  assert.equal(planned.task.due, '2026-12-20');
  assert.equal((await journey.planTask(db, STAFF, 11, { assignee: GONE_STAFF, need_id: null, revision: 2 })).error, 'assignee_not_active');
  assert.equal((await journey.planTask(db, STAFF, 11, { assignee: null, need_id: foreign.id, revision: 2 })).error, 'need_not_found');
  assert.equal((await journey.planTask(db, STAFF, 11, { assignee: null, need_id: null, revision: 1 })).error, 'stale_revision');
  assert.match((await journey.planTask(db, STAFF, 11, { assignee: null, revision: 2 })).error, /required/);
  const cleared = await journey.planTask(db, STAFF, 11, { assignee: null, need_id: null, revision: 2 });
  assert.equal(cleared.task.assignee, null);
  const audits = raw.prepare("SELECT before_json, after_json FROM audit_log WHERE action = 'journey.task.plan'").all();
  assert.deepEqual(audits.map((a) => JSON.parse(a.after_json).assignee), [OTHER_STAFF, null]);
});

test('an assignee deactivated between check and write is refused inside the update', async () => {
  beforeBatch = () => raw.prepare("UPDATE staff_member SET status = 'deactivated' WHERE email = ?").run(OTHER_STAFF);
  assert.equal((await journey.planTask(db, STAFF, 11, { assignee: OTHER_STAFF, need_id: null, revision: 1 })).error, 'assignee_not_active');
  assert.equal(raw.prepare('SELECT assignee FROM followup WHERE id = 11').get().assignee, null);
});

test('closing records who and when; dismissed needs a reason; portal tasks keep their own path', async () => {
  assert.match((await journey.closeTask(db, STAFF, 11, { status: 'dismissed', revision: 1 })).error, /why/);
  assert.equal((await journey.closeTask(db, STAFF, 12, { status: 'done', revision: 1 })).error, 'use_support_status');
  const done = await journey.closeTask(db, STAFF, 11, { status: 'done', revision: 1 });
  assert.equal(done.task.status, 'done');
  assert.equal(done.task.completed_by, STAFF);
  assert.ok(done.task.completed_at);
  assert.equal(done.task.disposition_reason, null);
  assert.match((await journey.closeTask(db, STAFF, 11, { status: 'dismissed', reason: 'x', revision: 2 })).error, /from status done/);
  const dismissed = await journey.closeTask(db, STAFF, 21, { status: 'dismissed', reason: 'Synthetic: caregiver declined', revision: 1 });
  assert.equal(dismissed.task.disposition_reason, 'Synthetic: caregiver declined');
  const audit = raw.prepare("SELECT after_json FROM audit_log WHERE action = 'journey.task.close' AND entity_id = '21'").get();
  assert.doesNotMatch(audit.after_json, /declined/);
  assert.equal(JSON.parse(audit.after_json).reason.length, 29);
});

test('the journey read shows needs with history, task planning fields and only active Staff', async () => {
  const { need: created } = await journey.createNeed(db, STAFF, 'cg1', need());
  await journey.setNeedState(db, STAFF, created.id, { state: 'in_progress', revision: 1 });
  const read = await journey.readJourney(db, STAFF, 'cg1');
  assert.equal(read.needs.length, 1);
  assert.deepEqual(read.needs[0].history.map((h) => h.state), ['open', 'in_progress']);
  assert.deepEqual(read.tasks.map((t) => t.id), [12, 11]); // open first, by due or created date, like the queue
  assert.ok(read.tasks.every((t) => !('detail' in t)));
  assert.deepEqual(read.assignable_staff.map((s) => s.email), [STAFF, OTHER_STAFF]);
  assert.equal((await journey.readJourney(db, STAFF, 'nobody')).status, 404);
  assert.deepEqual((await journey.readJourney(db, STAFF, 'cg2')).needs, []);
});

test('each journey open writes one content-free journey.view audit row (SEC2 Q4)', async () => {
  await journey.createNeed(db, STAFF, 'cg1', need({ need_type: 'other', other_text: 'Fictional private detail', request_id: 'req_view_0001' }));
  await journey.readJourney(db, 'Staff.Two@example.invalid', 'cg1');
  const views = raw.prepare("SELECT actor, entity, entity_id, before_json, after_json, at FROM audit_log WHERE action = 'journey.view'").all();
  assert.equal(views.length, 1);
  assert.deepEqual({ ...views[0], at: undefined }, { actor: OTHER_STAFF, entity: 'caregiver', entity_id: 'cg1', before_json: null, after_json: null, at: undefined });
  assert.ok(views[0].at);
  await journey.readJourney(db, STAFF, 'nobody');
  assert.equal(count("audit_log WHERE action = 'journey.view'"), 1, 'an unknown caregiver is not logged as viewed');
});

test('if the view audit cannot be written, no journey content is returned', async () => {
  await journey.createNeed(db, STAFF, 'cg1', need());
  raw.exec("CREATE TRIGGER synthetic_view_audit_failure BEFORE INSERT ON audit_log WHEN NEW.action = 'journey.view' BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;");
  await assert.rejects(journey.readJourney(db, STAFF, 'cg1'), /synthetic audit failure/);
  const response = await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/journey', { headers: { 'x-dev-actor': STAFF } }), env: env() });
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /respite/);
});

test('an archived caregiver\'s journey is hidden, not shown read-only, and the open is still logged', async () => {
  await journey.createNeed(db, STAFF, 'cg1', need());
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg1'");
  const read = await journey.readJourney(db, STAFF, 'cg1');
  assert.deepEqual({ ...read }, { ok: true, status: 200, archived: true, needs: [], tasks: [], assignable_staff: [] });
  assert.equal(count('caregiver_need'), 1, 'the records are kept');
  assert.equal(count("audit_log WHERE action = 'journey.view'"), 1);
});

// Routes: flag, same-origin JSON and fail-closed schema.
const post = (path, body, headers = {}) => new Request(`http://localhost${path}`, {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { Origin: 'http://localhost', 'Content-Type': 'application/json', 'x-dev-actor': STAFF, ...headers },
});
const env = (extra = {}) => ({ LEGACY_DB: db, ALLOW_DEV_CONSOLE: '1', CAREGIVER_JOURNEY: '1', ...extra });

test('with CAREGIVER_JOURNEY off every journey route is 404 and nothing is written', async () => {
  const off = env({ CAREGIVER_JOURNEY: undefined });
  assert.equal((await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/journey'), env: off })).status, 404);
  for (const path of ['/api/staff/caregiver/cg1/needs', '/api/staff/need/1/state', '/api/staff/followup/11/plan', '/api/staff/followup/11/close']) {
    assert.equal((await postStaff({ request: post(path, need()), env: off })).status, 404);
  }
  assert.equal(count('caregiver_need'), 0);
  assert.equal(count('audit_log'), 0);
});

test('journey writes are same-origin JSON within 4 KB', async () => {
  const path = '/api/staff/caregiver/cg1/needs';
  assert.equal((await postStaff({ request: post(path, need(), { Origin: 'https://other.invalid' }), env: env() })).status, 403);
  assert.equal((await postStaff({ request: post(path, need(), { 'Content-Type': 'text/plain' }), env: env() })).status, 415);
  assert.equal((await postStaff({ request: post(path, '{'), env: env() })).status, 400);
  assert.equal((await postStaff({ request: post(path, '[]'), env: env() })).status, 400);
  assert.equal((await postStaff({ request: post(path, { ...need(), pad: 'x'.repeat(5000) }), env: env() })).status, 413);
  assert.equal((await postStaff({ request: post('/api/staff/need/abc/state', {}), env: env() })).status, 400);
  assert.equal(count('caregiver_need'), 0);
  const created = await postStaff({ request: post(path, need()), env: env() });
  assert.equal(created.status, 201);
  const read = await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/journey'), env: env() });
  assert.equal((await read.json()).needs.length, 1);
});

test('the Reviewed button stamps completion only when the journey is on', async () => {
  const resolve = (id) => post(`/api/staff/followup/${id}/resolve`, { status: 'done' });
  assert.equal((await postStaff({ request: resolve(11), env: env({ CAREGIVER_JOURNEY: undefined }) })).status, 200);
  assert.equal(raw.prepare('SELECT completed_by FROM followup WHERE id = 11').get().completed_by, null);
  assert.equal((await postStaff({ request: resolve(21), env: env() })).status, 200);
  const row = raw.prepare('SELECT completed_by, completed_at, revision FROM followup WHERE id = 21').get();
  assert.equal(row.completed_by, STAFF);
  assert.ok(row.completed_at);
  assert.equal(row.revision, 2);
});

test('with the journey on, Reviewed is guarded like close; with it off, behaviour is unchanged (ct-3b item 2)', async () => {
  const resolve = (id, actor = STAFF) => post(`/api/staff/followup/${id}/resolve`, { status: 'done' }, { 'x-dev-actor': actor });
  const row = (id) => ({ ...raw.prepare('SELECT status, completed_by, revision FROM followup WHERE id = ?').get(id) });
  const audits = () => count("audit_log WHERE action = 'followup.resolve'");
  const gone = await postStaff({ request: resolve(11, GONE_STAFF), env: env() });
  assert.equal(gone.status, 403);
  assert.equal((await gone.json()).error, 'staff_inactive');
  assert.deepEqual(row(11), { status: 'open', completed_by: null, revision: 1 });
  raw.exec("UPDATE caregiver SET status = 'archived' WHERE id = 'cg2'");
  const archived = await postStaff({ request: resolve(21), env: env() });
  assert.equal(archived.status, 409);
  assert.equal((await archived.json()).error, 'caregiver_archived');
  assert.deepEqual(row(21), { status: 'open', completed_by: null, revision: 1 });
  assert.equal(audits(), 0);
  const off = env({ CAREGIVER_JOURNEY: undefined });
  assert.equal((await postStaff({ request: resolve(21), env: off })).status, 200, 'flag off keeps the existing behaviour');
  assert.deepEqual(row(21), { status: 'done', completed_by: null, revision: 1 });
  assert.equal((await postStaff({ request: resolve(11), env: env() })).status, 200);
  assert.deepEqual(row(11), { status: 'done', completed_by: STAFF, revision: 2 });
  assert.equal((await postStaff({ request: resolve(11), env: env() })).status, 409);
  assert.equal(audits(), 2);
});

test('without candidate 0024 the journey fails closed with one fixed code', async () => {
  raw.close();
  setup({ migrate: false });
  const read = await getStaff({ request: new Request('http://localhost/api/staff/caregiver/cg1/journey'), env: env() });
  assert.equal(read.status, 503);
  assert.deepEqual(await read.json(), { ok: false, error: 'journey_unavailable' });
  const write = await postStaff({ request: post('/api/staff/caregiver/cg1/needs', need()), env: env() });
  assert.equal(write.status, 503);
  assert.equal(count('audit_log'), 0);
});
