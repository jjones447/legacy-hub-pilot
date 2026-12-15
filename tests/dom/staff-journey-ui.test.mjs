// Caregiver journey increment 1 (legacy-caregiver-hub#158): Staff page section. Local actual-HTML
// DOM controls with synthetic data; no browser, layout, network or customer state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const html = readFileSync(new URL('../../staff.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../staff.js', import.meta.url), 'utf8');
const block = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const journey = block('// Caregiver journey, increment 1', 'async function loadEvents(');
const escape = block('function escapeHtml(', '\n}\n') + '\n}\n';
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
const STAFF = 'staff.one@example.invalid';

const journeyData = (extra = {}) => ({
  ok: true,
  archived: false,
  needs: [{ id: 7, need_type: 'other', other_text: '<b>Fictional</b> need', state: 'open', source: 'staff_phone', confirmed: 1,
    revision: 2, met_reason: null, history: [{ revision: 1, state: 'open', actor: STAFF, reason: null, at: '2026-12-12 09:00:00' }] }],
  tasks: [
    { id: 11, kind: 'support_request', due: '2026-12-20', status: 'open', source: 'site_form', need_id: null, assignee: null, revision: 3 },
    { id: 12, kind: 'support_request', due: null, status: 'open', source: 'portal_owner_support_request', need_id: 7, assignee: STAFF, revision: 1 },
    { id: 13, kind: 'call_back', due: null, status: 'dismissed', source: 'site_form', completed_by: STAFF, completed_at: '2026-12-12 10:00:00',
      disposition_reason: 'Synthetic: declined', revision: 2 },
  ],
  assignable_staff: [{ email: STAFF, display_name: 'Staff One' }],
  ...extra,
});

const timelineData = (extra = {}) => ({
  ok: true,
  archived: false,
  needs: [{ id: 7, need_type: 'respite', other_text: null, state: 'open', source: 'staff_phone', confirmed: 1, revision: 2 }],
  entries: [
    { kind: 'recommendation', id: 'rec-3', state: 'scheduled', service_type: '<b>Respite</b> visit', need_id: 7,
      need_label: 'Respite', at: '2026-12-10 09:00:00', source: 'staff_phone', recorded_by: STAFF, revision: 2,
      registration: { id: 5, event_id: 2, title: 'Fictional <i>respite</i> session', type: 'respite', starts_at: '2026-12-18 10:00:00' } },
    { kind: 'delivery', id: 'del-9', state: 'received', service_type: 'Care management call', need_id: null, need_label: null,
      at: '2026-12-11', source: 'staff_in_person', recorded_by: STAFF, evidence_ref: 'log-441', minutes: null, revision: 1,
      registration: null },
  ],
  ...extra,
});

const feedbackData = (extra = {}) => ({
  ok: true,
  archived: false,
  feedback: [
    { id: 11, caregiver_id: 'cg1', service_kind: 'delivery', service_id: 9,
      instrument_version: 'journey-feedback-v1', status: 'answered',
      helped: 'a_lot', equipped: 'somewhat', supported: 'a_little',
      comment: 'Staff note <b>synthetic</b>', next_need_type: 'respite',
      respondent: 'staff_recorded_verbatim', revision: 2,
      created_at: '2026-12-12 10:00:00', updated_at: '2026-12-12 10:00:00' },
  ],
  ...extra,
});

function page(responses, timeline = timelineData(), feedback = feedbackData()) {
  const dom = new JSDOM(html, { url: 'https://fixture.example.invalid/staff', runScripts: 'outside-only' });
  const w = dom.window;
  const calls = [];
  w.fetch = async (url, options = {}) => {
    // The timeline and feedback GETs ride along with every journey load; they are served
    // from fixtures without consuming the queued journey responses or the recorded calls.
    if ((options.method || 'GET') === 'GET' && String(url).endsWith('/timeline')) {
      return { ok: true, status: 200, json: async () => timeline };
    }
    if ((options.method || 'GET') === 'GET' && String(url).endsWith('/feedback')) {
      return { ok: true, status: 200, json: async () => feedback };
    }
    calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    const [status, body] = await responses.shift();
    return { ok: status < 400, status, json: async () => body };
  };
  w.eval(`${escape}
    var caregiverDetailEpoch = 1;
    function formatContactTime(value) { return String(value || ''); }
    ${journey}`);
  const section = w.document.createElement('section');
  section.id = 'caregiverJourney';
  section.hidden = true;
  w.document.body.append(section);
  return { w, section, calls };
}

test('the section stays hidden when the site has the journey off', async () => {
  const { w, section } = page([[404, { ok: false, error: 'not found' }]]);
  await w.loadCaregiverJourney('cg1', 1);
  assert.equal(section.hidden, true);
  assert.equal(section.innerHTML, '');
});

test('needs, history and next steps render escaped, with per-row revisions', async () => {
  const { w, section } = page([[200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  assert.equal(section.hidden, false);
  assert.match(section.innerHTML, /Other: &lt;b&gt;Fictional&lt;\/b&gt; need/);
  assert.equal(section.querySelector('b'), null);
  assert.equal(section.querySelector('[data-action="journey-need-state"]').dataset.revision, '2');
  const stateOptions = [...section.querySelectorAll('[data-action="journey-need-state"] option')].map((o) => o.value);
  assert.deepEqual(stateOptions, ['in_progress', 'met', 'closed_by_choice']);
  assert.equal(section.querySelector('[data-action="journey-task-plan"][data-task-id="11"]').dataset.revision, '3');
  assert.equal(section.querySelector('[data-action="journey-task-close"][data-task-id="12"]'), null, 'portal tasks close from their own status');
  assert.match(section.textContent, /Dismissed: staff\.one@example\.invalid.*Synthetic: declined/s);
  const sources = [...section.querySelectorAll('[data-action="journey-need-create"] select[name="source"] option')].map((o) => o.value);
  assert.deepEqual(sources, ['staff_phone', 'staff_in_person', 'staff_other']);
});

test('an archived caregiver\'s journey is hidden', async () => {
  const { w, section } = page([[200, { ok: true, archived: true, needs: [], tasks: [], assignable_staff: [] }]]);
  await w.loadCaregiverJourney('cg1', 1);
  assert.equal(section.querySelectorAll('form').length, 0);
  assert.match(section.textContent, /archived, so their support journey is hidden/);
});

test('a plan save sends the shown revision and explicit Unassigned, then reloads', async () => {
  const { w, section, calls } = page([[200, journeyData()], [200, { ok: true }], [200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  const form = section.querySelector('[data-action="journey-task-plan"][data-task-id="11"]');
  form.querySelector('select[name="need_id"]').value = '7';
  await w.submitJourneyForm(form, 'journey-task-plan', null);
  assert.deepEqual(calls[1], { url: '/api/staff/followup/11/plan', method: 'POST', body: { assignee: null, need_id: 7, revision: 3 } });
  assert.equal(calls[2].url, '/api/staff/caregiver/cg1/journey');
});

test('a stale save reloads the section and says why', async () => {
  const { w, section, calls } = page([[200, journeyData()], [409, { ok: false, error: 'stale_revision', revision: 4 }], [200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  const form = section.querySelector('[data-action="journey-task-close"][data-task-id="11"]');
  const dismiss = form.querySelector('button[value="dismissed"]');
  form.querySelector('input[name="reason"]').value = 'Synthetic reason';
  await w.submitJourneyForm(form, 'journey-task-close', dismiss);
  await wait();
  assert.deepEqual(calls[1].body, { status: 'dismissed', reason: 'Synthetic reason', revision: 3 });
  assert.equal(calls.length, 3);
  assert.match(section.querySelector('.journey-error').textContent, /Someone else saved this first/);
});

test('a retried need create reuses its request id', async () => {
  const { w, section, calls } = page([[200, journeyData()], [500, { ok: false, error: 'internal_error' }], [201, { ok: true }], [200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  const form = section.querySelector('[data-action="journey-need-create"]');
  await w.submitJourneyForm(form, 'journey-need-create', null);
  await w.submitJourneyForm(form, 'journey-need-create', null);
  assert.match(calls[1].body.request_id, /^need_[0-9a-f]{32}$/);
  assert.equal(calls[2].body.request_id, calls[1].body.request_id);
  assert.deepEqual({ ...calls[2].body, request_id: undefined }, { request_id: undefined, need_type: 'respite', source: 'staff_phone', other_text: null });
});

for (const [name, answer] of [['succeeds', [200, { ok: true }]], ['is refused as stale', [409, { ok: false, error: 'stale_revision' }]]]) {
  test(`a save that ${name} after Staff open another record is dropped (ct-3b r6310424222 item 1)`, async () => {
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const { w, section, calls } = page([[200, journeyData()], pending]);
    await w.loadCaregiverJourney('cg1', 1);
    const form = section.querySelector('[data-action="journey-task-plan"][data-task-id="11"]');
    const saving = w.submitJourneyForm(form, 'journey-task-plan', null);
    w.caregiverDetailEpoch = 2; // Staff opened another caregiver while the save was pending.
    section.innerHTML = '<p id="nextRecord">Another caregiver</p>';
    finish(answer);
    await saving;
    await wait();
    assert.equal(calls.length, 2, 'no reload of the previous caregiver');
    assert.equal(section.innerHTML, '<p id="nextRecord">Another caregiver</p>');
  });
}

// Caregiver journey increment 2 (#158): the staff-only support timeline rides inside the
// same section, fed by its own GET that the harness serves without touching the queue.

test('the support timeline renders escaped entries with state badges and per-row revisions', async () => {
  const { w, section } = page([[200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const host = section.querySelector('#caregiverTimeline');
  assert.ok(host, 'timeline host rendered inside the journey section');
  assert.match(host.innerHTML, /&lt;b&gt;Respite&lt;\/b&gt; visit/);
  assert.equal(host.querySelector('b'), null);
  assert.match(host.textContent, /Scheduled/);
  assert.match(host.textContent, /Received/);
  assert.match(host.textContent, /Respite hours: not recorded yet/);
  assert.match(host.textContent, /Caregiver portal|Staff, by phone/);
  assert.match(host.innerHTML, /Reference \(optional\)/);
  assert.match(host.innerHTML, /How it was shared/);
  assert.match(host.innerHTML, /Fictional &lt;i&gt;respite&lt;\/i&gt; session/);
  assert.equal(host.querySelectorAll('i').length, 0);
  assert.equal(host.querySelector('[data-action="journey-rec-state"][data-rec-id="3"]').dataset.revision, '2');
  assert.equal(host.querySelector('[data-action="journey-del-correct"][data-delivery-id="9"]').dataset.revision, '1');
  assert.ok(host.querySelector('[data-action="journey-rec-create"]'));
  assert.ok(host.querySelector('[data-action="journey-del-create"]'));
});

test('a timeline failure shows an honest message instead of stale entries', async () => {
  const { w, section } = page([[200, journeyData()]], { ok: false, error: 'unavailable' });
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  assert.match(section.querySelector('#caregiverTimeline').textContent, /could not be loaded/);
});

test('a recommendation create posts its fields and request id, then reloads', async () => {
  const { w, section, calls } = page([[200, journeyData()], [201, { ok: true, id: 'rec-4' }], [200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const form = section.querySelector('[data-action="journey-rec-create"]');
  form.querySelector('input[name="service_type"]').value = 'Synthetic <b>respite</b>';
  form.querySelector('select[name="need_id"]').value = '7';
  form.querySelector('select[name="source"]').value = 'staff_in_person';
  await w.submitJourneyForm(form, 'journey-rec-create', null);
  await wait();
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, '/api/staff/caregiver/cg1/recommendations');
  assert.match(calls[1].body.request_id, /^rec_[0-9a-f]{32}$/);
  assert.deepEqual({ ...calls[1].body, request_id: undefined },
    { request_id: undefined, service_type: 'Synthetic <b>respite</b>', need_id: 7, source: 'staff_in_person' });
  assert.equal(calls[2].url, '/api/staff/caregiver/cg1/journey');
});

// Caregiver journey increment 3 (#158): the brief optional feedback question rides inside
// each received timeline entry — a verbatim record form, or the caregiver's own answer
// read-only with a Staff correction path for staff-recorded rows only.

test('a received entry shows the recorded answer escaped, with a staff-only correction form', async () => {
  const { w, section } = page([[200, journeyData()]]);
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const host = section.querySelector('#caregiverTimeline');
  assert.match(host.textContent, /How did it go\?/);
  assert.match(host.textContent, /A lot/);
  assert.match(host.textContent, /Staff-recorded verbatim/);
  assert.match(host.innerHTML, /Staff note &lt;b&gt;synthetic&lt;\/b&gt;/);
  assert.equal(host.querySelector('strong b'), null);
  const revise = host.querySelector('[data-action="journey-feedback-revise"]');
  assert.equal(revise.dataset.feedbackId, '11');
  assert.equal(revise.dataset.revision, '2');
  assert.equal(revise.querySelector('input[name="comment"]').value, 'Staff note <b>synthetic</b>');
});

test('a received entry without feedback offers the verbatim record form; scheduled entries do not', async () => {
  const { w, section } = page([[200, journeyData()]], timelineData(), feedbackData({ feedback: [] }));
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const host = section.querySelector('#caregiverTimeline');
  const creates = host.querySelectorAll('[data-action="journey-feedback-create"]');
  assert.equal(creates.length, 1, 'only the received delivery is askable');
  const form = creates[0];
  assert.equal(form.dataset.serviceKind, 'delivery');
  assert.equal(form.dataset.serviceId, '9');
  assert.ok(form.querySelector('select[name="helped"]'));
  assert.ok(form.querySelector('select[name="equipped"]'));
  assert.equal(form.querySelector('select[name="supported"]'), null, 'the unapproved third question stays unasked');
  assert.match(form.textContent, /Did this help with what you came to Legacy for\?/);
  assert.match(form.textContent, /Do you feel better equipped\?/);
  assert.match(form.textContent, /Please don't include medical details/);
  assert.equal(host.querySelectorAll('[data-action="journey-feedback-revise"]').length, 0);
});

test('a caregiver portal answer is shown read-only with no staff correction form', async () => {
  const portalFb = { ...feedbackData().feedback[0], id: 12, respondent: 'caregiver_portal', revision: 1 };
  const { w, section } = page([[200, journeyData()]], timelineData(), feedbackData({ feedback: [portalFb] }));
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const host = section.querySelector('#caregiverTimeline');
  assert.match(host.textContent, /caregiver \(portal\)/);
  assert.equal(host.querySelectorAll('[data-action="journey-feedback-revise"]').length, 0);
  assert.equal(host.querySelectorAll('[data-action="journey-feedback-create"]').length, 0);
});

test('a feedback create posts its service target and request id, then reloads', async () => {
  const { w, section, calls } = page(
    [[200, journeyData()], [201, { ok: true, feedback: { id: 20 } }], [200, journeyData()]],
    timelineData(), feedbackData({ feedback: [] }));
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const form = section.querySelector('[data-action="journey-feedback-create"]');
  form.querySelector('select[name="status"]').value = 'answered';
  form.querySelector('select[name="helped"]').value = 'a_lot';
  form.querySelector('select[name="equipped"]').value = 'somewhat';
  form.querySelector('input[name="comment"]').value = 'Synthetic note';
  form.querySelector('select[name="next_need_type"]').value = 'respite';
  await w.submitJourneyForm(form, 'journey-feedback-create', null);
  await wait();
  assert.equal(calls.length, 3);
  assert.equal(calls[1].url, '/api/staff/caregiver/cg1/feedback');
  assert.match(calls[1].body.request_id, /^fb_[0-9a-f-]{32,}$/);
  assert.deepEqual({ ...calls[1].body, request_id: undefined },
    { request_id: undefined, service_kind: 'delivery', service_id: 9, status: 'answered',
      helped: 'a_lot', equipped: 'somewhat', supported: null,
      comment: 'Synthetic note', next_need_type: 'respite' });
  assert.equal(calls[2].url, '/api/staff/caregiver/cg1/journey');
});

test('a feedback failure shows the honest banner without losing the form', async () => {
  const { w, section } = page(
    [[200, journeyData()], [409, { ok: false, error: 'feedback_already_recorded' }]],
    timelineData(), feedbackData({ feedback: [] }));
  await w.loadCaregiverJourney('cg1', 1);
  await wait();
  await wait();
  const form = section.querySelector('[data-action="journey-feedback-create"]');
  form.querySelector('select[name="status"]').value = 'declined';
  await w.submitJourneyForm(form, 'journey-feedback-create', null);
  await wait();
  const banner = section.querySelector('.journey-error');
  assert.match(banner.textContent, /already recorded/);
});

// Caregiver journey increment 4 (#158): the page-level follow-up list and counts.
const queueData = (extra = {}) => ({
  ok: true,
  generated_at: '2026-12-15T18:00:00Z',
  queue: [
    { kind: 'task', id: 601, caregiver_id: 'cg1', caregiver_first_name: '<b>Fictional</b>',
      task_kind: 'support_request', due: '2020-01-01', overdue: true, due_soon: false,
      unassigned: true, need_id: 501, created_at: '2026-12-03 09:00:00' },
    { kind: 'feedback', id: 701, caregiver_id: 'cg2', caregiver_first_name: 'Synthetic',
      service_kind: 'delivery', service_id: 9, service_at: '2026-12-11',
      helped: 'a_little', low_helped: true, next_need_type: 'respite',
      respondent: 'caregiver_portal', created_at: '2026-12-12 10:00:00' },
  ],
  counts: {
    needs: { open: 1, total: 2, caregivers: 1 },
    services_received: 3,
    followups: { open: 2, overdue: 1, unassigned: 1 },
    feedback: {
      services_with_feedback: 3, services_eligible: 3, answered: 5, declined: 1, not_asked: 0,
      unanswered: 0,
      helped_somewhat_or_lot: { value: 4, suppressed: false, base: 5, of: 5 },
      helped_other_or_unsure: { value: 1, suppressed: false, base: 5 },
      requested_next_need: { value: 4, suppressed: false, base: 5 },
    },
    days_to_first_support: { value: 12, suppressed: false, base: 6 },
  },
  coverage: { note: 'Counts cover non-archived caregivers only.', feedback_window: 'all' },
  ...extra,
});

function queuePage(response) {
  const { w } = page([response]);
  // staff.html already carries the hidden #staffJourneyQueue section.
  const section = w.document.getElementById('staffJourneyQueue');
  assert.ok(section, 'staff.html has the journey queue section');
  return { w, section };
}

test('the follow-up queue stays hidden when the journey is off', async () => {
  const { w, section } = queuePage([404, { ok: false, error: 'not found' }]);
  await w.loadJourneyQueue();
  assert.equal(section.hidden, true);
  assert.equal(section.innerHTML, '');
});

test('the follow-up queue renders escaped rows, flags and counts', async () => {
  const { w, section } = queuePage([200, queueData({
    counts: { ...queueData().counts,
      feedback: { ...queueData().counts.feedback,
        helped_somewhat_or_lot: { value: null, suppressed: true, base: 2, of: 2 } } } })]);
  await w.loadJourneyQueue();
  assert.equal(section.hidden, false);
  assert.match(section.innerHTML, /&lt;b&gt;Fictional&lt;\/b&gt;/);
  assert.equal(section.querySelector('b'), null);
  const open = section.querySelector('[data-action="view-caregiver"][data-caregiver-id="cg1"]');
  assert.ok(open, 'each row links to the caregiver record');
  assert.match(section.textContent, /Overdue · Unassigned/);
  assert.match(section.textContent, /helped: A little; asked for Respite and time away/);
  assert.match(section.textContent, /From the portal/);
  assert.match(section.textContent, /fewer than 5 — withheld/);
  assert.match(section.textContent, /Median days to first support: 12/);
});

test('the helped count renders as N of M who answered that question', async () => {
  const { w, section } = queuePage([200, queueData()]);
  await w.loadJourneyQueue();
  assert.match(section.textContent, /Said it helped \(somewhat or a lot\): 4 of 5 who answered that question/);
});

test('an empty queue says so plainly', async () => {
  const { w, section } = queuePage([200, queueData({ queue: [] })]);
  await w.loadJourneyQueue();
  assert.match(section.textContent, /Nothing needs follow-up right now/);
});
