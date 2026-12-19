import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { onRequestGet, onRequestPost } from '../functions/api/portal/[[path]].js';
import { CUSTOMER_TEST_QA_SESSION_PATH } from '../functions/_lib/customer-test-qa.mjs';

const origin = 'https://customer-test.legacy-hub-5qo.pages.dev';
const team = 'synthetic-customer-test.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const fixture = 'qa-test-fixture';
const service = 'synthetic-service.access';
const keys = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
const now = () => Math.floor(Date.now() / 1000);

async function jwt(claims = {}) {
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = b64({ alg: 'RS256', kid: 'fixture-access-key' });
  const payload = b64({ iss: 'https://' + team, aud: audience, sub: '', common_name: service, exp: now() + 120, ...claims });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${Buffer.from(sig).toString('base64url')}`;
}

function setup(t) {
  const raw = new DatabaseSync(':memory:');
  const migrations = [
    '0001_init.sql', '0005_portal_login.sql', 'candidates/0021_caregiver_identity.sql',
    'candidates/0022_caregiver_profile.sql', 'candidates/portal_support_request.sql',
    'candidates/respite_owner_lifecycle.sql', 'candidates/respite_pending_create_guards.sql',
    'candidates/respite_staff_eligibility.sql', 'candidates/respite_pending_eligibility_guard.sql',
    'candidates/respite_registration_insert_gate.sql', 'candidates/respite_registration_update_gate.sql',
    'candidates/respite_followup_invalidation.sql', 'candidates/0024_caregiver_journey.sql',
    'candidates/0025_caregiver_journey_timeline.sql', 'candidates/0026_caregiver_journey_feedback.sql',
  ];
  for (const path of migrations) {
    raw.exec(readFileSync(new URL('../schema/' + path, import.meta.url), 'utf8'));
  }
  const staffSchema = readFileSync(new URL('../schema/0011_staff_member.sql', import.meta.url), 'utf8');
  raw.exec(staffSchema.split('-- The people already')[0]);
  const insert = raw.prepare(`INSERT INTO caregiver (id, first_name, last_name, email, source, status, is_caregiver, segment_tags)
    VALUES (?, 'Fictional', 'Test', ?, 'customer_test_synthetic_fixture', 'active', 'yes', ?)`);
  insert.run(fixture, 'fixture@example.test', '["qa_test","exclude_reporting"]');
  insert.run('other-fixture', 'other@example.test', '["qa_test","exclude_reporting"]');
  let queries = 0;
  let failAudit = false;
  function statement(sql, args = []) {
    const prepared = raw.prepare(sql);
    return {
      async first() { return prepared.get(...args); },
      async all() { return { results: prepared.all(...args) }; },
      async run() {
        if (failAudit && sql.includes('portal.qa_login')) return { success: false, meta: { changes: 0 } };
        return { success: true, meta: prepared.run(...args) };
      },
    };
  }
  const db = { prepare(sql) {
    queries++;
    return { ...statement(sql), bind(...args) { return statement(sql, args); } };
  } };
  const env = {
    ENVIRONMENT: 'preview', PORTAL_PREVIEW_MAIL_ENABLED: '1', PORTAL_PROFILE_ENABLED: '1',
    CAREGIVER_JOURNEY: '1', PORTAL_RESPITE_TEST_ENABLED: '1', PORTAL_RESPITE_TEST_ORIGIN: origin,
    PORTAL_CUSTOMER_TEST_QA_ENABLED: '1',
    PORTAL_CUSTOMER_TEST_QA_CAREGIVER_ID: fixture, PORTAL_RESPITE_TEST_CAREGIVER_ID: fixture,
    PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME: service,
    CF_ACCESS_TEAM_DOMAIN: team, CF_ACCESS_AUD: audience, LEGACY_DB: db,
    PORTAL_TOKEN_SECRET: 'fixture-only-signing-secret',
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.equal(url, `https://${team}/cdn-cgi/access/certs`);
    return new Response(JSON.stringify({ keys: [{ ...jwk, kid: 'fixture-access-key' }] }));
  };
  t.after(() => { globalThis.fetch = originalFetch; raw.close(); });
  async function call(path, options = {}) {
    const { method = 'GET', target = origin, token, cookie, originHeader = origin, fetchSite = 'same-origin', overrides = {} } = options;
    const headers = new Headers(options.headers);
    if (token) headers.set('Cf-Access-Jwt-Assertion', token);
    if (cookie) headers.set('Cookie', cookie);
    if (method === 'POST') {
      if (originHeader) headers.set('Origin', originHeader);
      if (fetchSite) headers.set('Sec-Fetch-Site', fetchSite);
    }
    const request = new Request(target + path, { method, headers });
    const effective = { ...env, ...overrides };
    const data = {};
    return onRequest({ request, env: effective, data, next: () => {
      if (path.startsWith('/staff') || path.startsWith('/api/staff')) return new Response('Staff handler reached');
      return (method === 'POST' ? onRequestPost : onRequestGet)({ request, env: effective, data });
    } });
  }
  return { raw, env, call, queries: () => queries, failAudit: () => { failAudit = true; } };
}

const bootstrap = (f, token, options) => f.call(CUSTOMER_TEST_QA_SESSION_PATH, { method: 'POST', token, ...options });
const cookieFrom = response => response.headers.get('Set-Cookie')?.split(';')[0];

test('exact Access service caller receives a short audited synthetic caregiver session via application issuance', async t => {
  const f = setup(t);
  const token = await jwt();
  const response = await bootstrap(f, token);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), '/portal.html');
  assert.match(response.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Strict/);
  assert.ok(Number(response.headers.get('Set-Cookie').match(/Max-Age=(\d+)/)[1]) <= 120);
  assert.deepEqual({ ...f.raw.prepare('SELECT actor,action,entity_id FROM audit_log').get() },
    { actor: 'customer_test_qa', action: 'portal.qa_login', entity_id: fixture });
  assert.equal(f.raw.prepare('SELECT count(*) AS n FROM portal_token').get().n, 0);
  const cookie = cookieFrom(response);
  const me = await f.call('/api/portal/me?profile=1', { token, cookie });
  assert.equal(me.status, 200);
  const body = await me.json();
  assert.equal(body.profile.id, fixture);
  const profile = await f.call('/api/portal/profile', {
    token, cookie, headers: { 'X-Profile-Session': body.profile_session },
  });
  assert.equal(profile.status, 200);
  const respite = await f.call('/api/portal/respite/session', { token, cookie });
  assert.equal(respite.status, 200);
  const respiteBody = await respite.json();
  assert.equal(respiteBody.principal, fixture);
  assert.equal((await f.call('/api/portal/respite', {
    token, cookie, headers: { 'X-Respite-Session': respiteBody.proof },
  })).status, 200);
  assert.equal((await f.call('/api/portal/journey-feedback', { token, cookie })).status, 200);
  assert.equal((await f.call('/staff', { token, cookie })).status, 403);
  assert.equal((await f.call('/api/staff/test-inbox', { method: 'POST', token, cookie })).status, 403);
  for (const path of ['/api/portal/login', '/api/intake']) {
    assert.equal((await f.call(path, { method: 'POST', token })).status, 403);
  }
  const logout = await f.call('/api/portal/logout', { method: 'POST', token, cookie });
  assert.match(logout.headers.get('Set-Cookie'), /portal_session=;/);
});

test('wrong origins, environments, request metadata and credential claims refuse before database access', async t => {
  const f = setup(t);
  const token = await jwt();
  for (const options of [
    { target: 'https://caregiversanctuary.org' },
    { target: 'https://staging.legacy-hub-5qo.pages.dev' },
    { target: 'https://1234abcd.legacy-hub-5qo.pages.dev' },
    { overrides: { ENVIRONMENT: 'production' } },
    { overrides: { PORTAL_CUSTOMER_TEST_QA_ENABLED: undefined } },
    { overrides: { PORTAL_CUSTOMER_TEST_QA_ENABLED: 'true' } },
    { overrides: { ALLOW_DEV_CONSOLE: '1' } },
    { overrides: { LEGACY_PUBLISHER_CLIENT_ID: service } },
    { overrides: { PORTAL_CUSTOMER_TEST_QA_CAREGIVER_ID: 'other-fixture' } },
    { originHeader: null }, { fetchSite: 'cross-site' },
    { token: null }, { token: 'unverified' },
    { token: await jwt({ aud: 'b'.repeat(64) }) },
    { token: await jwt({ iss: 'https://other.cloudflareaccess.com' }) },
    { token: await jwt({ sub: 'other-service-subject' }) },
    { token: await jwt({ common_name: 'other-service.access' }) },
    { token: await jwt({ email: 'synthetic-admin@example.test' }) },
    { token: await jwt({ exp: now() - 10 }) },
  ]) {
    const response = await bootstrap(f, token, options);
    assert.equal(response.status, 403);
    assert.equal(cookieFrom(response), undefined);
  }
  assert.equal(f.queries(), 0);
});

test('tagged cookie cannot be used without current QA Access or on other origins and routes', async t => {
  const f = setup(t);
  const token = await jwt();
  const cookie = cookieFrom(await bootstrap(f, token));
  assert.ok(cookie);
  for (const [path, options] of [
    ['/api/portal/me', { token: null }],
    ['/api/portal/me', { token: await jwt({ common_name: 'other.access' }) }],
    ['/api/portal/me', { token: await jwt({ common_name: 'rotated.access' }),
      overrides: { PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME: 'rotated.access' } }],
    ['/api/portal/me', { target: 'https://staging.legacy-hub-5qo.pages.dev' }],
    ['/api/portal/me', { overrides: { ENVIRONMENT: 'production' } }],
    ['/api/portal/me', { overrides: { PORTAL_CUSTOMER_TEST_QA_ENABLED: undefined } }],
    ['/api/portal/me?support=1', {}],
    ['/api/portal/wellness-history', {}],
  ]) {
    assert.ok([401, 404].includes((await f.call(path, { token, cookie, ...options })).status));
  }
  f.raw.prepare('UPDATE caregiver SET segment_tags=? WHERE id=?').run('["qa_test"]', fixture);
  assert.equal((await f.call('/api/portal/me', { token, cookie })).status, 401);
  assert.equal((await bootstrap(f, token)).status, 403);
});

test('issuance refuses a changed fixture or failed audit and never emails or creates portal tokens', async t => {
  const f = setup(t);
  const token = await jwt();
  for (const [sql, args] of [
    ['UPDATE caregiver SET status=? WHERE id=?', ['archived', fixture]],
    ['UPDATE caregiver SET status=?, email=? WHERE id=?', ['active', 'real-domain@example.invalid', fixture]],
    ['UPDATE caregiver SET email=?, source=? WHERE id=?', ['fixture@example.test', 'other-source', fixture]],
  ]) {
    f.raw.prepare(sql).run(...args);
    assert.equal(cookieFrom(await bootstrap(f, token)), undefined);
  }
  f.raw.prepare('UPDATE caregiver SET source=? WHERE id=?').run('customer_test_synthetic_fixture', fixture);
  f.failAudit();
  assert.equal((await bootstrap(f, token)).status, 403);
  assert.equal(f.raw.prepare('SELECT count(*) AS n FROM portal_token').get().n, 0);
  assert.equal(f.raw.prepare('SELECT count(*) AS n FROM audit_log').get().n, 0);
});
