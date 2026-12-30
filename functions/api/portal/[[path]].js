import {isJournalPath, enrollJournal, closeJournal, journalProof, journalRoute} from '../../_lib/journal-portal.mjs';
import {getHmacSha256, sha256} from '../../_lib/portal-session-signing.mjs';
import {registerWallLogin, revokeWallLogin, wallPreviewEnabled, wallScope} from '../../_lib/community-wall-session.mjs';
import {isRespitePath, respiteRequest} from '../../_lib/respite-http.mjs';
import { getRespiteQaActor, isRespiteQaRequest, isRespiteQaStaffServiceActor, readRespiteQaQualification, RESPITE_QA_SESSION_PATH,
  respiteQaPortalPath } from '../../_lib/respite-qa-qualification.mjs';
import { respiteTrialFixtureIsActive } from '../../_lib/respite-trial-write.mjs';
import {portalSessionValue, supportSessionProof, matchesSupportSession} from '../../_lib/support-session-proof.mjs';
import { testInboxCapture, insertCapturedToken, deliverCapturedToken, rehearsalRedemption } from '../../_lib/portal-test-inbox.mjs';
import { CUSTOMER_TEST_QA_SESSION_PATH, CUSTOMER_TEST_QA_SESSION_PREFIX,
  customerTestQaActor, customerTestFixtureActive, auditCustomerTestQaLogin } from '../../_lib/customer-test-qa.mjs';
// GET/POST /api/portal/[[path]] — Magic-link authentication and gated caregiver portal API endpoints (slice 09).
import { checkIpRequestLimit, IP_LIMITS } from '../_shared.mjs';
import { canSendEmail, isPreviewMailOptIn, sendEmail, signInEmail } from '../../_lib/email.js';
import { QUESTIONS, validateCheckin, recordCheckin, caregiverHistory, isCheckinDue, CHECKIN_EVERY_DAYS } from '../../_lib/wellness.js';
import { isSavedResourceId, saveResource, removeSavedResource } from '../../_lib/domain/saved-resources.mjs';
import { findResourceCard } from '../../_lib/resource-cards.mjs';
import { listSavedResourcePage } from '../../_lib/saved-resource-page.mjs';
import { loadCaregiverProfile, saveCaregiverProfile, validateProfilePatch, readProfileBody } from '../../_lib/caregiver-profile.js';
import { PROFILE_SECTIONS } from '../../_lib/caregiver-profile-fields.js';
import { createOwnerSupportRequest, readOwnerSupportRequests } from '../../_lib/portal-support-request-store.mjs';
import { supportRequestBoundary, readSupportRequestBody, supportRequestStatus } from '../../_lib/portal-support-request-http.mjs';
import * as journeyFeedback from '../../_lib/journey-feedback.mjs';

function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// Shared preview data is not an identity-proof boundary. Disable ALL caregiver
// portal access there, including redemption of old dev links and old sessions.
// Public pages and the separate staff Access routes are unaffected. This is not
// production session revocation, and the retired dev-link flag cannot bypass it.
function previewPortalDisabled(env, request) {
  if (env.ENVIRONMENT === 'development') return true;
  if (env.ENVIRONMENT === 'preview') {
    const origin = new URL(request.url).origin;
    return !isPreviewMailOptIn(env) || ![
      'https://customer-test.legacy-hub-5qo.pages.dev',
      'https://staging.legacy-hub-5qo.pages.dev',
    ].includes(origin);
  }
  return false;
}

function previewUnavailable() {
  return json({ ok: false, error: 'preview_portal_disabled' }, 503);
}

// Match login/me's existing lifecycle contract, without fetching profile fields.
// This is a current-request check, not a revocation table or a transaction across
// subsequent history reads/writes. Binding failures return a generic 500.
async function hasNonarchivedCaregiver(db, caregiverId) {
  if (typeof caregiverId !== 'string' || !caregiverId || caregiverId.length > 256) return false;
  const caregiver = await db
    .prepare(`SELECT id FROM caregiver WHERE id = ? AND status != 'archived'`)
    .bind(caregiverId)
    .first();
  return caregiver?.id === caregiverId;
}

const CLEARED_SESSION_COOKIE = 'portal_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT';

function savedResourceOrigin(origin) {
  return origin === 'https://customer-test.legacy-hub-5qo.pages.dev' ||
    origin === 'https://staging.legacy-hub-5qo.pages.dev';
}

// A previously requested logout holds bookmark reads until a session transition succeeds.
function setPortalSession(response, request, cookie) {
  response.headers.set('Set-Cookie', cookie);
  if (savedResourceOrigin(new URL(request.url).origin)) {
    response.headers.append('Set-Cookie', '__Host-legacy_saved_logout=; Secure; SameSite=Strict; Path=/; Max-Age=0');
  }
  return response;
}

const CONFIRM_COOKIE = '__Host-portal_confirm';
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const CONFIRM_NONCE = /^[A-Za-z0-9_-]{43}$/;
const SAMPLE_EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const SAMPLE_CAREGIVER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Deliberate, single-identity production sample preview policy reader.
// Defaults OFF until the explicit production environment and caregiver identity
// tuple are configured; never infers from staging/preview QA variables.
export function productionSampleCaregiver(env) {
  if (env?.ENVIRONMENT !== 'production') return null;
  const flag = String(env.PORTAL_PRODUCTION_SAMPLES_ENABLED ?? '').trim().toLowerCase();
  if (flag !== '1' && flag !== 'true') return null;
  if (typeof env.PORTAL_PRODUCTION_SAMPLE_CAREGIVER_ID !== 'string'
      || typeof env.PORTAL_PRODUCTION_SAMPLE_EMAIL !== 'string') return null;
  const id = env.PORTAL_PRODUCTION_SAMPLE_CAREGIVER_ID.trim();
  const email = env.PORTAL_PRODUCTION_SAMPLE_EMAIL.trim().toLowerCase();
  if (!SAMPLE_CAREGIVER_ID_RE.test(id) || email.length > 254 || !SAMPLE_EMAIL_RE.test(email)) return null;
  return { id, email };
}

export function matchesProductionSampleCaregiver(env, id, email) {
  const sample = productionSampleCaregiver(env);
  return !!sample && id === sample.id && typeof email === 'string'
    && email.trim().toLowerCase() === sample.email;
}

function confirmationCookieNonce(request) {
  const values = (request.headers.get('Cookie') || '').split(';')
    .map(value => value.trim()).filter(value => value.startsWith(`${CONFIRM_COOKIE}=`));
  if (values.length !== 1) return null;
  const nonce = values[0].slice(CONFIRM_COOKIE.length + 1);
  return CONFIRM_NONCE.test(nonce) ? nonce : null;
}

function confirmationHeaders() {
  return {
    'content-type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // Native form navigation with no-referrer can send Origin:null. Send ONLY
    // the origin (never this token-bearing path/query), retaining strict CSRF.
    'Referrer-Policy': 'strict-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  };
}

async function confirmationPage(request, token, secret) {
  // GET/HEAD never read identity/token state, claim a token, audit a login or issue
  // a session. Only GET creates a short-lived, non-authentication browser nonce.
  if (request.method === 'HEAD') return new Response(null, { headers: confirmationHeaders() });
  const nonce = confirmationCookieNonce(request) || randomToken();
  const proof = await getHmacSha256(`portal-confirm:${await sha256(token)}:${nonce}`, secret);
  // Values are restricted to the opaque-token/base64url/hex alphabets before
  // interpolation. No script or auto-submit redeems a link on navigation.
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Continue to your portal</title><link rel="stylesheet" href="/styles.css"></head>
<body class="portal-error-body"><main class="portal-error-card">
<h1 class="portal-error-title">Continue to your portal</h1>
<p>Choose Continue to finish signing in. Opening this page does not sign you in.</p>
<form method="post" action="/api/portal/verify">
<input type="hidden" name="token" value="${token}">
<input type="hidden" name="csrf" value="${nonce}">
<input type="hidden" name="proof" value="${proof}">
<button type="submit" class="btn btn-plum">Continue</button>
</form></main></body></html>`, { headers: {
    ...confirmationHeaders(),
    'Set-Cookie': `${CONFIRM_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900`,
  } });
}

async function readPortalBodyBytes(request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function confirmationToken(request, secret) {
  const nonce = confirmationCookieNonce(request);
  if (!nonce || (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return null;
  const bytes = await readPortalBodyBytes(request);
  if (!bytes) return null;
  const form = new URLSearchParams(new TextDecoder().decode(bytes));
  if ([...form.keys()].sort().join(',') !== 'csrf,proof,token') return null;
  const token = form.get('token'), csrf = form.get('csrf'), proof = form.get('proof');
  if (!OPAQUE_TOKEN.test(token) || !CONFIRM_NONCE.test(csrf) || !/^[a-f0-9]{64}$/.test(proof)) return null;
  if (!constantTimeEqual(csrf, nonce)) return null;
  const expected = await getHmacSha256(`portal-confirm:${await sha256(token)}:${nonce}`, secret);
  return constantTimeEqual(proof, expected) ? token : null;
}

function htmlErrorPage(message) {
  return new Response(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Portal Access Error</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body class="portal-error-body">
  <div class="portal-error-card">
    <h1 class="portal-error-title">Access Link Error</h1>
    <p class="portal-error-text">${message}</p>
    <a class="portal-error-link" href="/portal.html">Go to Login Page</a>
  </div>
</body>
</html>`, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    status: 400
  });
}

function portalSessionMessage(payload, qaActor) {
  return qaActor ? JSON.stringify([payload, ...qaActor.binding]) : `session:${payload}`;
}

export async function verifiedPortalSession(request, env, data) {
  const value = portalSessionValue(request.headers.get('Cookie'));
  const secret = env.PORTAL_TOKEN_SECRET;
  if (!value || !secret) return null;
  const parts = value.split(':');
  const qa = parts.length === 4 && parts[0] === CUSTOMER_TEST_QA_SESSION_PREFIX;
  if (!qa && parts.length !== 3) return null;
  const [caregiverId, exp, signature] = qa ? parts.slice(1) : parts;
  const expiresAtMs = Number(exp);
  if (!caregiverId || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) return null;
  const actor = qa ? customerTestQaActor(request, env, data) : null;
  if (qa && (!actor || actor.caregiverId !== caregiverId || expiresAtMs > actor.expiresAtMs)) return null;
  const expected = await getHmacSha256(portalSessionMessage(parts.slice(0, -1).join(':'), actor), secret);
  if (!constantTimeEqual(expected, signature)
      || (qa && !await customerTestFixtureActive(env.LEGACY_DB, caregiverId))) return null;
  return { caregiverId, expiresAtMs };
}

async function respiteQaBoundary(request, env, data, url) {
  const qualification = readRespiteQaQualification(url, env);
  const actor = qualification && getRespiteQaActor(data, qualification);
  if (!actor || isRespiteQaStaffServiceActor(actor) || !respiteQaPortalPath(url.pathname)) return json({ok:false,error:'forbidden'},403);
  if (url.pathname === '/api/portal/logout' && request.method === 'POST') return null;
  // The control service token checks its own session and isolation: reads, bootstrap and sign-out only.
  if (actor.serviceRole === 'control' && !['GET', 'HEAD'].includes(request.method)
      && url.pathname !== RESPITE_QA_SESSION_PATH) return json({ok:false,error:'forbidden'},403);
  if (!await respiteTrialFixtureIsActive(env.LEGACY_DB, actor.caregiverId, true)) return json({ok:false,error:'forbidden'},403);
  if (url.pathname !== RESPITE_QA_SESSION_PATH) {
    const session = await verifiedPortalSession(request, env, data);
    if (!session) return json({ok:false,error:'unauthorized'},401);
    return session.caregiverId === actor.caregiverId && session.expiresAtMs <= actor.expiresAtMs
      ? null : json({ok:false,error:'forbidden'},403);
  }
  if (url.search) return json({ok:false,error:'not_found'},404);
  if (request.method === 'HEAD') return new Response(null, {headers:confirmationHeaders()});
  if (request.method === 'GET') {
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Respite QA sign-in</title>
<h1>Respite QA sign-in</h1><p>This session uses the synthetic caregiver assigned to your Access identity.</p>
<form method="post" action="${RESPITE_QA_SESSION_PATH}"><button>Open the caregiver portal</button></form></html>`, {
      headers: confirmationHeaders(),
    });
  }
  if (request.method !== 'POST' || request.headers.get('Origin') !== url.origin
      || request.headers.get('Sec-Fetch-Site') !== 'same-origin') return json({ok:false,error:'forbidden'},403);
  const expiresAtMs = Math.min(actor.expiresAtMs, Date.now() + 15 * 60 * 1000);
  const maxAge = Math.floor((expiresAtMs - Date.now()) / 1000);
  if (maxAge < 1) return json({ok:false,error:'forbidden'},403);
  const payload = `${actor.caregiverId}:${expiresAtMs}`;
  const signature = await getHmacSha256(`session:${payload}`, env.PORTAL_TOKEN_SECRET);
  return new Response(null, {status:303, headers:{
    Location:'/portal', 'Cache-Control':'no-store',
    'Set-Cookie':`portal_session=${encodeURIComponent(`${payload}:${signature}`)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`,
  }});
}

async function parseSessionCookie(request, env, data) {
  return (await verifiedPortalSession(request, env, data))?.caregiverId ?? null;
}

const profileSessionScope = 'profile-session-v1';
function matchesProfileSession(request, owner) {
  return matchesSupportSession(request, 'owner', owner, profileSessionScope, 'X-Profile-Session');
}

async function redeemToken(token, env, secret, request) {
  const tokenHash = await sha256(token);
  const ordinary = await env.LEGACY_DB
    .prepare(`SELECT caregiver_id, used, expires_at FROM portal_token WHERE token_hash = ?`)
    .bind(tokenHash).first();
  const rehearsal = ordinary ? null : await rehearsalRedemption(request, env, tokenHash);
  const tokenRow = ordinary ?? rehearsal?.row;
  if (!tokenRow) return htmlErrorPage('This access link is unrecognized or has been revoked.');
  if (tokenRow.used === 1) return htmlErrorPage('This access link has already been used.');
  const expiresAtMs = Date.parse(tokenRow.expires_at.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) return htmlErrorPage('This access link has expired (15-minute limit).');
  const caregiverId = tokenRow.caregiver_id;
  if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return htmlErrorPage('This access link is unrecognized or has been revoked.');
  // Preserve the exact one-winner claim and current identity fence. Ambiguous
  // commit metadata remains fail-closed; never reset used after an unknown save.
  const claim = rehearsal ? await rehearsal.claim() : await env.LEGACY_DB
    .prepare(`UPDATE portal_token SET used = 1 WHERE token_hash = ? AND used = 0 AND caregiver_id = ?
                  AND EXISTS (SELECT 1 FROM caregiver WHERE id = portal_token.caregiver_id AND status != 'archived')`)
    .bind(tokenHash, caregiverId).run();
  if (!claim || claim.success === false || !claim.meta || claim.meta.changes !== 1) return htmlErrorPage('This access link is unavailable or has already been used.');
  // This audit is still awaited before session issuance. A post-claim failure
  // consumes the token without a session; do not turn that uncertainty into reuse.
  await env.LEGACY_DB
    .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id) VALUES (?, 'portal.login_success', 'caregiver', ?)`)
    .bind(caregiverId, caregiverId).run();
  return issuePortalSession(request, env, caregiverId, Date.now() + 7200 * 1000);
}

async function revokePrivateSessions(request,env,data) {
  // Attempt both even if one store fails. Never acknowledge a partial sign-out.
  const outcomes = await Promise.allSettled([
    revokeWallLogin(request, env),
    closeJournal(request,env,() => verifiedPortalSession(request,env,data)),
  ]);
  if (outcomes.some(result => result.status === 'rejected')) throw Error('Session cleanup unavailable');
}

async function issuePortalSession(request, env, caregiverId, expiresAtMs, qaActor = null) {
  const qa = !!qaActor;
  const maxAge = qa ? Math.floor((expiresAtMs - Date.now()) / 1000) : 7200;
  if (maxAge < 1) return json({ ok: false, error: 'forbidden' }, 403);
  const prefix = qa ? CUSTOMER_TEST_QA_SESSION_PREFIX + ':' : '';
  const payload = `${prefix}${caregiverId}:${expiresAtMs}`;
  const signature = await getHmacSha256(portalSessionMessage(payload, qaActor), env.PORTAL_TOKEN_SECRET);
  const cookie = encodeURIComponent(`${payload}:${signature}`);
  if (portalSessionValue(request.headers.get('Cookie'))) await revokePrivateSessions(request,env);
  if (!qa) await enrollJournal(request,env,`${payload}:${signature}`,{caregiverId,expiresAtMs});
  if (!qa) await registerWallLogin(request, env, caregiverId, expiresAtMs, `${payload}:${signature}`);
  const sameSite = qa ? 'Strict' : 'Lax';
  const response = new Response(null, { status: 302, headers: { 'Cache-Control': 'no-store', Location: '/portal.html' } });
  return setPortalSession(response, request, `portal_session=${cookie}; HttpOnly; Secure; SameSite=${sameSite}; Path=/; Max-Age=${maxAge}`);
}

async function issueCustomerTestQaSession(request, env, data) {
  const actor = customerTestQaActor(request, env, data);
  if (!actor || previewPortalDisabled(env, request)) return json({ ok: false, error: 'forbidden' }, 403);
  if (!await auditCustomerTestQaLogin(env.LEGACY_DB, actor.caregiverId)) {
    return json({ ok: false, error: 'forbidden' }, 403);
  }
  const expiresAtMs = Math.min(actor.expiresAtMs, Date.now() + 15 * 60 * 1000);
  return issuePortalSession(request, env, actor.caregiverId, expiresAtMs, actor);
}

function savedResourcesEnabled(env, url) {
  return env.PORTAL_SAVED_RESOURCES_ENABLED === '1' && env.ENVIRONMENT === 'preview'
    && savedResourceOrigin(url.origin) && url.pathname === '/api/portal/saved-resources';
}

function savedResourcesProof(session, secret) {
  return getHmacSha256(`saved-resource-write:${session.caregiverId}:${session.expiresAtMs}`, secret);
}

async function changeSavedResource({ request, env, data }, operation) {
  try {
    const url = new URL(request.url);
    if (!savedResourcesEnabled(env, url)) return json({ ok: false, error: 'not_found' }, 404);
    if (previewPortalDisabled(env, request)) return previewUnavailable();
    if (url.search) return json({ ok: false, error: 'invalid_query' }, 400);
    if (request.headers.get('Origin') !== url.origin || request.headers.get('Sec-Fetch-Site') !== 'same-origin') {
      return json({ ok: false, error: 'forbidden' }, 403);
    }
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json({ ok: false, error: 'unsupported_media_type' }, 415);
    }
    const secret = env.PORTAL_TOKEN_SECRET;
    if (!secret) return json({ ok: false, error: 'auth_not_configured' }, 503);
    const session = await verifiedPortalSession(request, env, data);
    if (!session) return json({ ok: false, error: 'unauthorized' }, 401);
    const proof = request.headers.get('X-Portal-CSRF') || '';
    if (!constantTimeEqual(proof, await savedResourcesProof(session, secret))) return json({ ok: false, error: 'forbidden' }, 403);

    const bytes = await readPortalBodyBytes(request);
    if (!bytes) return json({ ok: false, error: 'invalid_body' }, 400);
    let body;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      return json({ ok: false, error: 'invalid_body' }, 400);
    }
    if (!body || Object.keys(body).length !== 1 || !isSavedResourceId(body.resource_id)) {
      return json({ ok: false, error: 'invalid_body' }, 400);
    }

    if (operation === saveResource && !findResourceCard(body.resource_id)) {
      return json({ ok: false, error: 'unavailable' }, 404);
    }
    const result = await operation(env.LEGACY_DB, session, body.resource_id);
    if (result.status === 'unauthorized') return json({ ok: false, error: 'unauthorized' }, 401);
    if (result.status === 'unavailable') return json({ ok: false, error: 'unavailable' }, 404);
    return json({ ok: true, ...result });
  } catch {
    return json({ ok: false, error: 'internal_error' }, 500);
  }
}

function dispatchJournal({request,env,data}) {
  return journalRoute(request,env,() => verifiedPortalSession(request,env,data));
}

export function onRequestPut(context) {
  if (isJournalPath(new URL(context.request.url))) return dispatchJournal(context);
  return changeSavedResource(context, saveResource);
}

export function onRequestDelete(context) {
  if (isJournalPath(new URL(context.request.url))) return dispatchJournal(context);
  return changeSavedResource(context, removeSavedResource);
}

export async function onRequestHead(context) {
  const response = await onRequestGet(context);
  return new Response(null, { status: response.status, headers: response.headers });
}

export async function onRequestGet({ request, env, data }) {
  try {
    const url = new URL(request.url);
    if (isJournalPath(url)) return dispatchJournal({request,env,data});
    const pathSegments = url.pathname.split('/').filter(Boolean);
    const action = pathSegments[pathSegments.length - 1];

    if (action === 'saved-resources' && !savedResourcesEnabled(env, url)) {
      return json({ ok: false, error: 'not_found' }, 404);
    }

    // Before secret, token, cookie or database access: existing preview bearer
    // credentials must not unlock caregiver records after this containment.
    if (isRespiteQaRequest(url, env)) {
      const refused = await respiteQaBoundary(request, env, data, url);
      if (refused) return refused;
    } else if (previewPortalDisabled(env, request)) return previewUnavailable();

    if (isRespitePath(url.pathname, 'owner')) {
      return respiteRequest({request, env, readOwnerSession: () => env.PORTAL_TOKEN_SECRET
        ? verifiedPortalSession(request, env, data) : null});
    }

    if (action === 'profile' && (env.PORTAL_PROFILE_ENABLED !== '1'
        || url.pathname !== '/api/portal/profile' || url.search)) return json({ ok: false, error: 'not_found' }, 404);

    if (action === 'support-requests') {
      const refusal = supportRequestBoundary(request, env);
      if (refusal) return json({ ok: false, error: refusal.error }, refusal.status);
    }

    const secret = env.PORTAL_TOKEN_SECRET;
    if (!secret) {
      return json({ ok: false, error: 'auth_not_configured' }, 503);
    }

    if (action === 'saved-resources') {
      const session = await verifiedPortalSession(request, env, data);
      if (!session) return json({ ok: false, error: 'unauthorized' }, 401);
      if ([...url.searchParams.keys()].some(key => key !== 'cursor') || url.searchParams.getAll('cursor').length > 1) {
        return json({ ok: false, error: 'invalid_query' }, 400);
      }
      const page = await listSavedResourcePage(env.LEGACY_DB, session, secret, url.searchParams.get('cursor'));
      if (page.status !== 'ok') return json({ ok: false, error: page.status }, page.status === 'unauthorized' ? 401 : 400);
      const csrfToken = await savedResourcesProof(session, secret);
      const items = page.items.map(item => {
        const card = item.available && findResourceCard(item.resourceId);
        return card ? { ...item, ...card } : { ...item, available: false, title: null, href: null };
      });
      return json({ ok: true, caregiverId: session.caregiverId, items, nextCursor: page.nextCursor, csrfToken });
    }

    if (action === 'verify') {
      const token = url.searchParams.get('token');
      if (!token) {
        return htmlErrorPage('Missing verification token.');
      }
      if (url.searchParams.getAll('token').length !== 1 || !OPAQUE_TOKEN.test(token)) return htmlErrorPage('This access link is unrecognized or has been revoked.');
      return await confirmationPage(request, token, secret);
    }

    if (action === 'support-requests') {
      const caregiverId = await parseSessionCookie(request, env, data);
      if (caregiverId && !await matchesSupportSession(request, 'owner', caregiverId)) return json({ ok: false, error: 'session_changed' }, 403);
      if (!caregiverId || !await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      const requests = await readOwnerSupportRequests(env.LEGACY_DB, caregiverId);
      return json({ ok: true, requests });
    }

    if (action === 'profile') {
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) return json({ ok: false, error: 'unauthorized' }, 401);
      if (!await matchesProfileSession(request, caregiverId)) return json({ ok: false, error: 'session_changed' }, 403);
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      const profile = await loadCaregiverProfile(env.LEGACY_DB, caregiverId);
      return profile ? json({ ok: true, profile, sections: PROFILE_SECTIONS }) : json({ ok: false, error: 'unauthorized' }, 401);
    }

    if (action === 'me') {
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) {
        return json({ ok: false, error: 'unauthorized' }, 401);
      }

      if (url.pathname === '/api/portal/me' && url.search === '?profile=1') {
        if (env.PORTAL_PROFILE_ENABLED !== '1') return json({ ok: false, error: 'not_found' }, 404);
        if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
        const proof = await supportSessionProof(request, 'owner', caregiverId, profileSessionScope);
        return proof ? json({ ok: true, profile: { id: caregiverId }, profile_session: proof })
          : json({ ok: false, error: 'unauthorized' }, 401);
      }

      if (url.pathname === '/api/portal/me' && url.search === '?support=1') {
        const owner = await env.LEGACY_DB.prepare("SELECT id FROM caregiver WHERE id = ? AND status != 'archived'").bind(caregiverId).first();
        if (!owner) return json({ ok: false, error: 'profile_not_found' }, 404);
        const enabled = env.PORTAL_SUPPORT_REQUEST_ENABLED === '1';
        return json({ ok: true, profile: { id: owner.id }, capabilities: { support_requests: enabled },
          ...(enabled ? {support_session: await supportSessionProof(request, 'owner', owner.id)} : {}) });
      }

      // Get profile
      const profile = await env.LEGACY_DB
        .prepare(`SELECT id, first_name, last_name, email, phone, sanctuary_member, member_since FROM caregiver WHERE id = ? AND status != 'archived'`)
        .bind(caregiverId)
        .first();

      if (!profile) {
        return json({ ok: false, error: 'profile_not_found' }, 404);
      }

      // Get grants
      const { results: grants } = await env.LEGACY_DB
        .prepare(`SELECT ga.id, ga.requested_for, ga.status, ga.created_at, aw.amount, aw.care_package, aw.outcome 
                  FROM grant_application ga 
                  LEFT JOIN award aw ON ga.id = aw.grant_application_id 
                  WHERE ga.caregiver_id = ? ORDER BY ga.created_at DESC, ga.id DESC`)
        .bind(caregiverId)
        .all();

      // Get events
      const { results: events } = await env.LEGACY_DB
        .prepare(`SELECT e.id, e.title, e.type, e.starts_at, e.location, r.status AS registration_status 
                  FROM registration r 
                  JOIN event e ON r.event_id = e.id 
                  WHERE r.caregiver_id = ? AND r.status != 'cancelled' AND e.publish_state = 'published'`)
        .bind(caregiverId)
        .all();

      const qaSamples = matchesProductionSampleCaregiver(env, profile.id, profile.email);
      // Pin the first Wall read to the very same portal login as this dashboard.
      // Eligibility, session revocation and membership are checked on every Wall call.
      const journalSession = await journalProof(request,env,caregiverId);
      const wallProof = wallPreviewEnabled(request, env) && !isRespiteQaRequest(url, env)
        && env.ALLOW_DEV_CONSOLE !== '1' && profile.sanctuary_member === 1
        ? await supportSessionProof(request, 'owner', caregiverId, wallScope) : null;

      return json({
        ok: true,
        profile,
        grants,
        events,
        ...(journalSession ? {journal_session: journalSession} : {}),
        ...(wallProof ? {wall_session: wallProof} : {}),
        ...(qaSamples ? { qa_samples: true } : {})
      });
    }

    if (action === 'journey-feedback') {
      // GET /api/portal/journey-feedback -- the signed-in caregiver's own received services
      // and their brief feedback answers (#158 increment 3). 404 unless CAREGIVER_JOURNEY=1.
      if (!journeyFeedback.journeyEnabled(env)) return json({ ok: false, error: 'not_found' }, 404);
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) return json({ ok: false, error: 'unauthorized' }, 401);
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      try {
        const result = await journeyFeedback.readPortalFeedback(env.LEGACY_DB, caregiverId);
        const { status, ...rest } = result;
        return json(rest, status);
      } catch (error) {
        if (journeyFeedback.isJourneySchemaMissing(error)) return json({ ok: false, error: 'journey_unavailable' }, 503);
        throw error;
      }
    }

    if (action === 'wellness') {
      // GET /api/portal/wellness -- the signed-in caregiver's own check-ins, whether one is due,
      // and the questions to ask.
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) {
        return json({ ok: false, error: 'unauthorized' }, 401);
      }
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) {
        return json({ ok: false, error: 'unauthorized' }, 401);
      }
      const history = await caregiverHistory(env.LEGACY_DB, caregiverId);
      const latest = history.length ? history[history.length - 1].created_at : null;
      return json({ ok: true, history, due: isCheckinDue(latest), every_days: CHECKIN_EVERY_DAYS, questions: QUESTIONS });
    }

    return json({ ok: false, error: 'not_found' }, 404);
  } catch (e) {
    console.error('portal handler error:', e instanceof Error ? e.name : typeof e);
    return json({ ok: false, error: 'internal_error' }, 500);
  }
}

export async function onRequestPost({ request, env, data }) {
  try {
    const url = new URL(request.url);
    if (isJournalPath(url)) return dispatchJournal({request,env,data});
    if (url.pathname === CUSTOMER_TEST_QA_SESSION_PATH) {
      return await issueCustomerTestQaSession(request, env, data);
    }
    const pathSegments = url.pathname.split('/').filter(Boolean);
    const action = pathSegments[pathSegments.length - 1];

    if (isRespiteQaRequest(url, env)) {
      const refused = await respiteQaBoundary(request, env, data, url);
      if (refused) return refused;
    } else if (previewPortalDisabled(env, request)) {
      // Clear locally except for a potential Customer-Test Wall or Journal session.
      if (action === 'logout') {
        await revokePrivateSessions(request,env,data);
        return setPortalSession(json({ ok: true }), request, CLEARED_SESSION_COOKIE);
      }
      return previewUnavailable();
    }

    if (isRespitePath(url.pathname, 'owner')) {
      return respiteRequest({request, env, readOwnerSession: () => env.PORTAL_TOKEN_SECRET
        ? verifiedPortalSession(request, env, data) : null});
    }

    // Profile is browser-only: strict origin plus JSON rejects simple form CSRF.
    // Keep the initial storage slice off until full source/review/TEST qualification.
    if (action === 'profile') {
      if (env.PORTAL_PROFILE_ENABLED !== '1' || url.pathname !== '/api/portal/profile' || url.search) return json({ ok: false, error: 'not_found' }, 404);
      if (request.headers.get('Origin') !== url.origin) return json({ ok: false, error: 'forbidden' }, 403);
      if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return json({ ok: false, error: 'invalid_content_type' }, 415);
    }

    // Incremental browser-origin defense for known production POST actions.
    // Compare the literal serialized value, never parse/refine a supplied origin.
    // Actual header absence preserves transport compatibility, NOT CSRF closure.
    if (action === 'login' || action === 'wellness' || action === 'logout'
        || action === 'journey-feedback' || action === 'journey-feedback-revise') {
      const origin = request.headers.get('Origin');
      if (origin !== null && (origin === 'null' || origin !== url.origin)) {
        return json({ ok: false, error: 'forbidden' }, 403);
      }
    }
    // Confirmation is deliberate browser-only POST: absence, null, duplicates
    // and off-origin spellings all refuse BEFORE body/cookie/store access.
    if (action === 'verify') {
      const origin = request.headers.get('Origin');
      if (origin === null || origin === 'null' || origin !== url.origin) {
        return json({ ok: false, error: 'forbidden' }, 403);
      }
    }

    if (action === 'support-requests') {
      const refusal = supportRequestBoundary(request, env);
      if (refusal) return json({ ok: false, error: refusal.error }, refusal.status);
    }

    const secret = env.PORTAL_TOKEN_SECRET;
    if (!secret) {
      return json({ ok: false, error: 'auth_not_configured' }, 503);
    }

    if (action === 'verify') {
      const token = await confirmationToken(request, secret);
      if (!token) return json({ ok: false, error: 'forbidden' }, 403);
      return await redeemToken(token, env, secret, request);
    }

    if (action === 'login') {
      const capture = testInboxCapture(data, request, env);
      const limited = await checkIpRequestLimit(env.LEGACY_DB, request, IP_LIMITS.portalLogin);
      if (!limited.ok) {
        return json({ ok: false, error: limited.error }, limited.status);
      }

      const body = await request.json().catch(() => ({}));
      const email = body.email;
      if (!email || typeof email !== 'string' || !email.includes('@')) {
        return json({ ok: false, error: 'invalid_email' }, 400);
      }

      const emailEnabled = canSendEmail(env);
      // Deployment-wide readiness is checked before membership lookup, so the
      // unavailable response cannot reveal whether this address is registered.
      if (!emailEnabled && !capture) {
        const reason = 'email_not_configured';
        try {
          await env.LEGACY_DB.prepare(`
            INSERT INTO audit_log (actor, action, entity, entity_id, after_json)
            VALUES ('system', 'portal.login_unavailable', 'portal_token', 'configuration', ?)
          `).bind(JSON.stringify({ reason, provider_status: 0 })).run();
        } catch (error) {
          console.error('portal configuration audit unavailable:', error instanceof Error ? error.name : typeof error);
        }
        return json({ ok: false, error: 'signin_unavailable' }, 503);
      }

      const normalizedEmail = email.toLowerCase().trim();
      if (capture && normalizedEmail !== capture.email) return json({ ok:false, error:'forbidden' },403);
      const emailHash = await sha256(normalizedEmail);

      // Basic rate limiting via audit_log
      const rateLimitRow = await env.LEGACY_DB
        .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'portal.login_requested' AND actor = ? AND at > datetime('now', '-5 minutes')`)
        .bind(emailHash)
        .first();

      if (rateLimitRow && rateLimitRow.n >= 5) {
        return json({ ok: false, error: 'rate_limited' }, 429);
      }

      // Check if a non-archived caregiver has that email
      const caregiver = await env.LEGACY_DB
        .prepare(`SELECT id, email FROM caregiver WHERE LOWER(TRIM(email)) = ? AND status != 'archived'`)
        .bind(normalizedEmail)
        .first();

      // Log audit trail login request
      await env.LEGACY_DB
        .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id) VALUES (?, 'portal.login_requested', 'portal_token', ?)`)
        .bind(emailHash, caregiver ? caregiver.id : 'anonymous')
        .run();

      const responseObj = { ok: true };

      if (caregiver) {
        // Mint a single-use, short-TTL (~15 min) opaque token
        const expiresAt = Date.now() + (capture ? 5 : 15) * 60 * 1000;
        const tokenValue = randomToken();

        const tokenHash = await sha256(tokenValue);
        const expiresAtIso = new Date(expiresAt).toISOString().replace('T', ' ').slice(0, 19);

        // Store hash in portal_token table
        if (capture) {
          if (caregiver.id !== capture.id) return json({ ok:false, error:'forbidden' },403);
          await insertCapturedToken(capture, tokenHash, expiresAtIso);
        } else {
          await env.LEGACY_DB
            .prepare(`INSERT INTO portal_token (token_hash, caregiver_id, expires_at, used) VALUES (?, ?, ?, 0)`)
            .bind(tokenHash, caregiver.id, expiresAtIso)
            .run();
        }
        if (capture) {
          const link = `${new URL(request.url).origin}/api/portal/verify?token=${encodeURIComponent(tokenValue)}`;
          await deliverCapturedToken(capture, link, tokenHash, expiresAt);
          return json({ ok:true });
        }

        // Production: email the link. The response stays the same generic { ok: true } whether or
        // not the email went, so the page never reveals who is a Legacy client.
        if (emailEnabled) {
          const origin = new URL(request.url).origin;
          const link = `${origin}/api/portal/verify?token=${encodeURIComponent(tokenValue)}`;
          const sent = await sendEmail(env, { to: caregiver.email, ...signInEmail(link) });
          const providerStatus = Number.isInteger(sent.status) ? sent.status : -1;
          const reason = sent.ok ? 'provider_accepted' : providerStatus === -1 ? 'network_error'
            : providerStatus === 0 ? 'email_not_configured' : 'provider_rejected';
          try {
            await env.LEGACY_DB
              .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES ('system', ?, 'caregiver', ?, ?)`)
              .bind(sent.ok ? 'portal.link_emailed' : 'portal.link_email_failed', caregiver.id,
                JSON.stringify({ provider_status: providerStatus, reason }))
              .run();
          } catch (error) {
            // Sending is an external side effect, not a rollbackable DB operation.
            // Audit unavailability must not reveal membership through a different response.
            console.error('portal delivery audit unavailable:', error instanceof Error ? error.name : typeof error, providerStatus);
          }
        }
      }

      return json(responseObj);
    }

    if (action === 'support-requests') {
      const caregiverId = await parseSessionCookie(request, env, data);
      if (caregiverId && !await matchesSupportSession(request, 'owner', caregiverId)) return json({ ok: false, error: 'session_changed' }, 403);
      if (!caregiverId || !await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      // Only this verified server owner reaches the writer. The writer rechecks
      // nonarchived eligibility at write time; this precheck is not a lock.
      const result = await createOwnerSupportRequest(env.LEGACY_DB, caregiverId, await readSupportRequestBody(request));
      return json(result, supportRequestStatus(result));
    }

    if (action === 'profile') {
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) return json({ ok: false, error: 'unauthorized' }, 401);
      if (!await matchesProfileSession(request, caregiverId)) return json({ ok: false, error: 'session_changed' }, 403);
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      const patch = validateProfilePatch(await readProfileBody(request));
      if (!patch) return json({ ok: false, error: 'invalid_profile' }, 400);
      const result = await saveCaregiverProfile(env.LEGACY_DB, caregiverId, patch);
      return json(result.ok ? { ok: true, revision: result.revision } : { ok: false, error: result.error }, result.status ?? 200);
    }

    if (action === 'wellness') {
      // POST /api/portal/wellness -- record a check-in for the signed-in caregiver (one a day at most).
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) {
        return json({ ok: false, error: 'unauthorized' }, 401);
      }
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) {
        return json({ ok: false, error: 'unauthorized' }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid_body' }, 400);
      }
      const checked = validateCheckin(body);
      if (!checked.ok) {
        return json({ ok: false, error: checked.error }, 400);
      }
      const recent = await env.LEGACY_DB
        .prepare(`SELECT COUNT(*) AS n FROM wellness_checkin WHERE caregiver_id = ? AND created_at > datetime('now', '-1 day')`)
        .bind(caregiverId)
        .first();
      if (recent && Number(recent.n) > 0) {
        return json({ ok: false, error: 'You already checked in today. Thank you!' }, 429);
      }
      const score = await recordCheckin(env.LEGACY_DB, caregiverId, checked.answers, checked.note);
      return json({ ok: true, score });
    }

    if (action === 'journey-feedback' || action === 'journey-feedback-revise') {
      // POST /api/portal/journey-feedback[-revise] -- the signed-in caregiver's own brief
      // feedback answer, or a compare-and-swap correction of it (#158 increment 3).
      // 404 unless CAREGIVER_JOURNEY=1; the owner always comes from the verified session.
      if (!journeyFeedback.journeyEnabled(env)) return json({ ok: false, error: 'not_found' }, 404);
      const caregiverId = await parseSessionCookie(request, env, data);
      if (!caregiverId) return json({ ok: false, error: 'unauthorized' }, 401);
      if (!await hasNonarchivedCaregiver(env.LEGACY_DB, caregiverId)) return json({ ok: false, error: 'unauthorized' }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: 'invalid_body' }, 400);
      }
      try {
        const result = action === 'journey-feedback'
          ? await journeyFeedback.createFeedback(env.LEGACY_DB, { actor: caregiverId, caregiverId,
              respondent: 'caregiver_portal', input: body })
          : await journeyFeedback.reviseFeedback(env.LEGACY_DB, { actor: caregiverId, caregiverId,
              respondent: 'caregiver_portal', input: body });
        const { status, ...rest } = result;
        return json(rest, status);
      } catch (error) {
        if (journeyFeedback.isJourneySchemaMissing(error)) return json({ ok: false, error: 'journey_unavailable' }, 503);
        throw error;
      }
    }

    if (action === 'logout') {
      await revokePrivateSessions(request,env,data);
      const caregiverId = await parseSessionCookie(request, env, data);
      
      // Audit log portal.logout
      if (caregiverId) {
        await env.LEGACY_DB
          .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id) VALUES (?, 'portal.logout', 'caregiver', ?)`)
          .bind(caregiverId, caregiverId)
          .run();
      }

      return setPortalSession(json({ ok: true }), request, CLEARED_SESSION_COOKIE);
    }

    return json({ ok: false, error: 'not_found' }, 404);
  } catch (e) {
    console.error('portal handler error:', e instanceof Error ? e.name : typeof e);
    return json({ ok: false, error: 'internal_error' }, 500);
  }
}
