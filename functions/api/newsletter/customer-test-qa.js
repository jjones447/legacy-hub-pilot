import { NEWSLETTER_QA_PATH, newsletterQaAccess, newsletterQaConfiguration } from '../../_lib/newsletter-customer-test-qa-auth.mjs';
import { TEST_INBOX_ORIGIN } from '../../_lib/portal-test-inbox.mjs';
import {
  CONFIRM_PATH, confirmPendingSubscriber, handleNewsletterDoubleOptIn, isConfirmToken,
} from '../../_lib/newsletter-optin.mjs';
import { handleUnsubscribe, isUnsubscribeToken } from '../../_lib/newsletter.mjs';
import { captureNewsletterTestSend, NEWSLETTER_TEST_PATH } from '../../_lib/newsletter-test-send.mjs';

const SOURCE = 'newsletter_customer_test_qa';

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function requireEvidence(condition) {
  if (!condition) throw new Error('Newsletter synthetic QA evidence incomplete');
}

async function requestHasNoBody(request) {
  if (request.body === null) return true;
  const reader = request.body.getReader();
  try {
    // workerd represents network POSTs with an empty stream even when no body was sent.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value.byteLength > 0) {
        await reader.cancel();
        return false;
      }
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

function captureMessages(email, messages) {
  return async (url, init) => {
    requireEvidence(url === 'https://api.resend.com/emails' && init.method === 'POST');
    const message = JSON.parse(init.body);
    requireEvidence(Array.isArray(message.to) && message.to.length === 1 && message.to[0] === email);
    messages.push(message);
    return { ok: true, status: 200 };
  };
}

async function scenario(db, config, expiry, email) {
  const messages = [];
  const capture = captureMessages(email, messages);
  // This local object is never used by a network transport. The actual mail key is never read.
  const inert = {
    LEGACY_DB: db, ENVIRONMENT: 'preview', NEWSLETTER_D1_ONLY: '1', NEWSLETTER_DOUBLE_OPTIN: '1',
    NEWSLETTER_TEST_SEND_ENABLED: '1', NEWSLETTER_TEST_ORIGIN: TEST_INBOX_ORIGIN,
    NEWSLETTER_TEST_RECIPIENT: email, NEWSLETTER_PREVIEW_ALLOWLIST: email,
    PORTAL_PREVIEW_MAIL_ENABLED: '1', EMAIL_API_KEY: 'synthetic-capture-only',
  };
  const capturedSend = () => captureNewsletterTestSend(new Request(TEST_INBOX_ORIGIN + NEWSLETTER_TEST_PATH, {
    method: 'POST', headers: { Origin: TEST_INBOX_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: crypto.randomUUID(), subject: 'Synthetic QA', text: 'Synthetic test newsletter.' }),
  }), inert, { actor: config.staff, expiry }, capture);

  const optIn = await handleNewsletterDoubleOptIn(db, {
    kind: 'newsletter', source: SOURCE, external_ref: config.id, email,
  }, { env: inert, origin: TEST_INBOX_ORIGIN, fetchImpl: capture, simulated: true });
  requireEvidence(optIn.status === 200 && messages.length === 1);
  const pending = await db.prepare(
    'SELECT id FROM email_subscriber_pending WHERE email=? AND source=? AND external_ref=?',
  ).bind(email, SOURCE, config.id).first();
  requireEvidence(pending?.id);

  const confirmPrefix = TEST_INBOX_ORIGIN + CONFIRM_PATH + '?token=';
  const confirmLink = messages[0].text.split('\n').find(line => line.startsWith(confirmPrefix));
  const token = confirmLink?.slice(confirmPrefix.length);
  requireEvidence(isConfirmToken(token) && messages[0].html.includes(confirmLink));
  const confirmed = await confirmPendingSubscriber(db, token, { recipientAllowed: address => address === email });
  requireEvidence(confirmed.status === 'confirmed' && confirmed.subscriber.email === email);
  const sent = await capturedSend();
  requireEvidence(sent.ok && (await sent.json()).ok === true && messages.length === 2);

  const unsubscribePrefix = '<' + TEST_INBOX_ORIGIN + '/unsubscribe.html?token=';
  const header = messages[1].headers?.['List-Unsubscribe'];
  const unsubscribe = header?.startsWith(unsubscribePrefix) && header.endsWith('>')
    ? header.slice(unsubscribePrefix.length, -1) : null;
  requireEvidence(isUnsubscribeToken(unsubscribe));
  requireEvidence((await handleUnsubscribe(db, { token: unsubscribe })).body.ok);
  const row = await db.prepare('SELECT status FROM email_subscriber WHERE id = ? AND email = ?')
    .bind(confirmed.subscriber.id, email).first();
  requireEvidence(row?.status === 'unsubscribed');
  const refused = await capturedSend();
  requireEvidence(refused.status === 409 && (await refused.json()).error === 'test_recipient_unavailable'
    && messages.length === 2);
}

export async function onRequestPost({ request, env, data }) {
  const url = new URL(request.url);
  const config = newsletterQaConfiguration(env, url);
  if (!config || url.pathname !== NEWSLETTER_QA_PATH || url.search) {
    return reply(404, { ok: false, error: 'not_found' });
  }
  const access = newsletterQaAccess(data, config);
  if (!access || request.headers.get('Origin') !== TEST_INBOX_ORIGIN
    || request.headers.get('Sec-Fetch-Site') !== 'same-origin' || !await requestHasNoBody(request)) {
    return reply(403, { ok: false, error: 'forbidden' });
  }
  const db = env.LEGACY_DB;
  try {
    if (!await db.prepare("SELECT 1 FROM staff_member WHERE email=? AND role='admin' AND status='active'")
      .bind(config.staff).first()) return reply(403, { ok: false, error: 'forbidden' });

    // The pinned run ID gives one attempt under this approval and owns exactly one derived address.
    const email = `newsletter-${config.id}@customer-test.test`;
    const claim = await db.prepare(`
      INSERT INTO audit_log (actor, action, entity, entity_id)
      SELECT ?, 'newsletter.qa_attempt', 'newsletter_qa', ?
      WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action='newsletter.qa_attempt'
        AND entity='newsletter_qa' AND entity_id=?)
      AND NOT EXISTS (SELECT 1 FROM email_subscriber_pending WHERE email=?)
      AND NOT EXISTS (SELECT 1 FROM email_subscriber WHERE email=?)
      AND EXISTS (SELECT 1 FROM staff_member WHERE email=? AND role='admin' AND status='active')
      AND ? > unixepoch('now') * 1000
    `).bind(config.staff, config.id, config.id, email, email, config.staff, access.expiry).run();
    if (claim?.success !== true || claim.meta?.changes !== 1) return reply(409, { ok: false, error: 'qa_attempt_unavailable' });

    try {
      await scenario(db, config, access.expiry, email);
    } finally {
      // Keep audit rows. A partial run can only remove records that carry its exact ownership tuple.
      for (const table of ['email_subscriber_pending', 'email_subscriber']) {
        const deletion = await db.prepare(`DELETE FROM ${table} WHERE email=? AND source=? AND external_ref=?`)
          .bind(email, SOURCE, config.id).run();
        requireEvidence(deletion?.success === true && deletion.meta?.changes <= 1);
        const remaining = await db.prepare(`SELECT 1 FROM ${table} WHERE email=? AND source=? AND external_ref=?`)
          .bind(email, SOURCE, config.id).first();
        requireEvidence(!remaining);
      }
    }
    return reply(200, { ok: true, confirmation: 'captured', test_send: 'captured',
      post_unsubscribe: 'refused', fixture: 'removed' });
  } catch {
    return reply(503, { ok: false, error: 'qa_unconfirmed' });
  }
}
