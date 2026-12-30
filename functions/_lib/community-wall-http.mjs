import {confirmationActor, verifiedAccessStaffExpiry} from './agent-confirmation.mjs';
import {portalSessionValue, supportSessionProof, matchesSupportSession} from './support-session-proof.mjs';
import {readSupportRequestBody} from './portal-support-request-http.mjs';
import {TEST_INBOX_ORIGIN} from './portal-test-inbox.mjs';
import {isPreviewMailOptIn} from './email.js';
import {isRespiteQaRequest} from './respite-qa-qualification.mjs';
import {wallSessionDigest, wallScope as scope} from './community-wall-session.mjs';
import {changeWall, readWall} from './community-wall-store.mjs';

const sessionHeader = 'X-Wall-Session';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reportReasons = new Set(['spam', 'harassment', 'privacy', 'crisis', 'other']);
const removalReasons = new Set(['spam', 'safety', 'guidelines']);

function reply(status, body) {
  return new Response(JSON.stringify({ok: status < 400, ...body}), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// Number.isSafeInteger alone cannot distinguish 1 from 1.0 or a rounded
// decimal. Require the raw JSON revision token to be unsigned decimal digits.
// If the runtime lacks reviver source metadata, refuse revisioned commands.
function wallValue(key, value, context) {
  if (key === 'revision' && typeof value === 'number' &&
      !/^(?:0|[1-9][0-9]*)$/.test(context?.source ?? '')) return null;
  return value;
}

function command(input, staff) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const keys = Object.keys(input).sort().join(',');
  const {action, id, reason, request_id} = input;
  if (!staff && action === 'post') {
    if (keys !== 'action,body,guidelines_accepted,request_id' || input.guidelines_accepted !== true ||
        typeof request_id !== 'string' || !/^[a-zA-Z0-9_-]{16,80}$/.test(request_id) ||
        typeof input.body !== 'string') return null;
    const body = input.body.trim();
    // Plain text only. Consumers must render with textContent, never as markup.
    if (!/[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(body) ||
        [...body].length > 2000 ||
        /[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\p{Cs}]/u.test(body)) return null;
    return {action, request_id, body};
  }
  if (typeof id !== 'string' || !uuid.test(id)) return null;
  if (staff && Number.isSafeInteger(input.revision) && input.revision >= 0 &&
      input.revision < Number.MAX_SAFE_INTEGER) {
    if ((action === 'hide' || action === 'remove') &&
        keys === 'action,id,reason,revision' && removalReasons.has(reason)) {
      return {action, id, reason, revision: input.revision};
    }
    if (action === 'restore' && keys === 'action,id,revision') {
      return {action, id, revision: input.revision};
    }
  }
  if (keys === 'action,id' && (staff ? action === 'dismiss' : ['hide', 'delete'].includes(action))) {
    return {action, id};
  }
  if (!staff && keys === 'action,id,reason' && action === 'report' && reportReasons.has(reason)) {
    return {action, id, reason};
  }
  return null;
}

async function authenticate(context, readSession) {
  const {request, env, data} = context;
  if (readSession) {
    // Require the ordinary signed portal identity. No expansion of the
    // restricted service QA identity to additional routes.
    const value = portalSessionValue(request.headers.get('Cookie'));
    if (!env.PORTAL_TOKEN_SECRET || value.split(':').length !== 3) return null;
    const session = await readSession(request, env, data);
    return session && {staff: false, id: session.caregiverId, expiresAtMs: session.expiresAtMs,
      digest: await wallSessionDigest(value)};
  }
  // Access identity comes exclusively from root middleware, not a wire field.
  const id = confirmationActor(data);
  const expiresAtMs = verifiedAccessStaffExpiry(data);
  return id && expiresAtMs > Date.now() && request.headers.get('Cf-Access-Jwt-Assertion')
    ? {staff: true, id, expiresAtMs} : null;
}

export async function wallRequest(context, readSession) {
  const {request, env} = context;
  try {
    const url = new URL(request.url);
    const path = readSession ? '/api/portal/community-wall' : '/api/staff/community-wall';
    if (env.PORTAL_COMMUNITY_WALL_ENABLED !== '1' || env.ENVIRONMENT !== 'preview' ||
        url.origin !== TEST_INBOX_ORIGIN || url.pathname !== path || env.ALLOW_DEV_CONSOLE === '1' ||
        isRespiteQaRequest(url, env) || !isPreviewMailOptIn(env)) {
      return reply(404, {error: 'not_found'});
    }
    const writing = request.method === 'POST';
    if (!writing && request.method !== 'GET') return reply(405, {error: 'method_not_allowed'});
    const before = url.searchParams.get('before');
    const afterReport = url.searchParams.get('afterReport');
    const reviewHidden = url.searchParams.get('reviewHidden');
    const reviewPosts = !readSession && url.searchParams.get('reviewPosts') === '1';
    if (url.search) {
      const allowed = new URLSearchParams();
      if (reviewPosts) allowed.set('reviewPosts', '1');
      if (uuid.test(before)) allowed.set('before', before);
      if (!readSession && !reviewPosts && uuid.test(afterReport)) allowed.set('afterReport', afterReport);
      if (!readSession && !allowed.size && uuid.test(reviewHidden)) allowed.set('reviewHidden', reviewHidden);
      // Reject duplicate, encoded, extra and mixed review/list parameters.
      if (writing || url.search !== '?' + allowed) return reply(400, {error:'invalid_query'});
    }
    const origin = request.headers.get('Origin');
    if (request.headers.get('Sec-Fetch-Site') !== 'same-origin' ||
        ((writing || origin !== null) && origin !== url.origin)) return reply(403, {error: 'forbidden'});
    if (writing && request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply(415, {error: 'invalid_content_type'});
    }
    const actor = await authenticate(context, readSession);
    if (!actor) return reply(401, {error: 'unauthorized'});
    const role = actor.staff ? 'staff' : 'owner';
    if (writing) {
      if (!await matchesSupportSession(request, role, actor.id, scope, sessionHeader)) {
        return reply(403, {error: 'session_changed'});
      }
      const declared = request.headers.get('Content-Length');
      if (request.headers.has('Content-Encoding') ||
          (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 8192))) {
        return reply(400, {error: 'invalid_request'});
      }
      const cmd = command(await readSupportRequestBody(request, 8192, wallValue), actor.staff);
      if (!cmd) return reply(400, {error: 'invalid_request'});
      const {status, ...result} = await changeWall(env.LEGACY_DB, actor, cmd);
      return reply(status, result);
    }
    const {status, ...result} = await readWall(env.LEGACY_DB, actor, {before, afterReport, reviewHidden, reviewPosts});
    if (status !== 200) return reply(status, result);
    const proof = await supportSessionProof(request, role, actor.id, scope);
    if (!proof || actor.expiresAtMs <= Date.now()) return reply(403, {error: 'session_changed'});
    return reply(200, {...result, proof});
  } catch {
    // No post, author, report, cookie, SQL exception or credential in output.
    return reply(503, {error: 'unavailable'});
  }
}
