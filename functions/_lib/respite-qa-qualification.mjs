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
  const serviceTokens = readRespiteQaServiceTokens(env, staffEmail, controlEmail);
  if (serviceTokens === undefined) return null;
  return {ownerEmail, controlEmail, staffEmail, ownerId, controlId, serviceTokens};
}

// Nonprod QA only (#412): two exact pinned Access service tokens stand in for TEST-Staff and
// TEST-Caregiver-Control. Off unless explicitly enabled; an enabled but incomplete or ambiguous
// pin set closes the whole qualification (undefined) rather than falling back.
function readRespiteQaServiceTokens(env, staffEmail, controlEmail) {
  if (env.PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED === undefined) return null;
  if (env.PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED !== '1' || staffEmail === controlEmail) return undefined;
  const nameFormat = /^[a-zA-Z0-9._-]{1,256}$/;
  const pin = role => {
    const commonName = env[`PORTAL_RESPITE_QA_${role}_SERVICE_TOKEN_COMMON_NAME`];
    const sub = env[`PORTAL_RESPITE_QA_${role}_SERVICE_TOKEN_SUB`] ?? '';
    return typeof commonName === 'string' && nameFormat.test(commonName)
      && typeof sub === 'string' && (sub === '' || nameFormat.test(sub)) ? {commonName, sub} : null;
  };
  const staff = pin('STAFF');
  const control = pin('CONTROL');
  if (!staff || !control || staff.commonName === control.commonName
      || [staff.commonName, control.commonName].includes(env.LEGACY_PUBLISHER_CLIENT_ID)) return undefined;
  return [{...staff, email: staffEmail, role: 'staff'}, {...control, email: controlEmail, role: 'control'}];
}

// Cloudflare's service-token assertion carries a string `sub` (empty unless pinned) and no email claim.
function serviceTokenPin(payload, qualification) {
  if (!payload || typeof payload !== 'object' || 'email' in payload
      || typeof payload.common_name !== 'string' || typeof payload.sub !== 'string') return null;
  const pinned = qualification.serviceTokens?.find(token => token.commonName === payload.common_name);
  return pinned && payload.sub === pinned.sub ? pinned : null;
}

export function setRespiteQaActor(data, payload, qualification) {
  const service = serviceTokenPin(payload, qualification);
  const email = service ? service.email : normalizeEmail(payload?.email);
  const expiresAtMs = payload?.exp * 1000;
  if (!email || (!service && payload?.common_name)
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) return null;
  const caregiverId = email === qualification.ownerEmail ? qualification.ownerId
    : email === qualification.controlEmail ? qualification.controlId : null;
  if (!caregiverId) return null;
  data[QA_ACTOR] = service ? {email, caregiverId, expiresAtMs, serviceRole: service.role}
    : {email, caregiverId, expiresAtMs};
  return data[QA_ACTOR];
}

export function getRespiteQaActor(data, qualification) {
  const actor = data?.[QA_ACTOR];
  if (!actor || actor.expiresAtMs <= Date.now()) return null;
  if (actor.email === qualification.ownerEmail && actor.caregiverId === qualification.ownerId) return actor;
  if (actor.email === qualification.controlEmail && actor.caregiverId === qualification.controlId) return actor;
  return null;
}

// The Staff service token is admitted for the Staff checks only, never as a caregiver.
export function isRespiteQaStaffServiceActor(actor) {
  return actor?.serviceRole === 'staff';
}

export function respiteQaPortalPath(path) {
  return path === RESPITE_QA_SESSION_PATH || path === '/api/portal/me' || path === '/api/portal/profile'
    || path === '/api/portal/logout' || path === '/api/portal/respite' || path.startsWith('/api/portal/respite/');
}
