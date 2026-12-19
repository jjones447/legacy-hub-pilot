// POST /api/webhooks/resend — Resend contact events for the email list (legacy-caregiver-hub #158).
// Answers 404 unless NEWSLETTER_DOUBLE_OPTIN is on, so with the flag unset nothing changes.
//
// Every request must carry a valid Svix signature made with NEWSLETTER_WEBHOOK_SECRET (the
// endpoint's whsec_ signing secret from Resend) and a timestamp within five minutes. Unsigned,
// mis-signed and stale requests get 401 before the body is parsed or the database is touched.
// A missing or unusable secret fails closed with 503.
//
// Only `contact.updated` with `unsubscribed: true` changes anything: the matching site row
// becomes unsubscribed (same audit pattern as /api/unsubscribe) and any pending sign-up for the
// address is withdrawn. It is idempotent, and a repeat delivery of the same svix-id is a no-op.
// Every other verified event is acknowledged and ignored. A Resend re-subscribe never
// re-subscribes the site row. Nothing here logs an address, signature or secret.
import { handleProviderUnsubscribe } from '../../_lib/newsletter-optin.mjs';
import { isDoubleOptInEnabled, isNewsletterD1Only, verifyResendWebhook, webhookSecretBytes } from '../../_lib/newsletter-resend.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export async function onRequestPost({ request, env }) {
  if (!isDoubleOptInEnabled(env) || isNewsletterD1Only(env)) return json({ ok: false, error: 'not_found' }, 404);
  const secretBytes = webhookSecretBytes(env.NEWSLETTER_WEBHOOK_SECRET);
  if (!secretBytes) return json({ ok: false, error: 'webhook_not_configured' }, 503);

  const id = request.headers.get('svix-id') || '';
  const timestamp = request.headers.get('svix-timestamp') || '';
  const signature = request.headers.get('svix-signature') || '';
  if (!id || !timestamp || !signature) return json({ ok: false, error: 'unauthorized' }, 401);
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413);

  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  const verified = await verifyResendWebhook({ secretBytes, id, timestamp, signature, rawBody });
  if (!verified.ok) return json({ ok: false, error: 'unauthorized' }, 401);

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) return json({ ok: false, error: 'invalid_json' }, 400);

  const data = event.data && typeof event.data === 'object' ? event.data : {};
  if (event.type !== 'contact.updated' || data.unsubscribed !== true || typeof data.email !== 'string') {
    return json({ ok: true, ignored: true });
  }
  try {
    const result = await handleProviderUnsubscribe(env.LEGACY_DB, { email: data.email, eventId: id });
    return json(result.duplicate ? { ok: true, duplicate: true } : { ok: true });
  } catch (e) {
    console.error('/api/webhooks/resend POST failed:', e instanceof Error ? e.name : typeof e);
    // 500 lets Resend retry the delivery later.
    return json({ ok: false, error: 'internal' }, 500);
  }
}
