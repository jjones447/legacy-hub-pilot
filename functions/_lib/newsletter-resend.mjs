// Email list double opt-in: Resend contact sync and webhook signature checks (legacy-caregiver-hub #158).
// No handler exports, so Pages creates no route here.
//
// Everything here is off unless NEWSLETTER_DOUBLE_OPTIN is '1' or 'true'. With the flag unset
// the site behaves exactly as phase 1: no confirmation email, no Resend contact call, and the
// confirm and webhook endpoints answer 404.
//
// Contact calls use NEWSLETTER_RESEND_API_KEY (a contacts-capable key), never the sending-only
// EMAIL_API_KEY. They are best effort: they never throw, and a failure is logged with the step
// name and HTTP status only, never an address, key or token.
//
// API references (checked 2026-12-10 through Context7 against resend.com/docs and docs.svix.com):
//   POST  /contacts                               create a contact { email, first_name, unsubscribed }
//   PATCH /contacts/{id|email}                    update a contact, e.g. { unsubscribed: true }
//   POST  /contacts/{id|email}/segments/{segment} add an existing contact to a segment
//   Webhooks are signed by Svix: HMAC-SHA256 over `${svix-id}.${svix-timestamp}.${raw body}` with
//   the base64 part of the whsec_ secret; svix-signature holds space-separated `v1,<base64>`.

const RESEND_API = 'https://api.resend.com';
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

function flagOn(value) {
  const flag = String(value ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true';
}

export function isDoubleOptInEnabled(env) {
  return !!env && flagOn(env.NEWSLETTER_DOUBLE_OPTIN);
}

export function isNewsletterD1Only(env) {
  return env?.NEWSLETTER_D1_ONLY === '1';
}

// Contact sync needs the flag, a contacts key and a segment. Never from a development build.
export function isContactSyncReady(env) {
  return isDoubleOptInEnabled(env)
    && !isNewsletterD1Only(env)
    && env.ENVIRONMENT !== 'development'
    && !!String(env.NEWSLETTER_RESEND_API_KEY || '').trim()
    && !!String(env.NEWSLETTER_SEGMENT_ID || '').trim();
}

function logFailure(step, status) {
  console.error('newsletter contact sync failed:', step, status);
}

async function call(env, method, path, body, fetchImpl) {
  try {
    const res = await fetchImpl(RESEND_API + path, {
      method,
      headers: {
        authorization: `Bearer ${String(env.NEWSLETTER_RESEND_API_KEY).trim()}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: !!res?.ok, status: Number.isInteger(res?.status) ? res.status : -1 };
  } catch {
    return { ok: false, status: -1 };
  }
}

const contactPath = (email) => `/contacts/${encodeURIComponent(email)}`;

// After a confirmed sign-up: make sure the contact exists and is subscribed, then add it to the
// configured segment. Returns { ok, step, status } and never throws.
export async function syncConfirmedContact(env, { email, firstName = null }, fetchImpl = fetch) {
  if (!isContactSyncReady(env) || !email) return { ok: false, step: 'not_configured', status: 0 };
  const segment = String(env.NEWSLETTER_SEGMENT_ID).trim();
  const fields = { unsubscribed: false, ...(firstName ? { first_name: firstName } : {}) };
  let result = await call(env, 'POST', '/contacts', { email, ...fields }, fetchImpl);
  if (!result.ok && result.status >= 400 && result.status < 500 && result.status !== 401 && result.status !== 403) {
    // The address may already be a contact (for example added by hand in Resend). The person
    // has just confirmed, so update that contact instead.
    result = await call(env, 'PATCH', contactPath(email), fields, fetchImpl);
  }
  if (!result.ok) {
    logFailure('contact_upsert', result.status);
    return { ok: false, step: 'contact_upsert', status: result.status };
  }
  const added = await call(env, 'POST', `${contactPath(email)}/segments/${encodeURIComponent(segment)}`, undefined, fetchImpl);
  if (!added.ok) {
    logFailure('segment_add', added.status);
    return { ok: false, step: 'segment_add', status: added.status };
  }
  return { ok: true, step: 'done', status: added.status };
}

// After a site unsubscribe: mark the Resend contact unsubscribed. A contact Resend does not know
// (404) is already as good as unsubscribed.
export async function syncUnsubscribedContact(env, email, fetchImpl = fetch) {
  if (!isContactSyncReady(env) || !email) return { ok: false, step: 'not_configured', status: 0 };
  const result = await call(env, 'PATCH', contactPath(email), { unsubscribed: true }, fetchImpl);
  if (result.ok || result.status === 404) return { ok: true, step: 'done', status: result.status };
  logFailure('contact_unsubscribe', result.status);
  return { ok: false, step: 'contact_unsubscribe', status: result.status };
}

// ---------- Webhook signature (Svix) ----------

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The signing key is the base64 part after `whsec_`. Returns null if the secret is unusable.
export function webhookSecretBytes(secret) {
  const text = String(secret || '').trim();
  if (!text) return null;
  const encoded = text.startsWith('whsec_') ? text.slice('whsec_'.length) : text;
  try {
    const bytes = base64ToBytes(encoded);
    return bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

export async function svixSignature(secretBytes, id, timestamp, rawBody) {
  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${rawBody}`));
  return bytesToBase64(new Uint8Array(mac));
}

// Returns { ok: true } or { ok: false, reason } where reason is 'missing_headers', 'stale' or
// 'bad_signature'. nowSeconds is injectable for tests.
export async function verifyResendWebhook({ secretBytes, id, timestamp, signature, rawBody, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!id || !timestamp || !signature || id.length > 200 || signature.length > 2000) return { ok: false, reason: 'missing_headers' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'missing_headers' };
  if (Math.abs(nowSeconds - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return { ok: false, reason: 'stale' };
  const expected = await svixSignature(secretBytes, id, timestamp, rawBody);
  let match = false;
  for (const part of signature.split(' ')) {
    const comma = part.indexOf(',');
    if (comma < 0 || part.slice(0, comma) !== 'v1') continue;
    if (constantTimeEqual(part.slice(comma + 1), expected)) match = true;
  }
  return match ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
