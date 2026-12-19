// Email list double opt-in and Resend contact sync (legacy-caregiver-hub #158, candidate 0023).
// Inert: real schema over node:sqlite, fake requests, an injected/stubbed fetch that records
// calls and never reaches the network. No email is sent, no Resend account is touched and no
// hosted database is used. All addresses are fictional (example.invalid); keys and secrets are
// fake test values.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { handleIntake } from '../functions/api/_shared.mjs';
import { onRequestPost as postIntake } from '../functions/api/intake.js';
import { onRequestPost as postUnsubscribe } from '../functions/api/unsubscribe.js';
import { onRequestGet as getConfirm, onRequestPost as postConfirm } from '../functions/api/newsletter/confirm.js';
import { onRequestPost as postWebhook } from '../functions/api/webhooks/resend.js';
import { onRequestGet as getStaff, onRequestPost as postStaff } from '../functions/api/staff/[[path]].js';
import { setVerifiedAccessStaffActor } from '../functions/_lib/agent-confirmation.mjs';
import { onRequest as middleware } from '../functions/_middleware.js';
import { onRequestPost as postSyntheticQa } from '../functions/api/newsletter/customer-test-qa.js';
import { NEWSLETTER_QA_PATH } from '../functions/_lib/newsletter-customer-test-qa-auth.mjs';
import { NEWSLETTER_FOOTER_ADDRESS, NEWSLETTER_ORGANIZATION_NAME, NEWSLETTER_CONSENT_TEXT } from '../functions/_lib/newsletter.mjs';
import {
  confirmationEmail, confirmPendingSubscriber, handleNewsletterDoubleOptIn, hashConfirmToken, isConfirmToken,
  newConfirmToken, CONFIRM_TTL_HOURS, MAX_SENDS, RESEND_WINDOW_MINUTES,
  isConfirmRecipientAllowed, previewAllowlist, purgeStalePending, PENDING_RETENTION_DAYS, PURGE_BATCH,
} from '../functions/_lib/newsletter-optin.mjs';
import {
  isDoubleOptInEnabled, isContactSyncReady, svixSignature, syncConfirmedContact, syncUnsubscribedContact,
  verifyResendWebhook, webhookSecretBytes,
} from '../functions/_lib/newsletter-resend.mjs';
import { EMAIL_FROM } from '../functions/_lib/email.js';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const SCHEMA_1 = read('schema/0001_init.sql');
const SCHEMA_20 = read('schema/0020_email_subscriber.sql');
const SCHEMA_23 = read('schema/candidates/0023_email_subscriber_pending.sql');

function d1(db) {
  const wrap = (sql, params) => ({
    async first() { return db.prepare(sql).get(...params) ?? null; },
    async run() { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: r.changes } }; },
    async all() { return { results: db.prepare(sql).all(...params) }; },
  });
  return {
    prepare(sql) { return { bind: (...p) => wrap(sql, p), ...wrap(sql, []) }; },
    queue: Promise.resolve(),
    batch(statements) {
      const run = async () => {
        db.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          db.exec('COMMIT');
          return results;
        } catch (e) { db.exec('ROLLBACK'); throw e; }
      };
      const result = this.queue.then(run, run);
      this.queue = result.catch(() => {});
      return result;
    },
  };
}

// Fake test-only values. They are not real keys.
const SECRET_BYTES = new Uint8Array(Array.from({ length: 24 }, (_, i) => (i * 37 + 11) % 256));
const WEBHOOK_SECRET = 'whsec_' + Buffer.from(SECRET_BYTES).toString('base64');
const SEGMENT = 'seg-fictional-0001';
const SITE = 'https://customer-test.example.invalid';
// The one body every accepted flag-on sign-up gets (the confirm hint is the same for every address).
const ACCEPTED = { ok: true, confirm: true };

let raw;
let db;
let calls;
let fetchReply;
let errors;
let ipSerial = 0;
const realFetch = globalThis.fetch;
const realError = console.error;

beforeEach(() => {
  raw = new DatabaseSync(':memory:');
  raw.exec(SCHEMA_1);
  raw.exec(SCHEMA_20);
  raw.exec(SCHEMA_23);
  db = d1(raw);
  calls = [];
  fetchReply = () => ({ ok: true, status: 200 });
  errors = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    return fetchReply(String(url), init);
  };
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

// Staging-like environment with double opt-in on and preview mail explicitly enabled.
const ON = (extra = {}) => ({
  LEGACY_DB: db, ENVIRONMENT: 'preview', PREVIEW_MAIL_ENABLED: '1', NEWSLETTER_DOUBLE_OPTIN: '1',
  EMAIL_API_KEY: 're_fake_sending_key', NEWSLETTER_RESEND_API_KEY: 're_fake_contacts_key',
  NEWSLETTER_SEGMENT_ID: SEGMENT, NEWSLETTER_WEBHOOK_SECRET: WEBHOOK_SECRET,
  NEWSLETTER_PREVIEW_ALLOWLIST: '@example.invalid', ...extra,
});
// Phase-1 production environment, with every new key present but the flag unset.
const OFF = (extra = {}) => ({
  LEGACY_DB: db, EMAIL_API_KEY: 're_fake_sending_key', NEWSLETTER_RESEND_API_KEY: 're_fake_contacts_key',
  NEWSLETTER_SEGMENT_ID: SEGMENT, NEWSLETTER_WEBHOOK_SECRET: WEBHOOK_SECRET, ...extra,
});

const signup = (overrides = {}) => ({
  kind: 'newsletter', source: 'site_form:newsletter', external_ref: 'ref-' + Math.random().toString(16).slice(2),
  email: 'fictional.reader@example.invalid', first_name: 'Fictional', ...overrides,
});
const rows = (table) => raw.prepare(`SELECT * FROM ${table} ORDER BY created_at, id`).all();
const count = (table) => raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const nextIp = () => `192.0.2.${(++ipSerial % 250) + 1}`;

function jsonRequest(url, body, ip = nextIp()) {
  return new Request(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip } });
}

// Runs an endpoint with a waitUntil that collects deferred work, then waits for it.
async function run(handler, request, env) {
  const deferred = [];
  const res = await handler({ request, env, waitUntil: (p) => deferred.push(p) });
  await Promise.all(deferred);
  return res;
}

const join = (body, env = ON()) => run(postIntake, jsonRequest(SITE + '/api/intake', body), env);
const emails = () => calls.filter((c) => c.url === 'https://api.resend.com/emails');
const contactCalls = () => calls.filter((c) => c.url.startsWith('https://api.resend.com/contacts'));
const tokenFrom = (call) => call.body.text.match(/\/api\/newsletter\/confirm\?token=([0-9a-f]{64})/)[1];

function confirmPost(token, ip = nextIp(), env = ON()) {
  return run(postConfirm, new Request(SITE + '/api/newsletter/confirm', {
    method: 'POST', body: new URLSearchParams({ token }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
  }), env);
}

async function signed(body, { id = 'msg_' + Math.random().toString(16).slice(2), timestamp = Math.floor(Date.now() / 1000), secret = SECRET_BYTES, headers = {} } = {}) {
  const raw = JSON.stringify(body);
  const sig = await svixSignature(secret, id, String(timestamp), raw);
  return new Request(SITE + '/api/webhooks/resend', {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': `v1,${sig}`, ...headers },
  });
}
const unsubscribedEvent = (email = 'fictional.reader@example.invalid', unsubscribed = true, type = 'contact.updated') => ({
  type, created_at: '2026-12-10T15:00:00.000Z',
  data: { id: 'contact-fictional', segment_ids: [SEGMENT], email, first_name: 'Fictional', unsubscribed, created_at: '2026-12-10T14:00:00.000Z', updated_at: '2026-12-10T15:00:00.000Z' },
});

const NEWSLETTER_ORIGIN = 'https://newsletter-test.legacy-synthetic.pages.dev';
const TEST_ADMIN = 'newsletter-admin@example.invalid';
const TEST_MAILBOX = 'newsletter-test@example.invalid';
const testSendEnv = () => ON({
  NEWSLETTER_D1_ONLY: '1', NEWSLETTER_TEST_SEND_ENABLED: '1',
  NEWSLETTER_TEST_ORIGIN: NEWSLETTER_ORIGIN, NEWSLETTER_TEST_RECIPIENT: TEST_MAILBOX,
  NEWSLETTER_PREVIEW_ALLOWLIST: TEST_MAILBOX,
});

async function signUpTestMailbox(env) {
  const response = await run(postIntake,
    jsonRequest(NEWSLETTER_ORIGIN + '/api/intake', signup({ email: TEST_MAILBOX })), env);
  assert.equal(response.status, 200);
  const token = tokenFrom(emails().at(-1));
  return run(postConfirm, new Request(NEWSLETTER_ORIGIN + '/api/newsletter/confirm', {
    method: 'POST', body: new URLSearchParams({ token }),
    headers: { 'CF-Connecting-IP': nextIp() },
  }), env);
}

function testAdmin(role = 'admin') {
  raw.exec(SCHEMA_STAFF);
  raw.prepare('INSERT INTO staff_member (email, role) VALUES (?, ?)').run(TEST_ADMIN, role);
  const data = {};
  setVerifiedAccessStaffActor(data, TEST_ADMIN, Date.now() + 60000);
  return data;
}

function testSendRequest(payload, { site = NEWSLETTER_ORIGIN, origin = site } = {}) {
  return new Request(site + '/api/staff/newsletter-test', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
}

const SCHEMA_STAFF = read('schema/0011_staff_member.sql').split('-- The people already')[0];

const QA_ORIGIN = 'https://customer-test.legacy-hub-5qo.pages.dev';
const QA_STAFF = 'newsletter-admin@customer-test.test';
const QA_SERVICE = 'newsletter-synthetic-test.access';
const QA_TEAM = 'newsletter-synthetic-test.cloudflareaccess.com';
const QA_AUD = 'b'.repeat(64);
const qaKeys = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const qaJwk = await crypto.subtle.exportKey('jwk', qaKeys.publicKey);
async function qaJwt(overrides = {}) {
  const b64 = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  const header = b64({ alg: 'RS256', kid: 'newsletter-fixture-key' });
  const claims = b64({ iss: 'https://' + QA_TEAM, aud: QA_AUD, sub: '', common_name: QA_SERVICE,
    exp: Math.floor(Date.now() / 1000) + 120, ...overrides });
  const input = header + '.' + claims;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', qaKeys.privateKey, new TextEncoder().encode(input));
  return input + '.' + Buffer.from(signature).toString('base64url');
}

function syntheticQaFixture() {
  raw.exec(SCHEMA_STAFF);
  raw.prepare("INSERT INTO staff_member (email, role) VALUES (?, 'admin')").run(QA_STAFF);
  fetchReply = url => {
    assert.equal(url, 'https://' + QA_TEAM + '/cdn-cgi/access/certs');
    return new Response(JSON.stringify({ keys: [{ ...qaJwk, kid: 'newsletter-fixture-key' }] }));
  };
  return {
    LEGACY_DB: db, ENVIRONMENT: 'preview', CF_ACCESS_TEAM_DOMAIN: QA_TEAM, CF_ACCESS_AUD: QA_AUD,
    NEWSLETTER_CUSTOMER_TEST_QA_ENABLED: '1', NEWSLETTER_CUSTOMER_TEST_QA_STAFF_EMAIL: QA_STAFF,
    NEWSLETTER_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME: QA_SERVICE,
    NEWSLETTER_CUSTOMER_TEST_QA_RUN_ID: crypto.randomUUID(),
    NEWSLETTER_CUSTOMER_TEST_QA_EXPIRES_AT: new Date(Date.now() + 60000).toISOString(),
  };
}

function callSyntheticQa(env, token, options = {}) {
  const { path = NEWSLETTER_QA_PATH, origin = QA_ORIGIN, originHeader = origin, body } = options;
  const request = new Request(origin + path, {
    method: 'POST', body, duplex: 'half',
    headers: { Origin: originHeader, 'Sec-Fetch-Site': 'same-origin', 'Cf-Access-Jwt-Assertion': token },
  });
  const data = {};
  return middleware({ request, env, data, next: () => path === NEWSLETTER_QA_PATH
    ? postSyntheticQa({ request, env, data }) : new Response('other handler reached') });
}

test('signed Newsletter QA captures two messages, verifies unsubscribe refusal, and cleans only its synthetic fixture', async () => {
  const env = syntheticQaFixture();
  Object.defineProperty(env, 'EMAIL_API_KEY', { get() { throw new Error('QA opened the outbound key'); } });
  raw.prepare(`INSERT INTO email_subscriber_pending
    (id,email,source,external_ref,consent_text,confirm_token_hash,expires_at,last_sent_at)
    VALUES ('unrelated-pending','unrelated@example.invalid','fixture','outside','fixture consent',?,'2020-01-01','2020-01-01')`)
    .run('a'.repeat(64));
  const token = await qaJwt();
  const response = await callSyntheticQa(env, token, {
    body: new ReadableStream({ start(controller) { controller.close(); } }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true, confirmation: 'captured', test_send: 'captured', post_unsubscribe: 'refused', fixture: 'removed',
  });
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(count('email_subscriber'), 0);
  assert.deepEqual(rows('email_subscriber_pending').map(row => row.id), ['unrelated-pending']);
  const audit = raw.prepare('SELECT action, after_json FROM audit_log ORDER BY id').all();
  assert.deepEqual(audit.map(row => row.action), [
    'newsletter.qa_attempt', 'newsletter.pending', 'newsletter.qa_confirm_capture',
    'newsletter.confirm', 'newsletter.qa_test_attempt', 'newsletter.qa_test_capture', 'newsletter.unsubscribe',
  ]);
  assert.doesNotMatch(JSON.stringify(audit), /provider_accepted|token|@customer-test\.test/);
  assert.equal((await callSyntheticQa(env, token)).status, 409);
  assert.equal(emails().length, 0);
  assert.equal(contactCalls().length, 0);
});

test('Newsletter QA refuses production, malformed auth, unentitled admins and use of the service identity on other routes', async () => {
  const env = syntheticQaFixture();
  const token = await qaJwt();
  assert.equal((await callSyntheticQa({ ...env, ENVIRONMENT: 'production' }, token)).status, 404);
  assert.equal((await callSyntheticQa(env, token, { origin: SITE })).status, 404);
  assert.equal((await callSyntheticQa(env, token, { path: '/api/intake' })).status, 403);
  assert.equal((await callSyntheticQa(env, token, { path: '/api/staff/newsletter-test' })).status, 403);
  assert.equal((await callSyntheticQa({ ...env, NEWSLETTER_CUSTOMER_TEST_QA_ENABLED: '0' }, token,
    { path: '/api/intake' })).status, 403);
  assert.equal((await callSyntheticQa(env, 'invalid-jwt')).status, 403);
  assert.equal((await callSyntheticQa(env, await qaJwt({ email: QA_STAFF }))).status, 403);
  assert.equal((await callSyntheticQa(env, await qaJwt({ sub: 'wrong-subject' }))).status, 403);
  assert.equal((await callSyntheticQa(env, token, { originHeader: SITE })).status, 403);
  assert.equal((await callSyntheticQa(env, token, { body: '{}' })).status, 403);
  raw.prepare("UPDATE staff_member SET role = 'staff' WHERE email=?").run(QA_STAFF);
  assert.equal((await callSyntheticQa(env, token)).status, 403);
  assert.equal(count('audit_log'), 0);
  assert.equal(emails().length, 0);
});

test('Newsletter QA cleans a partial pending signup after an injected database failure', async () => {
  const env = syntheticQaFixture();
  raw.exec(`CREATE TRIGGER fail_qa_confirmation BEFORE INSERT ON email_subscriber
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  const token = await qaJwt();
  const result = await callSyntheticQa(env, token);
  assert.equal(result.status, 503);
  assert.deepEqual(await result.json(), { ok: false, error: 'qa_unconfirmed' });
  assert.equal(count('email_subscriber_pending'), 0);
  assert.equal(count('email_subscriber'), 0);
  assert.equal((await callSyntheticQa(env, token)).status, 409);
  assert.equal(emails().length, 0);
});

test('D1-only opt-in uses only the sending credential and scopes preview enrollment to one exact host and address', async () => {
  const env = testSendEnv();
  const wrongSite = await join(signup({ email: TEST_MAILBOX }), env);
  assert.deepEqual(await wrongSite.json(), ACCEPTED);
  const wrongAddress = await run(postIntake, jsonRequest(NEWSLETTER_ORIGIN + '/api/intake', signup()), env);
  assert.deepEqual(await wrongAddress.json(), ACCEPTED);
  assert.equal(count('email_subscriber_pending'), 0);
  assert.equal(calls.length, 0);
  assert.equal((await signUpTestMailbox(env)).status, 200);
  assert.equal(count('email_subscriber'), 1);
  assert.equal(count('email_subscriber_pending'), 0);
  assert.equal(contactCalls().length, 0);
  assert.equal(emails().length, 1);
  assert.equal(emails()[0].headers.authorization, 'Bearer re_fake_sending_key');
  assert.equal((await postWebhook({ request: await signed(unsubscribedEvent()), env })).status, 404);
});

test('admin test send requires a confirmed D1 recipient, escapes content and claims each request once', async () => {
  const env = testSendEnv();
  const data = testAdmin();
  const payload = { request_id: crypto.randomUUID(), subject: 'Friday update', text: '<script>test</script>\nNext line' };
  const send = (payload, options) => postStaff({ request: testSendRequest(payload, options), env, data });
  assert.equal((await send(payload)).status, 409);
  assert.equal(emails().length, 0);
  assert.equal((await signUpTestMailbox(env)).status, 200);
  assert.equal((await send({ ...payload, to: 'other@example.invalid' })).status, 400);
  assert.equal((await send(payload, { origin: SITE })).status, 403);
  const results = await Promise.all([send(payload), send(payload)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const mail = emails().at(-1);
  assert.equal(emails().length, 2);
  assert.deepEqual(mail.body.to, [TEST_MAILBOX]);
  assert.equal(mail.body.subject, '[TEST] Friday update');
  assert.match(mail.body.html, /&lt;script&gt;test&lt;\/script&gt;<br>Next line/);
  assert.match(mail.body.headers['List-Unsubscribe'], /^<https:\/\/.*\/unsubscribe\.html\?token=[0-9a-f]{32}>$/);
  assert.equal(mail.headers['Idempotency-Key'], 'legacy-newsletter-test/' + payload.request_id);
  assert.equal((await send({ ...payload, request_id: crypto.randomUUID() })).status, 409);
  await run(postUnsubscribe, jsonRequest(NEWSLETTER_ORIGIN + '/api/unsubscribe', {
    token: rows('email_subscriber')[0].unsubscribe_token,
  }), env);
  assert.equal((await send({ ...payload, request_id: crypto.randomUUID() })).status, 409);
  assert.equal(contactCalls().length, 0);
  assert.equal(emails().length, 2);
  const audit = raw.prepare("SELECT * FROM audit_log WHERE entity = 'newsletter_test' ORDER BY id").all();
  assert.deepEqual(audit.map(row => row.action), ['newsletter.test_attempt', 'newsletter.test_accepted']);
  assert.doesNotMatch(JSON.stringify(audit), /Friday update|<script>|newsletter-test@example/);
});

test('newsletter test route fails closed for wrong origin, production, domains and ordinary Staff', async () => {
  const env = testSendEnv();
  const data = testAdmin('staff');
  const get = (settings, origin = NEWSLETTER_ORIGIN, requestData = data) => getStaff({
    request: new Request(origin + '/api/staff/newsletter-test'), env: settings, data: requestData,
  });
  assert.equal((await get(env)).status, 403);
  assert.equal((await get(env, NEWSLETTER_ORIGIN, {})).status, 403);
  assert.equal((await get({ ...env, ENVIRONMENT: 'production' })).status, 404);
  assert.equal((await get({ ...env, NEWSLETTER_PREVIEW_ALLOWLIST: '@example.invalid' })).status, 404);
  assert.equal((await get(env, SITE)).status, 404);
  assert.equal((await get({ ...env, NEWSLETTER_TEST_SEND_ENABLED: '0' })).status, 404);
  assert.equal(calls.length, 0);
});

test('newsletter test send accepts a full-size non-ASCII draft and still bounds the request', async () => {
  const env = testSendEnv();
  const data = testAdmin();
  assert.equal((await signUpTestMailbox(env)).status, 200);
  const payload = { request_id: crypto.randomUUID(), subject: '近況', text: '介'.repeat(4000) };
  const send = body => postStaff({ request: testSendRequest(body), env, data });
  assert.ok(new TextEncoder().encode(JSON.stringify(payload)).length > 8192);
  assert.equal((await send({ ...payload, text: payload.text + '介' })).status, 400);
  const oversized = new Request(NEWSLETTER_ORIGIN + '/api/staff/newsletter-test', {
    method: 'POST', headers: { Origin: NEWSLETTER_ORIGIN, 'Content-Type': 'application/json' },
    body: ' '.repeat(25 * 1024) + JSON.stringify(payload),
  });
  assert.equal((await postStaff({ request: oversized, env, data })).status, 400);
  assert.equal(emails().length, 1);
  assert.equal((await send(payload)).status, 200);
  assert.ok(emails().at(-1).body.text.startsWith(payload.text + '\n'));
});
const hook = (request, env = ON()) => postWebhook({ request, env });

async function joinAndConfirm(email = 'fictional.reader@example.invalid') {
  await join(signup({ email }));
  const token = tokenFrom(emails().at(-1));
  const res = await confirmPost(token);
  assert.equal(res.status, 200);
  return token;
}

// Everything secret or personal that must never reach audit_log.
async function assertAuditClean(extra = []) {
  const audit = JSON.stringify(raw.prepare('SELECT * FROM audit_log').all());
  assert.equal(/example\.invalid/i.test(audit), false, 'audit names ids, never addresses');
  for (const call of emails()) {
    const token = tokenFrom(call);
    assert.equal(audit.includes(token), false, 'confirm token never audited');
    assert.equal(audit.includes(await hashConfirmToken(token)), false, 'confirm token hash never audited');
  }
  for (const { unsubscribe_token } of rows('email_subscriber')) assert.equal(audit.includes(unsubscribe_token), false);
  for (const value of ['re_fake_sending_key', 're_fake_contacts_key', WEBHOOK_SECRET, ...extra]) assert.equal(audit.includes(value), false);
}

// ---------- Migration ----------

test('candidate 0023 is additive: email_subscriber and its CHECK are untouched; re-applying is harmless', () => {
  const fresh = new DatabaseSync(':memory:');
  fresh.exec(SCHEMA_1);
  fresh.exec(SCHEMA_20);
  const before = fresh.prepare(`SELECT sql FROM sqlite_master WHERE name = 'email_subscriber'`).get().sql;
  fresh.exec(SCHEMA_23);
  fresh.exec(SCHEMA_23);
  assert.equal(fresh.prepare(`SELECT sql FROM sqlite_master WHERE name = 'email_subscriber'`).get().sql, before);
  assert.doesNotMatch(SCHEMA_23, /\b(DROP|ALTER)\b/i);
  assert.doesNotMatch(SCHEMA_23.replace(/--.*$/gm, ''), /email_subscriber\s*\(/, 'no statement targets email_subscriber itself');
  const cols = Object.fromEntries(fresh.prepare('PRAGMA table_info(email_subscriber_pending)').all().map((c) => [c.name, c]));
  for (const name of ['id', 'email', 'first_name', 'source', 'external_ref', 'consent_text', 'confirm_token_hash', 'expires_at', 'last_sent_at', 'send_count', 'created_at', 'updated_at']) {
    assert.ok(cols[name], `column ${name}`);
  }
  assert.equal('confirm_token' in cols, false, 'only a hash is stored');
  const insert = fresh.prepare(`INSERT INTO email_subscriber_pending (id, email, source, external_ref, consent_text, confirm_token_hash, expires_at, last_sent_at) VALUES (?, ?, 's', ?, 'c', ?, '2026-12-12 00:00:00', '2026-12-10 00:00:00')`);
  insert.run('pend_1', 'a@example.invalid', 'r1', 'a'.repeat(64));
  assert.throws(() => insert.run('pend_2', 'a@example.invalid', 'r2', 'b'.repeat(64)), /UNIQUE/);
  assert.throws(() => insert.run('pend_3', 'c@example.invalid', 'r3', 'a'.repeat(64)), /UNIQUE/);
  assert.throws(() => insert.run('pend_4', 'd@example.invalid', 'r1', 'd'.repeat(64)), /UNIQUE/);
  // It is a candidate: the active migration catalog does not pick it up.
  assert.equal(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8').includes('candidates'), false);
});

// ---------- Flag off: phase 1 exactly ----------

test('flag off (unset or 0): sign-up is phase 1 exactly, needs no pending table and makes no outside call', async () => {
  const phase1 = new DatabaseSync(':memory:');
  phase1.exec(SCHEMA_1);
  phase1.exec(SCHEMA_20); // candidate 0023 NOT applied
  db = d1(phase1);
  for (const flag of [undefined, '0', '', 'false', 'yes']) {
    const env = OFF(flag === undefined ? {} : { NEWSLETTER_DOUBLE_OPTIN: flag });
    assert.equal(isDoubleOptInEnabled(env), false);
    const email = `off.${flag ?? 'unset'}@example.invalid`;
    const res = await join(signup({ email }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(phase1.prepare(`SELECT status FROM email_subscriber WHERE email = ?`).get(email).status, 'subscribed', 'subscribed immediately');
  }
  assert.equal(calls.length, 0, 'no confirmation email, no Resend contact call');
  // Requests without a URL (as older intake tests send) still work with the flag off.
  const bare = await postIntake({ request: { headers: { get: () => '198.51.100.40' }, json: async () => signup({ email: 'bare@example.invalid' }) }, env: OFF() });
  assert.equal(bare.status, 200);
});

test('flag off: confirm and webhook endpoints answer 404; unsubscribe makes no Resend call', async () => {
  assert.equal((await getConfirm({ request: new Request(SITE + '/api/newsletter/confirm?token=' + 'a'.repeat(64)), env: OFF() })).status, 404);
  assert.equal((await confirmPost('a'.repeat(64), nextIp(), OFF())).status, 404);
  assert.equal((await hook(await signed(unsubscribedEvent()), OFF())).status, 404);
  await handleIntake(db, signup());
  const { unsubscribe_token: token } = rows('email_subscriber')[0];
  const res = await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token }), OFF());
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(rows('email_subscriber')[0].status, 'unsubscribed');
  assert.equal(calls.length, 0);
  assert.equal(count('email_subscriber_pending'), 0);
});

// ---------- Pending -> confirm -> subscribed ----------

test('flag on: sign-up waits as pending, the email carries a one-time link, and confirming subscribes', async () => {
  const res = await join(signup({ email: '  Fictional.Reader@Example.INVALID ', first_name: ' Ada ' }));
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(text), ACCEPTED);
  assert.equal(count('email_subscriber'), 0, 'not on the list until confirmed');
  const [pending] = rows('email_subscriber_pending');
  assert.equal(pending.email, 'fictional.reader@example.invalid');
  assert.equal(pending.first_name, 'Ada');
  assert.equal(pending.consent_text, NEWSLETTER_CONSENT_TEXT);
  assert.match(pending.id, /^pend_[0-9a-f-]{36}$/);
  assert.equal(pending.send_count, 1);

  assert.equal(emails().length, 1);
  const mail = emails()[0];
  assert.equal(mail.body.from, EMAIL_FROM, 'existing sender');
  assert.deepEqual(mail.body.to, ['fictional.reader@example.invalid']);
  assert.equal(mail.headers.authorization, 'Bearer re_fake_sending_key', 'sends with the sending key, not the contacts key');
  const token = tokenFrom(mail);
  assert.ok(isConfirmToken(token));
  assert.equal(pending.confirm_token_hash, await hashConfirmToken(token), 'only the hash is stored');
  assert.equal(text.includes(token), false);
  assert.ok(mail.body.text.includes(`${SITE}/api/newsletter/confirm?token=${token}`));

  // Opening the link only shows a Confirm button.
  const page = await getConfirm({ request: new Request(`${SITE}/api/newsletter/confirm?token=${token}`), env: ON() });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(html, /<form method="post" action="\/api\/newsletter\/confirm">/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.equal(html.includes('example.invalid'), false, 'the page never shows the address');
  assert.equal(count('email_subscriber'), 0, 'GET changes nothing');

  const done = await confirmPost(token);
  const doneHtml = await done.text();
  assert.equal(done.status, 200);
  assert.match(doneHtml, /You are on the list/);
  assert.equal(doneHtml.includes(token) || doneHtml.includes('example.invalid'), false);
  const [sub] = rows('email_subscriber');
  assert.equal(sub.email, 'fictional.reader@example.invalid');
  assert.equal(sub.first_name, 'Ada');
  assert.equal(sub.status, 'subscribed');
  assert.equal(sub.source, 'site_form:newsletter');
  assert.equal(sub.external_ref, pending.external_ref);
  assert.equal(sub.consent_text, NEWSLETTER_CONSENT_TEXT);
  assert.match(sub.unsubscribe_token, /^[0-9a-f]{32}$/);
  assert.equal(count('email_subscriber_pending'), 0);

  // Resend: contact created/updated subscribed, then added to the configured segment.
  const contacts = contactCalls();
  assert.deepEqual(contacts.map((c) => [c.method, c.url]), [
    ['POST', 'https://api.resend.com/contacts'],
    ['POST', `https://api.resend.com/contacts/fictional.reader%40example.invalid/segments/${SEGMENT}`],
  ]);
  assert.deepEqual(contacts[0].body, { email: 'fictional.reader@example.invalid', unsubscribed: false, first_name: 'Ada' });
  assert.equal(contacts[0].headers.authorization, 'Bearer re_fake_contacts_key');

  const audit = raw.prepare(`SELECT actor, action, entity, entity_id FROM audit_log WHERE entity != 'request_limit' ORDER BY id`).all();
  assert.deepEqual(audit.map((a) => a.action), ['newsletter.pending', 'newsletter.confirm_emailed', 'newsletter.confirm']);
  assert.equal(audit[0].entity_id, pending.id);
  assert.equal(audit[2].entity_id, sub.id);
  await assertAuditClean();
});

test('a confirm link works once; a used, expired, unknown or malformed link gets the same page', async () => {
  const token = await joinAndConfirm();
  const audits = count('audit_log');
  const again = await confirmPost(token);
  const againHtml = await again.text();
  assert.equal(again.status, 400);
  assert.match(againHtml, /expired or was already used/);
  assert.equal(rows('email_subscriber').length, 1);
  for (const other of [newConfirmToken(), 'A'.repeat(64), 'abc', '']) {
    const res = await confirmPost(other);
    assert.equal(res.status, 400);
    assert.equal(await res.text(), againHtml, 'indistinguishable');
  }
  assert.equal(count('audit_log') - audits, 5, 'only the per-IP request-limit rows were added');

  // Expired: 48 hours after the email the link no longer works and nothing is subscribed.
  await join(signup({ email: 'late.reader@example.invalid' }));
  const late = tokenFrom(emails().at(-1));
  const expiredAt = Date.now() + (CONFIRM_TTL_HOURS * 3600 + 1) * 1000;
  assert.deepEqual(await confirmPendingSubscriber(db, late, { now: expiredAt }), { status: 'invalid' });
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM email_subscriber WHERE email = 'late.reader@example.invalid'`).get().n, 0);
  const lateRows = () => raw.prepare(`SELECT COUNT(*) AS n FROM email_subscriber_pending WHERE email = 'late.reader@example.invalid'`).get().n;
  // Another address signing up just after expiry leaves it for the bounded purge (within 7 days).
  await handleNewsletterDoubleOptIn(db, signup({ email: 'someone.else@example.invalid' }), { env: ON(), origin: SITE, now: expiredAt });
  assert.equal(lateRows(), 1);
  // The same address signing up again starts fresh with a new link that works.
  await handleNewsletterDoubleOptIn(db, signup({ email: 'late.reader@example.invalid' }), { env: ON(), origin: SITE, now: expiredAt });
  const fresh = tokenFrom(emails().at(-1));
  assert.notEqual(fresh, late);
  assert.equal((await confirmPendingSubscriber(db, fresh, { now: expiredAt })).status, 'confirmed');
  assert.equal(lateRows(), 0);
});

// ---------- SEC2 condition 1: non-production recipient allowlist ----------

test('allowlist: exact addresses and exact @domains only; no subdomain, suffix or look-alike matches', () => {
  const env = (list, ENVIRONMENT = 'preview') => ({ ENVIRONMENT, NEWSLETTER_PREVIEW_ALLOWLIST: list });
  const staging = env(' @EmpyreanConsulting.com , qa.inbox@example.org, example.net, @, bogus, @bad_domain, a@b@c.org ');
  assert.deepEqual(previewAllowlist(staging), ['@empyreanconsulting.com', 'qa.inbox@example.org']);
  const allowed = (email, e = staging) => isConfirmRecipientAllowed(e, email);
  assert.equal(allowed('someone@empyreanconsulting.com'), true);
  assert.equal(allowed('  Someone@EmpyreanConsulting.COM '), true, 'normalized before matching');
  assert.equal(allowed('qa.inbox@example.org'), true);
  for (const email of [
    'x@evil-empyreanconsulting.com', 'x@sub.empyreanconsulting.com', 'x@empyreanconsulting.com.evil.net',
    'x@empyreanconsulting.co', 'empyreanconsulting.com@evil.net', 'x@evil.net', 'other@example.org',
    'qa.inbox@example.org.evil.net', 'qa.inbox@sub.example.org', 'xqa.inbox@example.org', 'x@example.net',
    'a@b@empyreanconsulting.com', '', '@empyreanconsulting.com',
  ]) assert.equal(allowed(email), false, email);
  // Fail closed: empty or unset list sends nothing outside production, including an unset ENVIRONMENT.
  for (const e of [env(''), env(undefined), env(' , '), env('bogus'), env('@example.invalid', undefined), env('@example.invalid', 'development')]) {
    assert.equal(isConfirmRecipientAllowed(e, 'reader@example.org'), false);
  }
  // Production is unchanged by the allowlist.
  assert.equal(isConfirmRecipientAllowed(env('', 'production'), 'anyone@example.org'), true);
  assert.equal(isConfirmRecipientAllowed(env('@example.invalid', undefined), 'reader@example.invalid'), true, 'unset ENVIRONMENT still honors the list');
});

test('staging sends only to allowlisted recipients; others get the same answer, no send and an id-only audit', async () => {
  const env = ON({ NEWSLETTER_PREVIEW_ALLOWLIST: 'qa.reader@example.invalid, @qa.example.invalid' });
  const answers = [];
  for (const email of ['qa.reader@example.invalid', 'someone@qa.example.invalid', 'stranger@example.invalid',
    'x@sub.qa.example.invalid', 'x@evil-qa.example.invalid']) {
    const res = await join(signup({ email }), env);
    answers.push([res.status, await res.text()]);
  }
  assert.equal(new Set(answers.map(JSON.stringify)).size, 1, 'identical generic answer');
  assert.deepEqual(answers[0], [200, '{"ok":true,"confirm":true}']);
  assert.deepEqual(emails().map((c) => c.body.to[0]), ['qa.reader@example.invalid', 'someone@qa.example.invalid']);
  const suppressed = raw.prepare(`SELECT entity, entity_id, after_json FROM audit_log WHERE action = 'newsletter.confirm_suppressed' ORDER BY id`).all();
  const pendingIds = Object.fromEntries(rows('email_subscriber_pending').map((r) => [r.email, r.id]));
  assert.deepEqual(suppressed.map((a) => a.entity_id),
    ['stranger@example.invalid', 'x@sub.qa.example.invalid', 'x@evil-qa.example.invalid'].map((e) => pendingIds[e]));
  assert.ok(suppressed.every((a) => a.entity === 'email_subscriber_pending'));
  assert.deepEqual(JSON.parse(suppressed[0].after_json), { reason: 'not_allowlisted', environment: 'preview' });
  await assertAuditClean();

  // Empty list: nothing is sent at all.
  calls.length = 0;
  for (const list of ['', undefined]) {
    const res = await join(signup({ email: `empty.${list ?? 'unset'}@example.invalid` }), ON({ NEWSLETTER_PREVIEW_ALLOWLIST: list }));
    assert.deepEqual(await res.json(), ACCEPTED);
  }
  assert.equal(calls.length, 0);
});

test('production ignores the allowlist (behaviour unchanged; production has its own review)', async () => {
  const res = await join(signup({ email: 'anyone@example.invalid' }), ON({ ENVIRONMENT: 'production', PREVIEW_MAIL_ENABLED: undefined, NEWSLETTER_PREVIEW_ALLOWLIST: undefined }));
  assert.deepEqual(await res.json(), ACCEPTED);
  assert.deepEqual(emails().map((c) => c.body.to[0]), ['anyone@example.invalid']);
});

// ---------- SEC2 condition 3: bounded pending-row purge ----------

function seedPending(id, expiresAt) {
  raw.prepare(`INSERT INTO email_subscriber_pending (id, email, source, external_ref, consent_text, confirm_token_hash, expires_at, last_sent_at)
    VALUES (?, ?, 'seed', ?, 'c', ?, ?, '2026-01-01 00:00:00')`).run(id, `${id}@example.invalid`, id, id.padEnd(64, '0'), expiresAt);
}
const sqlAt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const DAY = 24 * 3600 * 1000;

test('purge removes only pending rows more than 7 days past expiry, on every sign-up and confirm request', async () => {
  const now = Date.now();
  const seed = () => {
    raw.exec('DELETE FROM email_subscriber_pending');
    seedPending('past_bound', sqlAt(now - 8 * DAY));
    seedPending('just_past_bound', sqlAt(now - PENDING_RETENTION_DAYS * DAY - 60 * 1000));
    seedPending('inside_bound', sqlAt(now - PENDING_RETENTION_DAYS * DAY + 3600 * 1000));
    seedPending('just_expired', sqlAt(now - DAY));
    seedPending('live', sqlAt(now + DAY));
  };
  const left = () => rows('email_subscriber_pending').map((r) => r.id).filter((id) => !id.startsWith('pend_')).sort();
  const kept = ['inside_bound', 'just_expired', 'live'];

  seed();
  await join(signup({ email: 'new.reader@example.invalid' }));
  assert.deepEqual(left(), kept, 'sign-up');
  seed();
  await join(signup({ email: 'already@example.invalid', external_ref: 'x' }), OFF()); // flag off: no sweep
  await join(signup({ email: 'already@example.invalid' }));                            // existing address: still sweeps
  assert.deepEqual(left(), kept, 'sign-up for an existing address');
  seed();
  assert.equal((await confirmPost('not-a-token')).status, 400);
  assert.deepEqual(left(), kept, 'confirm request, even with a bad token');
  // Purged rows leave no audit (they never held consent) and the audit stays address-free.
  await assertAuditClean();
});

test('purge is bounded per request and drains a backlog over successive requests', async () => {
  const now = Date.now();
  for (let i = 0; i < PURGE_BATCH + 50; i++) seedPending(`stale_${String(i).padStart(3, '0')}`, sqlAt(now - 30 * DAY));
  assert.equal(await purgeStalePending(db, now), PURGE_BATCH);
  assert.equal(count('email_subscriber_pending'), 50);
  assert.equal(await purgeStalePending(db, now), 50);
  assert.equal(await purgeStalePending(db, now), 0);
});

test('two clicks at once on the same link subscribe once and audit once', async () => {
  await join(signup());
  const token = tokenFrom(emails()[0]);
  const [a, b] = await Promise.all([confirmPendingSubscriber(db, token), confirmPendingSubscriber(db, token)]);
  assert.deepEqual([a.status, b.status].sort(), ['confirmed', 'invalid']);
  assert.equal(rows('email_subscriber').length, 1);
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'newsletter.confirm'`).get().n, 1);
});

// ---------- No enumeration, no overwrite ----------

test('new, pending, subscribed and unsubscribed addresses all get the same answer; existing rows get no email', async () => {
  await handleIntake(db, signup({ email: 'already.on@example.invalid', first_name: 'Original' }));
  await handleIntake(db, signup({ email: 'left.before@example.invalid', first_name: 'Leaver' }));
  const leaver = rows('email_subscriber').find((r) => r.email === 'left.before@example.invalid');
  await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token: leaver.unsubscribe_token }), OFF());
  const before = rows('email_subscriber');
  await join(signup({ email: 'waiting@example.invalid' }));
  const mailsBefore = emails().length;

  const answers = [];
  for (const email of ['brand.new@example.invalid', 'waiting@example.invalid', 'already.on@example.invalid', 'LEFT.before@example.invalid']) {
    const res = await join(signup({ email, first_name: 'Stranger' }));
    answers.push([res.status, await res.text()]);
  }
  assert.deepEqual(new Set(answers.map(JSON.stringify)).size, 1, 'one identical answer for every case');
  assert.deepEqual(answers[0], [200, '{"ok":true,"confirm":true}']);
  assert.deepEqual(rows('email_subscriber'), before, 'existing rows, including the unsubscribe, are untouched');
  assert.equal(emails().length, mailsBefore + 1, 'only the brand-new address got an email (pending is inside its re-send window)');
  assert.deepEqual(emails().at(-1).body.to, ['brand.new@example.invalid']);
  assert.equal(rows('email_subscriber_pending').find((r) => r.email === 'waiting@example.invalid').first_name, 'Fictional', 'pending name not overwritten');
});

test('sign-up email is sent after the response when the runtime offers waitUntil', async () => {
  let deferred;
  const res = await postIntake({ request: jsonRequest(SITE + '/api/intake', signup()), env: ON(), waitUntil: (p) => { deferred = p; } });
  assert.deepEqual(await res.json(), ACCEPTED);
  assert.ok(deferred, 'delivery handed to waitUntil');
  await deferred;
  assert.equal(emails().length, 1);
});

test('a pending address is re-sent at most once per window, with a fresh link, and at most MAX_SENDS times', async () => {
  const t0 = Date.parse('2026-12-10T15:00:00Z');
  const ctx = (now) => ({ env: ON(), origin: SITE, now });
  await handleNewsletterDoubleOptIn(db, signup({ external_ref: 'a' }), ctx(t0));
  const first = tokenFrom(emails()[0]);
  await handleNewsletterDoubleOptIn(db, signup({ external_ref: 'b' }), ctx(t0 + 60 * 1000));
  assert.equal(emails().length, 1, 'inside the window: no second email');
  const later = t0 + (RESEND_WINDOW_MINUTES + 1) * 60 * 1000;
  const res = await handleNewsletterDoubleOptIn(db, signup({ external_ref: 'c', first_name: 'Other' }), ctx(later));
  assert.deepEqual(res.body, ACCEPTED);
  assert.equal(emails().length, 2);
  const second = tokenFrom(emails()[1]);
  assert.notEqual(second, first);
  assert.match(emails()[1].body.text, /^Hi Fictional,/, 'the original name is kept');
  assert.deepEqual(await confirmPendingSubscriber(db, first, { now: later }), { status: 'invalid' }, 'old link stops working');
  let now = later;
  for (let i = 0; i < 10; i++) {
    now += (RESEND_WINDOW_MINUTES + 1) * 60 * 1000;
    await handleNewsletterDoubleOptIn(db, signup({ external_ref: `r${i}` }), ctx(now));
  }
  assert.equal(emails().length, MAX_SENDS, 'capped');
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'newsletter.confirm_resent'`).get().n, MAX_SENDS - 1);
  assert.equal((await confirmPendingSubscriber(db, tokenFrom(emails().at(-1)), { now })).status, 'confirmed');
  await assertAuditClean();
});

test('a replay of the same form submission reports duplicate and sends nothing more', async () => {
  const body = signup({ external_ref: 'same-session' });
  await join(body);
  const res = await join({ ...body });
  assert.deepEqual(await res.json(), { ...ACCEPTED, duplicate: true });
  assert.equal(emails().length, 1);
});

test('confirm is rate limited per client address', async () => {
  let last;
  for (let i = 0; i < 21; i++) last = await confirmPost(newConfirmToken(), '203.0.113.88');
  assert.equal(last.status, 429);
});

test('staging without the preview mail opt-in sends nothing but still answers the same', async () => {
  const env = ON({ PREVIEW_MAIL_ENABLED: undefined });
  const res = await join(signup(), env);
  assert.deepEqual(await res.json(), ACCEPTED);
  assert.equal(emails().length, 0, 'canSendEmail gating is unchanged');
  assert.equal(count('email_subscriber_pending'), 1);
  const audit = raw.prepare(`SELECT after_json FROM audit_log WHERE action = 'newsletter.confirm_email_failed'`).get();
  assert.deepEqual(JSON.parse(audit.after_json), { provider_status: 0, reason: 'email_not_configured' });
  // Development never sends and never syncs contacts.
  assert.equal(isContactSyncReady(ON({ ENVIRONMENT: 'development' })), false);
});

test('pending sign-ups never appear in the staff list or export', async () => {
  await join(signup({ email: 'waiting@example.invalid' }));
  const staffGet = (path) => getStaff({ request: new Request(SITE + path), env: { LEGACY_DB: db } });
  const list = await (await staffGet('/api/staff/subscribers')).json();
  assert.deepEqual(list.counts, { subscribed: 0, unsubscribed: 0, total: 0 });
  const csv = await (await staffGet('/api/staff/subscribers.csv')).text();
  assert.equal(csv.includes('waiting@example.invalid'), false);
});

// ---------- Confirmation email ----------

test('confirmation email is plain and short, from Legacy, with the one footer address constant', () => {
  assert.equal(NEWSLETTER_FOOTER_ADDRESS, 'PO Box 250403, Milwaukee, WI 53225');
  assert.equal(NEWSLETTER_ORGANIZATION_NAME, 'Legacy Home & Respite Care Foundation');
  const link = `${SITE}/api/newsletter/confirm?token=${'c'.repeat(64)}`;
  const mail = confirmationEmail(link, '<Ada>');
  assert.match(mail.subject, /confirm/i);
  assert.ok(mail.text.includes(link));
  assert.ok(mail.text.includes(NEWSLETTER_ORGANIZATION_NAME));
  assert.ok(mail.text.includes(NEWSLETTER_FOOTER_ADDRESS));
  assert.match(mail.text, /expires in 48 hours/);
  assert.match(mail.text, /ignore this email/);
  assert.ok(mail.html.includes('Legacy Home &amp; Respite Care Foundation'));
  assert.ok(mail.html.includes(NEWSLETTER_FOOTER_ADDRESS));
  assert.ok(mail.html.includes('&lt;Ada&gt;'), 'name is escaped in HTML');
  assert.equal(confirmationEmail(link).text.startsWith('Hello,'), true);
  assert.ok(mail.text.length < 700, 'short');
});

// ---------- Site unsubscribe -> Resend ----------

test('site unsubscribe marks the Resend contact unsubscribed once; a repeat calls nothing', async () => {
  await joinAndConfirm();
  calls.length = 0;
  const { unsubscribe_token: token } = rows('email_subscriber')[0];
  const res = await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token }), ON());
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.body]), [
    ['PATCH', 'https://api.resend.com/contacts/fictional.reader%40example.invalid', { unsubscribed: true }],
  ]);
  await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token }), ON());
  await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token: 'f'.repeat(32) }), ON());
  assert.equal(calls.length, 1, 'repeat and unknown tokens make no call');
});

test('Resend failures never reach the user and are logged without addresses, keys or tokens', async () => {
  fetchReply = () => { throw new Error('network down for fictional.reader@example.invalid'); };
  const res = await join(signup());
  assert.deepEqual(await res.json(), ACCEPTED);
  fetchReply = (url) => (url.endsWith('/emails') ? { ok: true, status: 200 } : { ok: false, status: 500 });
  await join(signup({ email: 'second@example.invalid' }));
  const token = tokenFrom(emails().at(-1));
  const done = await confirmPost(token);
  assert.equal(done.status, 200, 'confirm still succeeds');
  const { unsubscribe_token } = rows('email_subscriber')[0];
  const unsub = await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token: unsubscribe_token }), ON());
  assert.deepEqual(await unsub.json(), { ok: true });
  assert.ok(errors.some((e) => /contact_upsert 500/.test(e)));
  assert.ok(errors.some((e) => /contact_unsubscribe 500/.test(e)));
  const logged = errors.join('\n');
  for (const secret of ['example.invalid', token, unsubscribe_token, 're_fake', WEBHOOK_SECRET]) assert.equal(logged.includes(secret), false);
});

test('contact sync: an existing contact is updated instead; 404 on unsubscribe is fine; no key means no call', async () => {
  const seen = [];
  const fake = (replies) => async (url, init) => { seen.push([init.method, url]); return replies.shift(); };
  const ok = await syncConfirmedContact(ON(), { email: 'x@example.invalid' }, fake([{ ok: false, status: 409 }, { ok: true, status: 200 }, { ok: true, status: 200 }]));
  assert.equal(ok.ok, true);
  assert.deepEqual(seen.map(([m]) => m), ['POST', 'PATCH', 'POST']);
  seen.length = 0;
  const denied = await syncConfirmedContact(ON(), { email: 'x@example.invalid' }, fake([{ ok: false, status: 401 }]));
  assert.deepEqual(denied, { ok: false, step: 'contact_upsert', status: 401 });
  assert.equal(seen.length, 1, 'a rejected key is not retried as an update');
  assert.equal((await syncUnsubscribedContact(ON(), 'x@example.invalid', fake([{ ok: false, status: 404 }]))).ok, true);
  for (const env of [ON({ NEWSLETTER_RESEND_API_KEY: '' }), ON({ NEWSLETTER_SEGMENT_ID: ' ' }), OFF()]) {
    seen.length = 0;
    assert.equal((await syncConfirmedContact(env, { email: 'x@example.invalid' }, fake([]))).step, 'not_configured');
    assert.equal(seen.length, 0);
  }
});

// ---------- Resend webhook ----------

test('webhook: a signed unsubscribe event unsubscribes the site row with an id-only audit', async () => {
  await joinAndConfirm();
  const { id } = rows('email_subscriber')[0];
  calls.length = 0;
  const res = await hook(await signed(unsubscribedEvent('Fictional.Reader@example.invalid'), { id: 'msg_fictional_1' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const row = rows('email_subscriber')[0];
  assert.equal(row.status, 'unsubscribed');
  assert.ok(row.unsubscribed_at);
  assert.equal(calls.length, 0, 'no call back to Resend');
  const audit = raw.prepare(`SELECT actor, entity_id, before_json, after_json FROM audit_log WHERE action = 'newsletter.unsubscribe'`).all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor, 'resend_webhook');
  assert.equal(audit[0].entity_id, id);
  assert.deepEqual(JSON.parse(audit[0].after_json), { status: 'unsubscribed', via: 'resend' });
  await assertAuditClean();
});

test('webhook: unsigned, wrongly signed, tampered, stale or wrong-secret requests are refused and change nothing', async () => {
  await joinAndConfirm();
  const before = JSON.stringify(rows('email_subscriber'));
  const audits = count('audit_log');
  const body = unsubscribedEvent();
  const good = await signed(body);
  const cases = [
    new Request(SITE + '/api/webhooks/resend', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    await signed(body, { headers: { 'svix-signature': 'v1,' + 'A'.repeat(44) } }),
    await signed(body, { headers: { 'svix-signature': 'v2,' + (good.headers.get('svix-signature').slice(3)) } }),
    new Request(SITE + '/api/webhooks/resend', { method: 'POST', body: JSON.stringify({ ...body, type: 'contact.updated ' }), headers: Object.fromEntries(good.headers) }),
    await signed(body, { timestamp: Math.floor(Date.now() / 1000) - 10 * 60 }),
    await signed(body, { timestamp: Math.floor(Date.now() / 1000) + 10 * 60 }),
    await signed(body, { secret: new Uint8Array(24).fill(7) }),
    await signed(body, { headers: { 'svix-timestamp': 'soon' } }),
  ];
  for (const request of cases) {
    const res = await hook(request);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { ok: false, error: 'unauthorized' });
  }
  assert.equal(JSON.stringify(rows('email_subscriber')), before);
  assert.equal(count('audit_log'), audits);
  for (const secret of [undefined, '', 'whsec_', 'whsec_!!!not-base64!!!']) {
    const res = await hook(await signed(body), ON({ NEWSLETTER_WEBHOOK_SECRET: secret }));
    assert.equal(res.status, 503, 'fails closed without a usable secret');
  }
  assert.equal(rows('email_subscriber')[0].status, 'subscribed');
});

test('webhook: a replayed delivery and a second event for the same contact are idempotent', async () => {
  await joinAndConfirm();
  const first = await signed(unsubscribedEvent(), { id: 'msg_replay' });
  const replay = new Request(first.url, { method: 'POST', body: await first.clone().text(), headers: Object.fromEntries(first.headers) });
  assert.deepEqual(await (await hook(first)).json(), { ok: true });
  const unsubscribedAt = rows('email_subscriber')[0].unsubscribed_at;
  const audits = count('audit_log');
  assert.deepEqual(await (await hook(replay)).json(), { ok: true, duplicate: true });
  assert.equal(count('audit_log'), audits, 'replay writes nothing');
  const other = await hook(await signed(unsubscribedEvent(), { id: 'msg_other' }));
  assert.deepEqual(await other.json(), { ok: true });
  assert.equal(rows('email_subscriber')[0].unsubscribed_at, unsubscribedAt);
  assert.equal(raw.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'newsletter.unsubscribe'`).get().n, 1, 'one unsubscribe audit');
  // Unknown addresses get the same answer.
  assert.deepEqual(await (await hook(await signed(unsubscribedEvent('nobody@example.invalid')))).json(), { ok: true });
});

test('webhook: other events are acknowledged and ignored; a Resend re-subscribe never re-subscribes the site', async () => {
  await joinAndConfirm();
  await hook(await signed(unsubscribedEvent()));
  const before = JSON.stringify(rows('email_subscriber'));
  const audits = count('audit_log');
  for (const event of [unsubscribedEvent(undefined, false), unsubscribedEvent(undefined, true, 'contact.created'),
    unsubscribedEvent(undefined, true, 'email.delivered'), { type: 'contact.updated', data: { unsubscribed: true } }]) {
    const res = await hook(await signed(event));
    assert.deepEqual(await res.json(), { ok: true, ignored: true });
  }
  assert.equal(JSON.stringify(rows('email_subscriber')), before);
  assert.equal(count('audit_log'), audits);
  const bad = await hook(await signed('not an object'));
  assert.equal(bad.status, 400);
});

test('webhook: an unsubscribe for a pending address withdraws the pending sign-up', async () => {
  await join(signup());
  const token = tokenFrom(emails()[0]);
  const { id } = rows('email_subscriber_pending')[0];
  assert.deepEqual(await (await hook(await signed(unsubscribedEvent()))).json(), { ok: true });
  assert.equal(count('email_subscriber_pending'), 0);
  assert.equal((await confirmPost(token)).status, 400, 'the old link no longer subscribes');
  assert.equal(count('email_subscriber'), 0);
  assert.equal(raw.prepare(`SELECT entity_id FROM audit_log WHERE action = 'newsletter.pending_withdrawn'`).get().entity_id, id);
  await assertAuditClean();
});

test('svix verification matches the documented scheme and accepts any listed v1 signature', async () => {
  // Documented construction: HMAC-SHA256(base64-decoded secret, `${id}.${timestamp}.${body}`), base64.
  const { createHmac } = await import('node:crypto');
  const id = 'msg_doc', ts = '1765378800', body = '{"type":"contact.updated"}';
  const expected = createHmac('sha256', Buffer.from(SECRET_BYTES)).update(`${id}.${ts}.${body}`).digest('base64');
  assert.equal(await svixSignature(webhookSecretBytes(WEBHOOK_SECRET), id, ts, body), expected);
  const check = (signature, nowSeconds = 1765378800) => verifyResendWebhook({ secretBytes: SECRET_BYTES, id, timestamp: ts, signature, rawBody: body, nowSeconds });
  assert.deepEqual(await check(`v1,${'B'.repeat(44)} v1,${expected}`), { ok: true });
  assert.deepEqual(await check(`v1,${'B'.repeat(44)}`), { ok: false, reason: 'bad_signature' });
  assert.deepEqual(await check(`v1,${expected}`, 1765378800 + 301), { ok: false, reason: 'stale' });
  assert.deepEqual(await check(''), { ok: false, reason: 'missing_headers' });
});

// ---------- Routing ----------

test('the confirm page and webhook are public routes (not behind the staff guard)', async () => {
  const status = async (path, method = 'GET') => (await middleware({
    request: new Request('https://legacy-hub.pages.dev' + path, { method }),
    next: async () => new Response('handler', { status: 200 }),
    env: {},
  })).status;
  assert.equal(await status('/api/newsletter/confirm?token=' + 'a'.repeat(64)), 200);
  assert.equal(await status('/api/newsletter/confirm', 'POST'), 200);
  assert.equal(await status('/api/webhooks/resend', 'POST'), 200);
});

// ---------- Home page success message is flag-aware (pre-production prerequisite) ----------
// The real home page form markup and the real app.js run in jsdom; the form's fetch goes to the
// real intake endpoint. Flag off: the response and the shipped note are exactly as before.
// Flag on: every accepted outcome gets the same body and the same check-your-inbox note.

const EMAIL_LIST_FORM = read('index.html').match(/<form id="emailListForm"[\s\S]*?<\/form>/)[0];
const SHIPPED_NOTE = EMAIL_LIST_FORM.match(/<div class="success-note" data-intake-success[^>]*>([\s\S]*?)<\/div>/)[1];
const APP_SOURCE = (() => { const app = read('app.js'); return app.slice(0, app.indexOf('/* ---------- Resource hub:')); })();

async function homePageSignup(email, env) {
  const dom = new JSDOM(`<!doctype html><body>${EMAIL_LIST_FORM}</body>`, { url: SITE + '/', runScripts: 'outside-only' });
  const { window } = dom;
  let posted;
  const exchange = new Promise((resolve) => { posted = resolve; });
  window.fetch = (url, init) => {
    const done = (async () => {
      assert.equal(url, '/api/intake');
      const res = await join(JSON.parse(init.body), env);
      return { res, text: await res.clone().text() };
    })();
    posted(done);
    return done.then((x) => x.res);
  };
  vm.runInContext(APP_SOURCE + '\n;globalThis.__emailList = { initEmailListForm, submitEmailList };', dom.getInternalVMContext());
  window.__emailList.initEmailListForm();
  window.document.getElementById('emailListEmail').value = email;
  window.__emailList.submitEmailList({ preventDefault() {} });
  const { res, text } = await exchange;
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  const note = window.document.querySelector('#emailListForm [data-intake-success]');
  return { status: res.status, text, noteHtml: note.innerHTML, noteText: note.textContent, shown: note.style.display };
}

async function seedExistingAddresses() {
  await handleIntake(db, signup({ email: 'already.on@example.invalid' }));
  await handleIntake(db, signup({ email: 'left.before@example.invalid' }));
  const leaver = rows('email_subscriber').find((r) => r.email === 'left.before@example.invalid');
  await run(postUnsubscribe, jsonRequest(SITE + '/api/unsubscribe', { token: leaver.unsubscribe_token }), OFF());
}

test('flag off: the sign-up answer and the home page note are exactly as today for every outcome', async () => {
  await seedExistingAddresses();
  assert.match(SHIPPED_NOTE, /^Thank you\. We've received your request to join the Legacy email list\./);
  for (const flag of [undefined, '0', 'false']) {
    const env = OFF(flag === undefined ? {} : { NEWSLETTER_DOUBLE_OPTIN: flag });
    for (const email of [`new.${flag ?? 'unset'}@example.invalid`, 'already.on@example.invalid', 'left.before@example.invalid']) {
      const out = await homePageSignup(email, env);
      assert.deepEqual([out.status, out.text], [200, '{"ok":true}'], `${flag}/${email}: unchanged response`);
      assert.equal(out.shown, 'block');
      assert.equal(out.noteHtml, SHIPPED_NOTE, `${flag}/${email}: the shipped note, byte for byte`);
      assert.doesNotMatch(out.noteText, /check your inbox/i);
    }
  }
  // A replayed submission with the flag off still has no confirm hint.
  const body = signup({ external_ref: 'off-replay' });
  await join(body, OFF());
  assert.deepEqual(await (await join({ ...body }, OFF())).json(), { ok: true, duplicate: true });
  assert.equal(calls.length, 0);
});

test('flag on: every accepted outcome gets one identical answer and the same check-your-inbox note', async () => {
  await seedExistingAddresses();
  const env = ON({ NEWSLETTER_PREVIEW_ALLOWLIST: '@example.invalid' });
  await join(signup({ email: 'waiting@example.invalid' }), env);
  const outcomes = [];
  for (const [email, e] of [
    ['brand.new@example.invalid', env],               // new
    ['waiting@example.invalid', env],                 // already pending (inside the re-send window)
    ['already.on@example.invalid', env],              // subscribed
    ['LEFT.before@example.invalid', env],             // unsubscribed
    ['outsider@example.org', env],                    // not on the staging allowlist: no email
  ]) outcomes.push(await homePageSignup(email, e));
  assert.equal(new Set(outcomes.map((o) => o.text)).size, 1, 'identical response body');
  assert.equal(new Set(outcomes.map((o) => o.noteHtml)).size, 1, 'identical note');
  assert.deepEqual(outcomes.map((o) => o.status), [200, 200, 200, 200, 200]);
  assert.equal(outcomes[0].text, '{"ok":true,"confirm":true}');
  const { noteHtml, noteText, shown } = outcomes[0];
  assert.equal(shown, 'block');
  assert.match(noteText, /^Thanks! Please check your inbox and click the link to confirm\./);
  assert.match(noteHtml, /previously unsubscribed and want to rejoin, please <a href="about\.html#contact">contact Legacy<\/a>\.$/);
  assert.doesNotMatch(noteText, /(?<!un)subscribed\b|you're in|welcome to/i, 'never claims a subscription');
  assert.equal(count('email_subscriber_pending'), 3, 'waiting, brand.new and the suppressed outsider');
  assert.deepEqual(emails().map((c) => c.body.to[0]).sort(), ['brand.new@example.invalid', 'waiting@example.invalid']);
});

test('flag on: the confirm hint is only on accepted sign-ups, never on refusals', async () => {
  const bad = await join(signup({ email: 'not-an-address' }));
  assert.equal(bad.status, 400);
  assert.equal('confirm' in await bad.json(), false);
  const nonJson = await run(postIntake, new Request(SITE + '/api/intake', { method: 'POST', body: '{', headers: { 'CF-Connecting-IP': nextIp() } }), ON());
  assert.equal(nonJson.status, 400);
  assert.equal('confirm' in await nonJson.json(), false);
  let limited;
  for (let i = 0; i < 11; i++) limited = await run(postIntake, jsonRequest(SITE + '/api/intake', signup({ email: `burst.${i}@example.invalid` }), '198.51.100.77'), ON());
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { ok: false, error: 'rate_limited' });
});

test('the page markup itself is not changed by the flag-aware message', () => {
  for (const path of ['index.html', 'templates/index.html.j2']) {
    const note = read(path).match(/<form id="emailListForm"[\s\S]*?<div class="success-note" data-intake-success[^>]*>([\s\S]*?)<\/div>/)[1];
    assert.equal(note, "Thank you. We've received your request to join the Legacy email list. If you previously unsubscribed and want to rejoin, please <a href=\"about.html#contact\">contact Legacy</a>.", path);
    assert.doesNotMatch(read(path), /check your inbox/i, `${path}: the confirm copy lives in app.js and only shows on the server hint`);
  }
});
