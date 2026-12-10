// POST /api/intake — the single form-intake endpoint (slice 03).
// All three site forms post here with a `kind` field; slice 04 wires them up.
import { handleIntake, checkIpRequestLimit, IP_LIMITS } from './_shared.mjs';
import { isDoubleOptInEnabled } from '../_lib/newsletter-resend.mjs';

export async function onRequestPost({ request, env, waitUntil }) {
  const limited = await checkIpRequestLimit(env.LEGACY_DB, request, IP_LIMITS.intake);
  if (!limited.ok) return json({ ok: false, error: limited.error }, limited.status);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'invalid JSON' }, 400);
  }
  // Double opt-in context (#158), built only when NEWSLETTER_DOUBLE_OPTIN is on. With the flag
  // unset this is null and intake behaves exactly as before.
  const newsletter = isDoubleOptInEnabled(env) ? { env, origin: new URL(request.url).origin, waitUntil } : null;
  const result = await handleIntake(env.LEGACY_DB, body, newsletter);
  return json(result.body, result.status);
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
