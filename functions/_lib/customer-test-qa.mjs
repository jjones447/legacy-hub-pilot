import { TEST_INBOX_ORIGIN } from './portal-test-inbox.mjs';
import { portalSessionValue } from './support-session-proof.mjs';

export const CUSTOMER_TEST_QA_SESSION_PATH = '/api/portal/customer-test-qa/session';
export const CUSTOMER_TEST_QA_SESSION_PREFIX = 'customer-test-qa-v1';
const actorKey = Symbol('verified-customer-test-qa-caller');
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const tokenIdentifier = /^[a-zA-Z0-9._-]{1,256}$/;

const reads = new Set([
  '/api/portal/me', '/api/portal/profile', '/api/portal/respite/session',
  '/api/portal/respite', '/api/portal/journey-feedback',
]);
const writes = new Set([
  '/api/portal/profile', '/api/portal/respite/participant',
  '/api/portal/respite/request', '/api/portal/journey-feedback',
  '/api/portal/journey-feedback-revise', '/api/portal/logout',
]);

const fixtureSql = `FROM caregiver
  WHERE id = ? AND status = 'active' AND is_caregiver = 'yes'
    AND source = 'customer_test_synthetic_fixture'
    AND instr(email, '@') > 1 AND lower(trim(email)) LIKE '%.test'
    AND (SELECT count(DISTINCT value) FROM json_each(
      CASE WHEN json_valid(segment_tags) AND json_type(segment_tags) = 'array'
        THEN segment_tags ELSE '[]' END)
      WHERE type = 'text' AND value IN ('qa_test', 'exclude_reporting')) = 2`;

function configuration(env, url) {
  if (url.origin !== TEST_INBOX_ORIGIN || env.ENVIRONMENT !== 'preview'
      || env.PORTAL_CUSTOMER_TEST_QA_ENABLED !== '1' || env.ALLOW_DEV_CONSOLE === '1'
      || !env.PORTAL_TOKEN_SECRET || !env.LEGACY_DB
      || typeof env.CF_ACCESS_TEAM_DOMAIN !== 'string'
      || !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.CF_ACCESS_TEAM_DOMAIN)
      || typeof env.CF_ACCESS_AUD !== 'string' || !/^[a-f0-9]{64}$/.test(env.CF_ACCESS_AUD)) return null;
  const caregiverId = env.PORTAL_CUSTOMER_TEST_QA_CAREGIVER_ID;
  const commonName = env.PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_COMMON_NAME;
  const subject = env.PORTAL_CUSTOMER_TEST_QA_SERVICE_TOKEN_SUB ?? '';
  if (typeof caregiverId !== 'string' || !identifier.test(caregiverId)
      || caregiverId !== env.PORTAL_RESPITE_TEST_CAREGIVER_ID
      || typeof commonName !== 'string' || !tokenIdentifier.test(commonName)
      || commonName === env.LEGACY_PUBLISHER_CLIENT_ID
      || typeof subject !== 'string' || (subject !== '' && !tokenIdentifier.test(subject))) return null;
  return { caregiverId, commonName, subject };
}

function featureRequest(request, url) {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return reads.has(url.pathname) &&
      (!url.search || (url.pathname === '/api/portal/me' && url.search === '?profile=1'));
  }
  return request.method === 'POST' && !url.search && writes.has(url.pathname);
}

export function needsCustomerTestQaVerification(request, env, url) {
  if (!configuration(env, url)) return false;
  if (url.pathname === CUSTOMER_TEST_QA_SESSION_PATH) {
    return request.method === 'POST' && !url.search && request.headers.get('Origin') === url.origin
      && request.headers.get('Sec-Fetch-Site') === 'same-origin';
  }
  return featureRequest(request, url)
    && portalSessionValue(request.headers.get('Cookie')).startsWith(CUSTOMER_TEST_QA_SESSION_PREFIX + ':');
}

export function needsCustomerTestQaWriteGuard(request, env, url) {
  return request.method !== 'GET' && request.method !== 'HEAD'
    && !!request.headers.get('Cf-Access-Jwt-Assertion') && !!configuration(env, url);
}

// Called by root middleware only after Cloudflare JWT verification. This is a
// caregiver capability and is never used to populate the staff identity.
export function setCustomerTestQaActor(data, env, url, payload) {
  delete data[actorKey];
  const config = configuration(env, url);
  if (!config || !payload || 'email' in payload || payload.common_name !== config.commonName
      || payload.sub !== config.subject) return;
  const expiresAtMs = payload.exp * 1000;
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) return;
  data[actorKey] = {
    caregiverId: config.caregiverId,
    expiresAtMs,
    binding: [env.CF_ACCESS_TEAM_DOMAIN, env.CF_ACCESS_AUD, config.commonName, config.subject],
  };
  return data[actorKey];
}

export function customerTestQaActor(request, env, data) {
  const url = new URL(request.url);
  const config = configuration(env, url);
  const actor = data?.[actorKey];
  if (!config || actor?.caregiverId !== config.caregiverId || actor.expiresAtMs <= Date.now()
      || !needsCustomerTestQaVerification(request, env, url)) return null;
  return actor;
}

export async function customerTestFixtureActive(db, caregiverId) {
  const fixture = await db.prepare(`SELECT id ${fixtureSql}`).bind(caregiverId).first();
  return fixture?.id === caregiverId;
}

export async function auditCustomerTestQaLogin(db, caregiverId) {
  // The same fixture guard applies at the audit write. Missing or ambiguous
  // write confirmation never produces a session.
  const result = await db.prepare(`INSERT INTO audit_log (actor, action, entity, entity_id)
    SELECT 'customer_test_qa', 'portal.qa_login', 'caregiver', id ${fixtureSql}`)
    .bind(caregiverId).run();
  return result?.success === true && result.meta?.changes === 1;
}
