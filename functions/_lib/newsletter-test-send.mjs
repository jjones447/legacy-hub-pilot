import { confirmationActor, verifiedAccessStaffExpiry } from './agent-confirmation.mjs';
import { canSendEmail, escapeHtml, sendEmail } from './email.js';
import { isConfirmRecipientAllowed, isNewsletterPreviewOrigin } from './newsletter-optin.mjs';
import { isDoubleOptInEnabled, isNewsletterD1Only } from './newsletter-resend.mjs';
import {
  isUnsubscribeToken, NEWSLETTER_FOOTER_ADDRESS, NEWSLETTER_ORGANIZATION_NAME, normalizeSubscriberEmail,
} from './newsletter.mjs';
import { readSupportRequestBody } from './portal-support-request-http.mjs';

export const NEWSLETTER_TEST_PATH = '/api/staff/newsletter-test';
const ATTEMPT = 'newsletter.test_attempt';
const ENTITY = 'newsletter_test';
// 4,120 UTF-16 code units can each take six bytes when JSON-escaped, plus the fields and UUID.
const MAX_TEST_JSON_BYTES = 25 * 1024;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTIVE_ADMIN = "SELECT 1 FROM staff_member WHERE email = ? AND role = 'admin' AND status = 'active'";
const confirmedRecipient = `
  s.email = ? AND s.status = 'subscribed' AND s.unsubscribed_at IS NULL
  AND EXISTS (SELECT 1 FROM audit_log
    WHERE action = 'newsletter.confirm' AND entity = 'email_subscriber' AND entity_id = s.id)
`;

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export async function newsletterTestSend({ request, env, data }) {
  return testSend(request, env, confirmationActor(data), verifiedAccessStaffExpiry(data));
}

// Internal-only entry point. Its caller has verified the dedicated QA Access assertion and
// passed an inert capture transport. This never sets the general Staff authentication context.
export function captureNewsletterTestSend(request, env, { actor, expiry }, capture) {
  if (typeof capture !== 'function') throw new Error('Missing QA capture transport');
  return testSend(request, env, actor, expiry, capture);
}

async function testSend(request, env, actor, expiry, capture) {
  const url = new URL(request.url);
  const to = normalizeSubscriberEmail(env.NEWSLETTER_TEST_RECIPIENT);
  if (url.search || !isNewsletterD1Only(env) || !isDoubleOptInEnabled(env)
    || env.NEWSLETTER_TEST_SEND_ENABLED !== '1' || !isNewsletterPreviewOrigin(env, url.origin)
    || !canSendEmail(env) || !isConfirmRecipientAllowed(env, to, url.origin)) {
    return reply(404, { ok: false, error: 'not_found' });
  }
  const db = env.LEGACY_DB;
  if (!actor || !expiry || expiry <= Date.now() || !await db.prepare(ACTIVE_ADMIN).bind(actor).first()) {
    return reply(403, { ok: false, error: 'forbidden' });
  }
  if (request.method === 'GET') return reply(200, { ok: true });
  if (request.headers.get('Origin') !== url.origin
    || ![null, 'same-origin'].includes(request.headers.get('Sec-Fetch-Site'))) {
    return reply(403, { ok: false, error: 'forbidden' });
  }
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply(415, { ok: false, error: 'invalid_content_type' });
  }
  const body = await readSupportRequestBody(request, MAX_TEST_JSON_BYTES);
  const subject = typeof body?.subject === 'string' ? body.subject.trim() : '';
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!body || Object.keys(body).sort().join(',') !== 'request_id,subject,text'
    || typeof body.request_id !== 'string' || !UUID_V4.test(body.request_id)
    || !subject || subject.length > 120 || /[\u0000-\u001f\u007f]/.test(subject)
    || !text || text.length > 4000) {
    return reply(400, { ok: false, error: 'invalid_test_message' });
  }
  const readRecipient = () => db.prepare(`
    SELECT s.unsubscribe_token FROM email_subscriber s WHERE ${confirmedRecipient}
  `).bind(to).first();
  if (!isUnsubscribeToken((await readRecipient())?.unsubscribe_token)) {
    return reply(409, { ok: false, error: 'test_recipient_unavailable' });
  }

  // Claim the request once, even if the provider accepted it and the response was lost. Require
  // a live admin and a confirmed D1 row at claim time. Throttle across all test-send operators.
  const attempt = capture ? 'newsletter.qa_test_attempt' : ATTEMPT;
  const claim = await db.prepare(`
    INSERT INTO audit_log (actor, action, entity, entity_id)
    SELECT ?, ?, ?, ?
    WHERE EXISTS (${ACTIVE_ADMIN}) AND ? > unixepoch('now') * 1000
      AND EXISTS (SELECT 1 FROM email_subscriber s WHERE ${confirmedRecipient})
      AND NOT EXISTS (SELECT 1 FROM audit_log WHERE action = ? AND entity = ?
        AND (entity_id = ? OR at >= datetime('now', '-60 seconds')))
  `).bind(actor, attempt, ENTITY, body.request_id, actor, expiry, to, attempt, ENTITY, body.request_id).run();
  if (claim?.success !== true || claim.meta?.changes !== 1) {
    return reply(409, { ok: false, error: 'test_not_available' });
  }
  const recipient = await readRecipient();
  if (!isUnsubscribeToken(recipient?.unsubscribe_token) || expiry <= Date.now()) {
    return reply(409, { ok: false, error: 'test_not_available' });
  }

  const unsubscribeUrl = `${url.origin}/unsubscribe.html?token=${recipient.unsubscribe_token}`;
  const sent = await sendEmail(env, {
    to, subject: `[TEST] ${subject}`,
    text: `${text}\n\n${NEWSLETTER_ORGANIZATION_NAME}\n${NEWSLETTER_FOOTER_ADDRESS}\nUnsubscribe: ${unsubscribeUrl}`,
    html: `<p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p><p>${escapeHtml(NEWSLETTER_ORGANIZATION_NAME)}<br>${escapeHtml(NEWSLETTER_FOOTER_ADDRESS)}<br><a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a></p>`,
    unsubscribeUrl, idempotencyKey: `legacy-newsletter-test/${body.request_id}`,
  }, capture);
  try {
    await db.prepare(`
      INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES (?, ?, ?, ?, ?)
    `).bind(actor, capture ? 'newsletter.qa_test_capture' : sent.ok ? 'newsletter.test_accepted' : 'newsletter.test_failed',
      ENTITY, body.request_id, JSON.stringify(capture ? { captured: sent.ok } : { provider_status: sent.status })).run();
  } catch {
    // The durable attempt still prevents a second send with this request ID.
    console.error('newsletter test delivery audit unavailable');
  }
  return sent.ok ? reply(200, { ok: true }) : reply(502, { ok: false, error: 'test_delivery_unconfirmed' });
}
