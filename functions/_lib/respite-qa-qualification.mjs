import { normalizeEmail } from './staff.js';
import { respiteTrialFixtureIsActive } from './respite-trial-write.mjs';

const host = 'legacy-respite-qualification.pages.dev';
const qaDatabase = 'legacy-respite-qualification-db';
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
  const staffToken = env.PORTAL_RESPITE_QA_STAFF_SERVICE_COMMON_NAME;
  const controlToken = env.PORTAL_RESPITE_QA_CONTROL_SERVICE_COMMON_NAME;
  const isPin = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,256}$/.test(value);
  const servicePins = env.PORTAL_RESPITE_QA_SERVICE_DB === qaDatabase && staffEmail !== controlEmail
    && isPin(staffToken) && isPin(controlToken) && staffToken !== controlToken
    ? {staffToken, controlToken} : null;
  return {ownerEmail, controlEmail, staffEmail, ownerId, controlId, servicePins};
}

export function setRespiteQaActor(data, payload, qualification) {
  if (!payload || !qualification || typeof payload.exp !== 'number') return null;
  const expiresAtMs = payload.exp * 1000;
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) return null;
  if (Object.hasOwn(payload, 'common_name')) {
    // Access service application tokens carry the client ID in common_name and an empty sub.
    const pins = qualification.servicePins;
    if (!pins || payload.type !== 'app' || payload.sub !== '' || Object.hasOwn(payload, 'email')) return null;
    if (payload.common_name === pins.staffToken) {
      data[QA_ACTOR] = {email: qualification.staffEmail, caregiverId: null, expiresAtMs, serviceRole: 'staff'};
    } else if (payload.common_name === pins.controlToken) {
      data[QA_ACTOR] = {email: qualification.controlEmail, caregiverId: qualification.controlId, expiresAtMs, serviceRole: 'control'};
    } else {
      return null;
    }
  } else {
    const email = normalizeEmail(payload.email);
    const caregiverId = email === qualification.ownerEmail ? qualification.ownerId
      : email === qualification.controlEmail ? qualification.controlId : null;
    if (!caregiverId) return null;
    data[QA_ACTOR] = {email, caregiverId, expiresAtMs};
  }
  return data[QA_ACTOR];
}

export async function respiteQaServiceFixturesReady(db, {ownerId, controlId}) {
  try {
    const active = await Promise.all([ownerId, controlId].map(id => respiteTrialFixtureIsActive(db, id, true)));
    return active.every(Boolean);
  } catch {
    return false;
  }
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
