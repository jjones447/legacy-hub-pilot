// /api/newsletter/confirm — the link in the double opt-in email (legacy-caregiver-hub #158).
// Answers 404 unless NEWSLETTER_DOUBLE_OPTIN is on, so with the flag unset nothing changes.
//
// GET  ?token=<64 hex>  shows a small page with a Confirm button. Opening the link changes
//                       nothing, so an email link scanner cannot confirm anyone.
// POST token=<64 hex>   (native form post) confirms once, rate limited per client address like
//                       /api/unsubscribe. Unknown, expired and used links all get the same page.
//
// The token is the only credential. It is never logged, echoed in a response other than the
// person's own confirm form, or written to the audit log. The confirmed address is never shown.
import { checkIpRequestLimit, IP_LIMITS } from '../_shared.mjs';
import { confirmPendingSubscriber, isConfirmRecipientAllowed, isConfirmToken, isNewsletterPreviewOrigin, purgeStalePending, CONFIRM_PATH } from '../../_lib/newsletter-optin.mjs';
import { isDoubleOptInEnabled, isContactSyncReady, isNewsletterD1Only, syncConfirmedContact } from '../../_lib/newsletter-resend.mjs';
import { NEWSLETTER_ORGANIZATION_NAME } from '../../_lib/newsletter.mjs';

const MAX_FORM_BYTES = 512;

function headers() {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex, nofollow',
  };
}

function page(title, bodyHtml, status = 200) {
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>${title} &mdash; Legacy Home &amp; Respite Care Foundation</title><link rel="stylesheet" href="/styles.css"></head>
<body class="portal-error-body"><main class="portal-error-card">
<h1 class="portal-error-title">${title}</h1>
${bodyHtml}
<p><a href="/index.html">Return to the home page</a></p>
</main></body></html>`, { status, headers: headers() });
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

function confirmationEnabled(request, env) {
  return isDoubleOptInEnabled(env) && (!isNewsletterD1Only(env)
    || env.ENVIRONMENT === 'production' || isNewsletterPreviewOrigin(env, new URL(request.url).origin));
}

const invalidPage = () => page('This link has expired',
  '<p>This confirmation link has expired or was already used. If you still want Legacy emails, please join the email list again from the home page and use the newest link we send.</p>', 400);

export async function onRequestGet({ request, env }) {
  if (!confirmationEnabled(request, env)) return notFound();
  const tokens = new URL(request.url).searchParams.getAll('token');
  const token = tokens.length === 1 ? tokens[0] : '';
  if (!isConfirmToken(token)) {
    return page('This link is incomplete', '<p>Please use the full link from the email we sent you. If it still does not work, join the email list again from the home page.</p>', 400);
  }
  // The token is 64 lowercase hex characters (checked above), so it is safe to place in markup.
  return page('Confirm your email', `<p>Press Confirm to join the ${NEWSLETTER_ORGANIZATION_NAME.replace(/&/g, '&amp;')} email list. Opening this page does not sign you up.</p>
<form method="post" action="${CONFIRM_PATH}">
<input type="hidden" name="token" value="${token}">
<button type="submit" class="btn btn-plum">Confirm</button>
</form>`);
}

async function readFormToken(request) {
  const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return null;
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_FORM_BYTES) return null;
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) return null;
  const form = new URLSearchParams(text);
  if ([...form.keys()].join(',') !== 'token') return null;
  return form.get('token');
}

export async function onRequestPost({ request, env, waitUntil }) {
  if (!confirmationEnabled(request, env)) return notFound();
  const limited = await checkIpRequestLimit(env.LEGACY_DB, request, IP_LIMITS.newsletterConfirm);
  if (!limited.ok) {
    return page('Please try again later', '<p>We could not confirm right now. Please wait a little while and open the link again.</p>', limited.status);
  }
  let result;
  try {
    // Bounded retention sweep on every confirm request (SEC2 condition 3).
    await purgeStalePending(env.LEGACY_DB);
    const token = await readFormToken(request);
    const origin = new URL(request.url).origin;
    result = await confirmPendingSubscriber(env.LEGACY_DB, token, {
      recipientAllowed: email => !isNewsletterD1Only(env) || isConfirmRecipientAllowed(env, email, origin),
    });
  } catch (e) {
    console.error('/api/newsletter/confirm POST failed:', e instanceof Error ? e.name : typeof e);
    return page('Something went wrong', '<p>We could not confirm right now. Please try the link again in a few minutes.</p>', 500);
  }
  if (result.status !== 'confirmed') return invalidPage();

  if (isContactSyncReady(env)) {
    const sync = syncConfirmedContact(env, { email: result.subscriber.email, firstName: result.subscriber.first_name }).catch(() => {});
    if (typeof waitUntil === 'function') waitUntil(sync);
    else await sync;
  }
  return page('You are on the list', '<p>Thank you for confirming. You will receive occasional emails from Legacy, and you can unsubscribe anytime.</p>');
}
