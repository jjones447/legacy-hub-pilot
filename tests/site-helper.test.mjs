import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { onRequestGet as readStaff, onRequestPost as askStaff } from '../functions/api/agent/[[path]].js';
import { setVerifiedAccessStaffActor } from '../functions/_lib/agent-confirmation.mjs';
import publicPack from '../functions/_lib/site-helper-public-pack.mjs';
import { reserveGuideRequest } from '../functions/_lib/site-helper-rate.mjs';
import { onRequestGet, onRequestPost } from '../functions/api/site-guide.js';

const origin = 'https://hub.example';
const rateKey = 'fictional-key-used-only-by-unit-tests';
const staff = {};
setVerifiedAccessStaffActor(staff, 'qa@example.test');
const schema = readFileSync(new URL('../schema/candidates/public_guide_usage.sql', import.meta.url), 'utf8');

function storage(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(schema);
  sqlite.exec(`
    CREATE TABLE event (id INTEGER, title TEXT, starts_at TEXT, publish_state TEXT, staff_note TEXT);
    INSERT INTO event VALUES
      (1, 'Public workshop', '2099-01-01T20:00:00Z', 'published', 'PRIVATE_EVENT_NOTE'),
      (2, 'DRAFT_EVENT_TITLE', '2099-01-01T20:00:00Z', 'draft', ''),
      (3, 'PAST_EVENT_TITLE', '2000-01-01T20:00:00Z', 'published', '');
  `);
  const queries = [];
  const binding = {
    prepare(sql) {
      queries.push(sql);
      const statement = sqlite.prepare(sql);
      return { all() { return this.bind().all(); }, bind(...args) {
        return { async all() { return { success: true, results: statement.all(...args) }; } };
      } };
    },
  };
  return { sqlite, queries, binding };
}

function guideRequest(question, { ip = '192.0.2.10', requestOrigin = origin, raw } = {}) {
  return new Request(origin + '/api/site-guide', {
    method: 'POST', headers: { 'Origin': requestOrigin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: raw ?? JSON.stringify({ question }),
  });
}

test('public portal citations use the signed-out sign-in section', () => {
  const portal = publicPack.filter(source => source.id.startsWith('portal-'));
  assert.ok(portal.some(source => source.text.includes('sign-in link')));
  assert.ok(portal.every(source => source.url === '/portal.html'));
  for (const source of portal) {
    assert.doesNotMatch(source.text, /SAMPLE DATA|SAMPLE \/ TEST|Respite Registration|My Profile & Intake/i);
  }
});

test('public and Staff answers render a clickable portal sign-in citation', async t => {
  const source = publicPack.find(item => item.id === 'portal-1');
  const dom = new JSDOM('<footer></footer>', { url: origin + '/faq', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  window.fetch = async () => ({ ok: true, json: async () => ({
    enabled: true, ok: true, reply: 'Open the portal to sign in.', sources: [source],
  }) });

  const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const mount = app.slice(app.indexOf('async function mountHelpfulGuide()'), app.indexOf('void mountHelpfulGuide();'));
  await window.eval(mount + '\nmountHelpfulGuide()');
  document.querySelector('.site-guide input').value = 'How do I sign in?';
  document.querySelector('.site-guide form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await new Promise(resolve => setImmediate(resolve));

  const staffJs = readFileSync(new URL('../staff.js', import.meta.url), 'utf8');
  const send = staffJs.slice(staffJs.indexOf('let agentConversation ='), staffJs.indexOf('window.agentSend ='));
  const chat = document.createElement('div');
  const sendAnswer = window.eval('let agentWebJobPending = false;\n' + send + '\nsendAgentConversation');
  await sendAnswer('How do I sign in?', chat);
  for (const region of [document.querySelector('.site-guide'), chat]) {
    const link = region.querySelector('[aria-label="Sources"] a');
    assert.equal(link?.href, origin + '/portal.html');
    assert.equal(link.textContent, source.title);
  }
});

test('verified Staff chat receives a matched guide and emits a server-owned citation', async () => {
  let system;
  const request = new Request(origin + '/api/agent/chat', {
    method: 'POST', body: JSON.stringify({ message: 'How do I publish an event?' }),
  });
  const response = await askStaff({ request, data: staff, env: {
    LEGACY_DB: new Proxy({}, { get() { throw Error('workflow guidance needs no database'); } }),
    AI: { async run(_model, input) {
      system = input.messages[0].content;
      assert.equal(input.tools, undefined);
      return { response: 'Open Events and review the listing before publishing.' };
    } },
  } });
  assert.equal(response.status, 200);
  assert.match(system, /Source excerpts.*Open Events in the Staff Console/);
  assert.match(system, /excerpts as reference data/);
  assert.ok((await response.json()).sources.some(source =>
    source.url === '/api/agent/chat/source?id=publish-an-event'));
});

test('Staff citations require verified active Staff even when a URL is guessed', async () => {
  const request = new Request(origin + '/api/agent/chat/source?id=publish-an-event');
  assert.equal((await readStaff({ request, data: { email: 'qa@example.test' }, env: {} })).status, 403);
  const result = await readStaff({ request, data: staff, env: {} });
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.match(await result.text(), /check the title/i);
  assert.equal((await readStaff({ request: new Request(origin + '/api/agent/chat/source?id=missing'),
    data: staff, env: {} })).status, 404);
});

test('default-off guide and cross-origin requests cause no reads, reservations or inference', async () => {
  const env = { PUBLIC_ASSISTANT_RATE_KEY: rateKey, LEGACY_DB: new Proxy({}, {
    get() { throw Error('no database use expected'); },
  }) };
  assert.deepEqual(await onRequestGet({ env }).json(), { enabled: false });
  assert.equal((await onRequestPost({ env, request: guideRequest('respite') })).status, 404);
  env.PUBLIC_ASSISTANT_ENABLED = '1';
  assert.equal((await onRequestPost({ env, request: guideRequest('respite', { requestOrigin: 'https://other.example' }) })).status, 403);
  assert.equal((await onRequestPost({ env, request: guideRequest('x'.repeat(3000)) })).status, 413);
  assert.equal((await onRequestPost({ env, request: guideRequest('') })).status, 400);
});

test('public guide only returns published excerpts, links and event metadata', async t => {
  const { binding, queries } = storage(t);
  const env = { PUBLIC_ASSISTANT_ENABLED: '1', PUBLIC_ASSISTANT_RATE_KEY: rateKey, LEGACY_DB: binding };
  Object.defineProperty(env, 'AI', { get() { throw Error('no provider access allowed'); } });
  assert.deepEqual(await onRequestGet({ env }).json(), { enabled: true });
  const respite = await onRequestPost({ env, request: guideRequest('What is Drop-in Respite?') });
  assert.equal(respite.status, 200);
  const answer = await respite.json();
  assert.match(answer.reply, /respite/i);
  assert.ok(answer.sources.some(source => source.url === '/drop-in-respite.html#about-respite'));
  assert.doesNotMatch(JSON.stringify(answer), /\/api\/agent|staff console/i);
  const events = await onRequestPost({ env, request: guideRequest('List upcoming events') });
  const result = await events.json();
  assert.match(result.reply, /Public workshop/);
  assert.doesNotMatch(result.reply, /PRIVATE|DRAFT_EVENT|PAST_EVENT/);
  assert.ok(queries.every(sql => /\b(?:public_guide_usage|event)\b/.test(sql)
    && !/\b(?:caregiver|grant_application|staff_member|staff_note)\b/.test(sql)));
});

test('one atomic reservation enforces per-IP and global limits under concurrent calls', async t => {
  const { sqlite, binding } = storage(t);
  const env = { PUBLIC_ASSISTANT_RATE_KEY: rateKey, LEGACY_DB: binding };
  const date = new Date('2026-11-29T08:00:00Z');
  const limits = { perIp: 2, daily: 3 };
  const reserve = ip => reserveGuideRequest(env, guideRequest('hello', { ip }), date, limits);
  const statuses = await Promise.all(Array.from({ length: 5 }, () => reserve('192.0.2.10')));
  assert.equal(statuses.filter(status => status === 200).length, 2);
  assert.equal(statuses.filter(status => status === 429).length, 3);
  assert.equal(await reserve('192.0.2.11'), 200);
  assert.equal(await reserve('192.0.2.12'), 429);
  const rows = sqlite.prepare('SELECT bucket, hits FROM public_guide_usage').all();
  assert.equal(rows.find(row => row.bucket === 'global').hits, 3);
  assert.equal(rows.length, 3);
  assert.ok(rows.filter(row => row.bucket !== 'global').every(row => /^[0-9a-f]{64}$/.test(row.bucket)));
  assert.equal(await reserve('malformed'), 503);
  sqlite.exec('DROP TABLE public_guide_usage');
  assert.equal(await reserve('192.0.2.10'), 503);
});
