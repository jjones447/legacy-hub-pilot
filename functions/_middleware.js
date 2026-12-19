import {isRespitePath, isRespiteTestOrigin} from './_lib/respite-http.mjs';
import { setVerifiedPublisher, isPublisherPayload, publisherRouteAllowed } from './_lib/publisher-identity.mjs';
import {
  NEWSLETTER_QA_PATH, newsletterQaConfiguration, newsletterQaServicePin, setNewsletterQaAccess,
} from './_lib/newsletter-customer-test-qa-auth.mjs';
import { maybeRewriteMedia } from './_media.mjs';
import { maybeRewriteContent, isRewritableRoute, renderProtectedDraftPreviewPage } from './_content.mjs';
import { getStaffMember, recordStaffSignIn, normalizeEmail } from './_lib/staff.js';
import { needsCustomerTestQaVerification, needsCustomerTestQaWriteGuard, setCustomerTestQaActor } from './_lib/customer-test-qa.mjs';
import { setVerifiedAccessStaffActor, confirmationActor } from './_lib/agent-confirmation.mjs';
import { isRespiteQaHost, isRespiteQaRequest, isRespiteQaStaffServiceActor, readRespiteQaQualification, RESPITE_QA_ORIGIN, RESPITE_QA_SESSION_PATH, respiteQaPortalPath, setRespiteQaActor } from './_lib/respite-qa-qualification.mjs';

// Root middleware: (1) baseline security headers on every response, and
// (2) fail-closed auth on the staff/agent console surfaces via real Cloudflare
// Access JWT signature verification.
//
// Replaces the earlier crude fail-closed stopgap (SEC-1/SEC-2). This VERIFIES the
// `Cf-Access-Jwt-Assertion` JWT (RS256 signature against the team's JWKS, plus
// aud/iss/exp checks) instead of trusting the header's presence — which also closes
// the *.pages.dev bypass (verification is hostname-independent).
//
// Config (set when Cloudflare Access is provisioned — see runbook):
//   CF_ACCESS_TEAM_DOMAIN  e.g. "legacy.cloudflareaccess.com"
//   CF_ACCESS_AUD          the Access application's Audience (AUD) tag
// Until BOTH are set, console surfaces stay 403 (fail closed). A non-prod escape
// (ALLOW_DEV_CONSOLE="1") lets a preview/dev environment exercise the console.

// Hostnames allowed to be indexed by search engines. Everything else — the
// staging preview host, any *.pages.dev alias, localhost — answers with
// X-Robots-Tag: noindex, nofollow, so a non-production deployment can never
// be listed as the real site (LEGACY-STAGING-NOINDEX-R1).
const PRODUCTION_HOSTNAMES = new Set([
  'caregiversanctuary.org',
  'www.caregiversanctuary.org',
]);

// Surfaces that require a verified Access identity.
//
// These are the BACK-OFFICE endpoints: every one of them returns or mutates data
// across caregivers, so none of them is ever safe to serve anonymously.
//
// registrations / followups / grants were added 2026-09-06 after an audit found them
// reachable unauthenticated in production. Each JOINs the caregiver table and returns
// first_name, last_name and email (grants also returns review_notes), and the POST
// handlers mutate state while writing an audit_log row that attributes the change to
// 'staff_console' -- so an anonymous write produced a misleading audit trail. Only
// staff.html consumes any of them, and staff.html is itself behind this guard, so
// nothing public depends on them.
//
// Deliberately NOT listed, and each for a reason:
//   /api/intake       public by design -- a caregiver submitting their own details.
//   /api/portal/*     enforces its own signed portal_session cookie, per caregiver.
//   /api/events       public event listing, no personal data.
//   /api/health       liveness only.
const CONSOLE_API_PREFIXES = [
  '/api/staff/',
  '/api/agent/',
  '/api/registrations',
  '/api/followups',
  '/api/grants',
];
// Pages serves every *.html at its pretty URL too and redirects the spelled-out
// form to it, so a console page is reachable as '/staff', '/staff/' and
// '/staff.html'. Entries keep the real file spelling —
// extractConsoleDestinations() parses this array to build the Access app, and
// it already expands each '.html' entry to its pretty form.
const CONSOLE_PAGES = ['/staff.html'];

// Normalize a trailing '/' and a trailing '.html' so one list entry covers
// every spelling Pages serves; lookalikes like '/staffing' do not normalize in.
function normalizePagePath(path) {
  let p = path;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  if (p.endsWith('.html')) p = p.slice(0, -5);
  return p;
}
const CONSOLE_PAGE_SET = new Set(CONSOLE_PAGES.map(normalizePagePath));

// Prefix match that cannot be widened by a lookalike path: '/api/grants' guards
// '/api/grants' and '/api/grants/123' but not a hypothetical '/api/grants-public'.
function matchesPrefix(path, prefix) {
  if (prefix.endsWith('/')) return path.startsWith(prefix);
  return path === prefix || path.startsWith(prefix + '/');
}

let _jwks = { url: null, keys: null, at: 0 };
const JWKS_TTL_MS = 10 * 60 * 1000;

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function b64urlToString(s) {
  return new TextDecoder().decode(b64urlToBytes(s));
}

async function fetchJwks(teamDomain, fetchImpl) {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const now = Date.now();
  if (_jwks.url === url && _jwks.keys && now - _jwks.at < JWKS_TTL_MS) return _jwks.keys;
  const resp = await fetchImpl(url, { cf: { cacheTtl: 600 } });
  if (!resp.ok) throw new Error(`jwks ${resp.status}`);
  const data = await resp.json();
  _jwks = { url, keys: data.keys || [], at: now };
  return _jwks.keys;
}

// Returns the verified payload, or null if the token is invalid for ANY reason.
export async function verifyAccessJwt(token, { teamDomain, aud, fetchImpl = fetch, now = Date.now() }) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;

  let header, payload;
  try {
    header = JSON.parse(b64urlToString(h));
    payload = JSON.parse(b64urlToString(p));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;

  const nowSec = Math.floor(now / 1000);
  if (!Number.isFinite(payload.exp) || payload.exp < nowSec) return null;
  if (Number.isFinite(payload.nbf) && payload.nbf > nowSec) return null;
  if (payload.iss !== `https://${teamDomain}`) return null;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return null;

  let keys;
  try {
    keys = await fetchJwks(teamDomain, fetchImpl);
  } catch {
    return null;
  }
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;

  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      b64urlToBytes(s),
      new TextEncoder().encode(`${h}.${p}`)
    );
  } catch {
    return null;
  }
  return ok ? payload : null;
}

const PORTAL_CONFIRMATION_CSP = "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function withSecurityHeaders(resp, hostname, pathname = '', method = '') {
  const h = new Headers(resp.headers);
  if (!PRODUCTION_HOSTNAMES.has(hostname)) {
    h.set('X-Robots-Tag', 'noindex, nofollow');
  }
  if (isRespiteQaHost(hostname) || isRespitePath(pathname, 'owner') || isRespitePath(pathname, 'staff')) {
    h.set('Cache-Control', 'no-store');
  }
  if (/\.(?:m?js|css)$/i.test(pathname) && !/\bno-store\b/i.test(h.get('Cache-Control') || '')) {
    h.set('Cache-Control', 'no-cache, must-revalidate');
  }
  h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  h.set('X-Frame-Options', 'DENY');
  h.set('X-Content-Type-Options', 'nosniff');
  // These deliberate session landings use origin-only referrers so a native
  // form POST sends its Origin without including the landing path or query.
  const sessionLanding = /^\/api\/portal\/verify\/?$/.test(pathname)
    || (RESPITE_QA_ORIGIN === `https://${hostname}` && pathname === RESPITE_QA_SESSION_PATH);
  const portalConfirmation = sessionLanding && (method === 'GET' || method === 'HEAD') && resp.status === 200
    && (h.get('Content-Type') || '').startsWith('text/html')
    && h.get('Referrer-Policy') === 'strict-origin'
    && h.get('Content-Security-Policy') === PORTAL_CONFIRMATION_CSP
    && /\bno-store\b/i.test(h.get('Cache-Control') || '');
  h.set('Referrer-Policy', portalConfirmation ? 'strict-origin' : 'no-referrer');
  h.set(
    'Content-Security-Policy',
    portalConfirmation ? PORTAL_CONFIRMATION_CSP : "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
  );
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}

function forbidden() {
  return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
}

function deactivated() {
  return new Response(
    JSON.stringify({ ok: false, error: 'deactivated', message: 'Your staff access has been turned off. Ask a Legacy admin if this is a mistake.' }),
    { status: 403, headers: { 'content-type': 'application/json' } }
  );
}

// Access identifies the person. The current staff record authorizes console access.
export async function staffGate(env, payload, now = Date.now()) {
  const email = normalizeEmail(payload?.email);
  if (!email || payload.common_name || !env.LEGACY_DB) return forbidden();
  try {
    const member = await recordStaffSignIn(env.LEGACY_DB, email, now);
    if (member?.email !== email) return forbidden();
    if (member.status === 'deactivated') return deactivated();
    if (member.status === 'active') return null;
  } catch {
    console.error('Staff status unavailable');
  }
  return forbidden();
}

export async function onRequest(context) {
  const { request, next, env } = context;
  // Server-only capability seam: wire fields and dev headers never establish this.
  context.data ||= {};
  setVerifiedAccessStaffActor(context.data, null);
  setVerifiedPublisher(context.data, false);
  const url = new URL(request.url);
  const path = url.pathname;
  const newsletterQa = newsletterQaConfiguration(env, url);
  const newsletterPin = newsletterQaServicePin(env, url);
  const accessAssertion = request.headers.get('Cf-Access-Jwt-Assertion');
  if ((newsletterQa && path === NEWSLETTER_QA_PATH) || (newsletterPin && accessAssertion)) {
    const assertion = await verifyAccessJwt(accessAssertion, {
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD,
    }).catch(() => null);
    const allowed = newsletterQa && path === NEWSLETTER_QA_PATH
      && setNewsletterQaAccess(context.data, newsletterQa, assertion);
    if (!assertion || (newsletterQa && path === NEWSLETTER_QA_PATH && !allowed)
      || (path !== NEWSLETTER_QA_PATH && assertion.common_name === newsletterPin)) {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
  }
  const qaRoute = needsCustomerTestQaVerification(request, env, url);
  const guardQaWrite = needsCustomerTestQaWriteGuard(request, env, url);
  if (qaRoute || guardQaWrite) {
    const assertion = await verifyAccessJwt(request.headers.get('Cf-Access-Jwt-Assertion'), {
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD,
    });
    const qaActor = setCustomerTestQaActor(context.data, env, url, assertion);
    if (guardQaWrite && (!assertion || (qaActor && !qaRoute))) {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
  }
  const isProtectedPreviewRender =
    matchesPrefix(path, '/api/agent/preview/page') ||
    (matchesPrefix(path, '/api/agent/preview') && url.searchParams.get('format') === 'html');
  const isDraftPreview =
    isProtectedPreviewRender ||
    (isRewritableRoute(path) &&
      (url.searchParams.has('preview_draft') || url.searchParams.has('preview_version')));
  // Retire human-facing provider aliases without redirecting webhook/API traffic
  // or origin-bound protected draft previews. The destination enforces its own
  // normal staff/caregiver authentication; no session or access is transferred.
  // Named Pages staging is an independent TEST origin; the historical custom
  // staging hostname currently aliases production and must not receive TEST users.
  const canonicalHost = {
    'legacy-hub-5qo.pages.dev': 'caregiversanctuary.org',
  }[url.hostname];
  const isPage = !/\.[a-z0-9]+$/i.test(path) || /\.html$/i.test(path);
  if (canonicalHost && isPage && !matchesPrefix(path, '/api') && !isDraftPreview && ['GET', 'HEAD'].includes(request.method)) {
    const destination = new URL(url);
    destination.protocol = 'https:';
    destination.host = canonicalHost;
    return withSecurityHeaders(new Response(null, { status: 308, headers: { Location: destination.href } }), url.hostname, path, request.method);
  }
  const isConsole =
    CONSOLE_API_PREFIXES.some((p) => matchesPrefix(path, p)) ||
    CONSOLE_PAGE_SET.has(normalizePagePath(path));

  let qaAccess;
  let qaActor;
  if (isRespiteQaRequest(url, env)) {
    const qualification = readRespiteQaQualification(url, env);
    if (!qualification || isDraftPreview
        || (path.startsWith('/api/') && !respiteQaPortalPath(path) && !isRespitePath(path, 'staff'))) {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
    qaAccess = await verifyAccessJwt(request.headers.get('Cf-Access-Jwt-Assertion'), {
      teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD,
    });
    qaActor = setRespiteQaActor(context.data, qaAccess, qualification);
    if (!qaActor || (isConsole && qaActor.email !== qualification.staffEmail)
        || (isRespiteQaStaffServiceActor(qaActor) && path.startsWith('/api/portal/'))
        || (!['GET', 'HEAD'].includes(request.method) && !path.startsWith('/api/'))) {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
  }

  const respiteTest = isRespitePath(path, 'staff') || (isRespiteTestOrigin(url, env)
    && isConsole && !path.startsWith('/api/agent/publisher/'));
  if (isConsole || isDraftPreview) {
    if (isDraftPreview && env.ENVIRONMENT !== 'preview') {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
    // Non-prod escape for console only (never grants confirmationActor or draft preview access).
    if (isConsole && !isDraftPreview && !path.startsWith('/api/agent/publisher/') && !respiteTest && env.ALLOW_DEV_CONSOLE === '1') {
      return withSecurityHeaders(await next(), url.hostname, path, request.method);
    }
    // Real verification. Fail closed until Cloudflare Access is configured.
    const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
    const aud = env.CF_ACCESS_AUD;
    if (!teamDomain || !aud) return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    const token = request.headers.get('Cf-Access-Jwt-Assertion');
    const payload = qaAccess ?? await verifyAccessJwt(token, { teamDomain, aud });
    if (!payload) return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    if (isPublisherPayload(payload, env)) {
      if (respiteTest || !publisherRouteAllowed(request, env)) return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
      setVerifiedPublisher(context.data, true);
    } else {
      if (path.startsWith('/api/agent/publisher/')) return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
      // A pinned QA service token is admitted only through its mapped, already verified QA actor.
      const actor = qaActor?.email ?? normalizeEmail(payload.email);
      const expiry = typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
      if (!respiteTest) {
        const refused = await staffGate(env, payload);
        if (refused) return withSecurityHeaders(refused, url.hostname, path, request.method);
        setVerifiedAccessStaffActor(context.data, actor, expiry);
      } else if (actor && (qaActor || !payload.common_name)) {
        try {
          const member = await getStaffMember(env.LEGACY_DB, actor);
          if (member?.status === 'active' && member.email === actor && ['staff', 'admin'].includes(member.role)) {
            setVerifiedAccessStaffActor(context.data, actor, expiry);
          }
        } catch { /* Unavailable trial Staff admission stays closed. */ }
      }
    }
    if ((isDraftPreview || respiteTest) && !confirmationActor(context.data)) {
      return withSecurityHeaders(forbidden(), url.hostname, path, request.method);
    }
    if (isProtectedPreviewRender) {
      if (typeof env?.ASSETS?.fetch !== 'function' && typeof next === 'function') {
        context.data.previewAssetFetch = (targetPagePath) =>
          next(new Request(new URL(targetPagePath, url.origin), { method: 'GET' }));
      }
      return withSecurityHeaders(
        await maybeRewriteMedia(context, await renderProtectedDraftPreviewPage(context)),
        url.hostname,
        path,
        request.method
      );
    }
    // Verified. Endpoints may now safely decode the (verified) JWT for the actor email.
  }

  return withSecurityHeaders(
    await maybeRewriteContent(context, await maybeRewriteMedia(context, await next())),
    url.hostname,
    path,
    request.method
  );
}
