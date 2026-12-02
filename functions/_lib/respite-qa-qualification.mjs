import { normalizeEmail } from './staff.js';

const host = 'legacy-respite-qualification.pages.dev';
export const RESPITE_QA_ORIGIN = `https://qa.${host}`;
export const RESPITE_QA_SESSION_PATH = '/api/portal/respite-qa/session';
const QA_ACTOR = Symbol('verified-respite-qa-actor');

export function isRespiteQaHost(hostname) {
  return hostname === host || hostname.endsWith('.' + host);
}

export function isRespiteQaRequest(url, env) {
  return isRespiteQaHost(url.hostname) || env.PORTAL_RESPITE_QA_ENABLED === '1';
}

export function readRespiteQaQualification(url, env) {
  if (url.origin !== RESPITE_QA_ORIGIN || env.ENVIRONMENT !== 'preview'
      || env.PORTAL_RESPITE_QA_ENABLED !== '1' || env.PORTAL_RESPITE_TEST_ENABLED !== '1'
      || env.PORTAL_RESPITE_TEST_ORIGIN !== RESPITE_QA_ORIGIN
      || env.EMAIL_API_KEY || env.PORTAL_PREVIEW_MAIL_ENABLED || env.PORTAL_TEST_INBOX_ENABLED
      || !env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.PORTAL_TOKEN_SECRET || !env.LEGACY_DB) return null;
  const ownerEmail = normalizeEmail(env.PORTAL_RESPITE_QA_OWNER_ACCESS_EMAIL);
  const controlEmail = normalizeEmail(env.PORTAL_RESPITE_QA_CONTROL_ACCESS_EMAIL);
  const staffEmail = normalizeEmail(env.PORTAL_RESPITE_TEST_STAFF_EMAIL);
  const ownerId = env.PORTAL_RESPITE_TEST_CAREGIVER_ID;
  const controlId = env.PORTAL_RESPITE_QA_CONTROL_CAREGIVER_ID;
  const idFormat = /^[a-zA-Z0-9_-]{1,160}$/;
  if (!ownerEmail || !controlEmail || ownerEmail === controlEmail || ![ownerEmail, controlEmail].includes(staffEmail)
      || typeof ownerId !== 'string' || typeof controlId !== 'string'
      || !idFormat.test(ownerId) || !idFormat.test(controlId) || ownerId === controlId) return null;
  return {ownerEmail, controlEmail, staffEmail, ownerId, controlId};
}

export function setRespiteQaActor(data, payload, qualification) {
  const email = normalizeEmail(payload?.email);
  const expiresAtMs = payload?.exp * 1000;
  if (!email || payload?.common_name || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) return null;
  const caregiverId = email === qualification.ownerEmail ? qualification.ownerId
    : email === qualification.controlEmail ? qualification.controlId : null;
  if (!caregiverId) return null;
  data[QA_ACTOR] = {email, caregiverId, expiresAtMs};
  return data[QA_ACTOR];
}

export function getRespiteQaActor(data, qualification) {
  const actor = data?.[QA_ACTOR];
  if (!actor || actor.expiresAtMs <= Date.now()) return null;
  if (actor.email === qualification.ownerEmail && actor.caregiverId === qualification.ownerId) return actor;
  if (actor.email === qualification.controlEmail && actor.caregiverId === qualification.controlId) return actor;
  return null;
}

export function respiteQaPortalPath(path) {
  return path === RESPITE_QA_SESSION_PATH || path === '/api/portal/me' || path === '/api/portal/profile'
    || path === '/api/portal/logout' || path === '/api/portal/respite' || path.startsWith('/api/portal/respite/');
}

export async function respiteQaFixture(db, id) {
  const fixture = await db.prepare(`SELECT id FROM caregiver WHERE id=? AND status='active'
    AND lower(email) LIKE '%@example.invalid'
    AND (SELECT count(DISTINCT value) FROM json_each(
      CASE WHEN json_valid(segment_tags) AND json_type(segment_tags)='array' THEN segment_tags ELSE '[]' END
    ) WHERE type='text' AND value IN ('qa_test','exclude_reporting'))=2`).bind(id).first();
  return fixture?.id === id;
}
