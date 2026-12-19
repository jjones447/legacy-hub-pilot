// Email list double opt-in (legacy-caregiver-hub #158, candidate schema 0023).
// Pure logic over a D1-shaped binding. No handler exports, so Pages creates no route here.
//
// Only used when NEWSLETTER_DOUBLE_OPTIN is on. A public sign-up then waits in
// email_subscriber_pending until the person proves they own the address by pressing Confirm
// on the emailed link. Confirming moves the row into email_subscriber as 'subscribed'.
//
// Invariants carried over from phase 1 (#302 review):
// - Every accepted sign-up answers the same 200 { ok: true, confirm: true }: new, pending,
//   already subscribed or previously unsubscribed are indistinguishable. The email is sent after the
//   response where the runtime allows it (waitUntil), so timing does not tell them apart either.
// - An anonymous request never changes an email_subscriber row and never undoes an unsubscribe:
//   an address that already has a row gets no email and no pending row.
// - The confirm token is only ever placed in the emailed link. Only its SHA-256 is stored. No
//   function here returns, logs or audits it. Audit rows name ids, never email addresses.

import {
  NEWSLETTER_CONSENT_TEXT, NEWSLETTER_DEFAULT_SOURCE, NEWSLETTER_FOOTER_ADDRESS, NEWSLETTER_ORGANIZATION_NAME,
  newUnsubscribeToken, normalizeSubscriberEmail, validateNewsletter,
} from './newsletter.mjs';
import { canSendEmail, sendEmail } from './email.js';
import { isNewsletterD1Only } from './newsletter-resend.mjs';

export const CONFIRM_TTL_HOURS = 48;
// An address that is already pending gets another email at most once per window, and at most
// MAX_SENDS emails per pending row (a fresh row starts again after it expires).
export const RESEND_WINDOW_MINUTES = 15;
export const MAX_SENDS = 5;
export const CONFIRM_PATH = '/api/newsletter/confirm';
// SEC2 condition 3: no pending row outlives expires_at + PENDING_RETENTION_DAYS. Every sign-up and
// every confirm POST deletes at most PURGE_BATCH such rows. This sweep needs request traffic; with
// none at all, the daily staging Worker workers/newsletter-purge-staging runs this same function.
export const PENDING_RETENTION_DAYS = 7;
export const PURGE_BATCH = 100;

const CONFIRM_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function sqlTime(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

export function isConfirmToken(value) {
  return typeof value === 'string' && CONFIRM_TOKEN_PATTERN.test(value);
}

// 256 random bits as 64 lowercase hex characters.
export function newConfirmToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hashConfirmToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// SEC2 condition 1: outside production, confirmation mail goes only to allowlisted recipients.
// NEWSLETTER_PREVIEW_ALLOWLIST is comma-separated: exact addresses (qa@example.org) and/or
// exact domains written with a leading @ (@example.org). A domain entry matches only that exact
// domain: no subdomains, no suffixes. Anything malformed is ignored. Empty or unset means no
// recipient is allowed (fail closed). Production (ENVIRONMENT exactly 'production') is unchanged.
const ALLOW_ADDRESS = /^[^\s@,]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const ALLOW_DOMAIN = /^@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

export function previewAllowlist(env) {
  return String(env?.NEWSLETTER_PREVIEW_ALLOWLIST ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => ALLOW_ADDRESS.test(entry) || ALLOW_DOMAIN.test(entry));
}

export function isNewsletterPreviewOrigin(env, origin) {
  return env?.ENVIRONMENT === 'preview' && typeof origin === 'string'
    && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.pages\.dev$/.test(origin)
    && origin === env.NEWSLETTER_TEST_ORIGIN;
}

export function isConfirmRecipientAllowed(env, email, origin) {
  if (env?.ENVIRONMENT === 'production') return true;
  const address = normalizeSubscriberEmail(email);
  if (isNewsletterD1Only(env)) {
    return isNewsletterPreviewOrigin(env, origin) && ALLOW_ADDRESS.test(address)
      && previewAllowlist(env).includes(address);
  }
  const at = address.indexOf('@');
  if (at < 1 || at !== address.lastIndexOf('@')) return false;
  const domain = address.slice(at);
  return previewAllowlist(env).some((entry) => (entry.startsWith('@') ? entry === domain : entry === address));
}

// Deletes at most PURGE_BATCH pending rows whose expiry is more than PENDING_RETENTION_DAYS past.
export async function purgeStalePending(db, nowMs = Date.now()) {
  const cutoff = sqlTime(nowMs - PENDING_RETENTION_DAYS * 24 * 3600 * 1000);
  const result = await db
    .prepare(
      `DELETE FROM email_subscriber_pending WHERE id IN (
         SELECT id FROM email_subscriber_pending WHERE expires_at < ? ORDER BY expires_at LIMIT ?)`
    )
    .bind(cutoff, PURGE_BATCH)
    .run();
  return Number(result?.meta?.changes ?? 0);
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Plain, warm and short. `link` is an absolute https URL.
export function confirmationEmail(link, firstName = null) {
  const greeting = firstName ? `Hi ${firstName},` : 'Hello,';
  const footer = `${NEWSLETTER_ORGANIZATION_NAME}\n${NEWSLETTER_FOOTER_ADDRESS}`;
  return {
    subject: 'Please confirm your email for Legacy updates',
    text:
      `${greeting}\n\n` +
      'Thank you for asking to join the Legacy email list. Please confirm this is your email address:\n\n' +
      link + '\n\n' +
      `The link works once and expires in ${CONFIRM_TTL_HOURS} hours. ` +
      "If you didn't ask to join, you can ignore this email and you won't be added.\n\n" +
      'With gratitude,\n' + footer,
    html:
      `<p>${escapeHtml(greeting)}</p>` +
      '<p>Thank you for asking to join the Legacy email list. Please confirm this is your email address:</p>' +
      `<p><a href="${escapeHtml(link)}">Confirm my email</a></p>` +
      `<p>The link works once and expires in ${CONFIRM_TTL_HOURS} hours. ` +
      "If you didn't ask to join, you can ignore this email and you won't be added.</p>" +
      `<p>With gratitude,<br>${escapeHtml(NEWSLETTER_ORGANIZATION_NAME)}<br>${escapeHtml(NEWSLETTER_FOOTER_ADDRESS)}</p>`,
  };
}

function isUniqueViolation(error) {
  return /UNIQUE constraint failed/i.test(String(error && error.message));
}

function confirmBatch(results, expected) {
  if (!Array.isArray(results) || results.length !== expected || results.some((r) => r?.success === false)) {
    throw new Error('newsletter batch did not confirm all mutations');
  }
}

// Every accepted flag-on sign-up answers this one body, whatever happened to the address (new,
// pending, already subscribed, unsubscribed, not allowlisted, or a lost race). `confirm: true`
// only tells the home page form to ask the person to check their inbox; it says the same thing
// for every address, so it reveals nothing about list membership. The flag-off path
// (handleNewsletter) never adds it, so production answers stay byte-for-byte as before.
export const ACCEPTED_BODY = Object.freeze({ ok: true, confirm: true });
const ok = () => ({ status: 200, body: { ...ACCEPTED_BODY } });

// Sends the confirmation email and records the provider outcome against the pending id.
// Never throws: a failed send or audit leaves the generic answer unchanged.
async function deliver(db, env, { pendingId, email, firstName, token, origin }, fetchImpl, simulated) {
  try {
    if (!isConfirmRecipientAllowed(env, email, origin)) {
      // Same generic answer to the form; nothing is sent. The audit names the pending id only.
      await db
        .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES ('system', 'newsletter.confirm_suppressed', 'email_subscriber_pending', ?, ?)`)
        .bind(pendingId, JSON.stringify({ reason: 'not_allowlisted', environment: String(env?.ENVIRONMENT ?? 'unset').slice(0, 32) }))
        .run();
      return;
    }
    const link = `${origin}${CONFIRM_PATH}?token=${token}`;
    const sent = await sendEmail(env, { to: email, ...confirmationEmail(link, firstName) }, fetchImpl);
    const providerStatus = Number.isInteger(sent.status) ? sent.status : -1;
    const reason = sent.ok ? 'provider_accepted' : providerStatus === -1 ? 'network_error'
      : providerStatus === 0 ? 'email_not_configured' : 'provider_rejected';
    await db
      .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES ('system', ?, 'email_subscriber_pending', ?, ?)`)
      .bind(simulated ? 'newsletter.qa_confirm_capture' : sent.ok ? 'newsletter.confirm_emailed' : 'newsletter.confirm_email_failed',
        pendingId, JSON.stringify(simulated ? { captured: sent.ok } : { provider_status: providerStatus, reason }))
      .run();
  } catch (error) {
    console.error('newsletter confirmation delivery audit unavailable:', error instanceof Error ? error.name : typeof error);
  }
}

function schedule(context, promise) {
  if (typeof context?.waitUntil === 'function') {
    context.waitUntil(promise);
    return null;
  }
  return promise;
}

// POST /api/intake, kind 'newsletter', with NEWSLETTER_DOUBLE_OPTIN on.
// The isolated QA caller supplies its own capturing transport and skips the ambient retention sweep.
export async function handleNewsletterDoubleOptIn(db, body, context) {
  const err = validateNewsletter(body);
  if (err) return { status: 400, body: { ok: false, error: err } };

  const { env, origin } = context;
  const simulated = context.simulated === true;
  if (simulated && typeof context.fetchImpl !== 'function') throw new Error('Missing QA capture transport');
  const fetchImpl = context.fetchImpl ?? fetch;
  const nowMs = context.now ?? Date.now();
  const now = sqlTime(nowMs);
  const source = typeof body.source === 'string' ? body.source.trim() : NEWSLETTER_DEFAULT_SOURCE;
  const externalRef = body.external_ref;
  const email = normalizeSubscriberEmail(body.email);
  const firstName = typeof body.first_name === 'string' && body.first_name.trim() ? body.first_name.trim() : null;

  if (isNewsletterD1Only(env) && (!canSendEmail(env) || !isConfirmRecipientAllowed(env, email, origin))) return ok();

  if (!simulated) await purgeStalePending(db, nowMs);

  // A replay of the same form submission, wherever it landed.
  const dup = await db
    .prepare(
      `SELECT id FROM email_subscriber WHERE source = ? AND external_ref = ?
       UNION ALL SELECT id FROM email_subscriber_pending WHERE source = ? AND external_ref = ? LIMIT 1`
    )
    .bind(source, externalRef, source, externalRef)
    .first();
  // A replay keeps the intake-wide duplicate marker and the same confirm hint.
  if (dup) return { status: 200, body: { ...ACCEPTED_BODY, duplicate: true } };

  // Any existing subscriber row, subscribed OR unsubscribed, is left exactly as it is, and no
  // email goes to it (#302 review P1). Same generic answer.
  const existing = await db.prepare(`SELECT id FROM email_subscriber WHERE email = ?`).bind(email).first();
  if (existing) return ok();

  // An expired pending row for this address never becomes a subscriber; drop it so the address
  // can start again. (Other expired rows go through the bounded purge above.)
  await db.prepare(`DELETE FROM email_subscriber_pending WHERE email = ? AND expires_at <= ?`).bind(email, now).run();

  const token = newConfirmToken();
  const tokenHash = await hashConfirmToken(token);
  const expiresAt = sqlTime(nowMs + CONFIRM_TTL_HOURS * 3600 * 1000);
  const pending = await db
    .prepare(`SELECT id, first_name, last_sent_at, send_count FROM email_subscriber_pending WHERE email = ?`)
    .bind(email)
    .first();

  let pendingId;
  let nameForEmail = firstName;
  if (pending) {
    // Already waiting for confirmation: re-send at most once per window, with a fresh link
    // (the old one stops working). Name, provenance and consent stay as first submitted.
    const windowStart = sqlTime(nowMs - RESEND_WINDOW_MINUTES * 60 * 1000);
    if (pending.last_sent_at > windowStart || Number(pending.send_count) >= MAX_SENDS) return ok();
    const results = await db.batch([
      db
        .prepare(
          `UPDATE email_subscriber_pending
              SET confirm_token_hash = ?, expires_at = ?, last_sent_at = ?, send_count = send_count + 1, updated_at = ?
            WHERE id = ? AND last_sent_at <= ? AND send_count < ?`
        )
        .bind(tokenHash, expiresAt, now, now, pending.id, windowStart, MAX_SENDS),
      db
        .prepare(
          `INSERT INTO audit_log (actor, action, entity, entity_id, after_json)
           SELECT ?, 'newsletter.confirm_resent', 'email_subscriber_pending', ?, ? WHERE changes() = 1`
        )
        .bind(source, pending.id, JSON.stringify({ send_count: Number(pending.send_count) + 1 })),
    ]);
    confirmBatch(results, 2);
    // A concurrent request re-sent first: it owns the email.
    if (results[0]?.meta?.changes !== 1) return ok();
    pendingId = pending.id;
    nameForEmail = pending.first_name;
  } else {
    pendingId = 'pend_' + crypto.randomUUID();
    const write = db
      .prepare(
        `INSERT INTO email_subscriber_pending
           (id, email, first_name, source, external_ref, consent_text, confirm_token_hash, expires_at, last_sent_at, send_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .bind(pendingId, email, firstName, source, externalRef, NEWSLETTER_CONSENT_TEXT, tokenHash, expiresAt, now, now, now);
    // The audit row names the pending id only: no email address, no token or hash.
    const audit = db
      .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES (?, 'newsletter.pending', 'email_subscriber_pending', ?, ?)`)
      .bind(source, pendingId, JSON.stringify({ status: 'pending', external_ref: externalRef }));
    try {
      confirmBatch(await db.batch([write, audit]), 2);
    } catch (error) {
      // A concurrent request created the pending row (or used this retry key) first.
      if (isUniqueViolation(error)) return ok();
      throw error;
    }
  }

  const delivery = schedule(context, deliver(db, env, { pendingId, email, firstName: nameForEmail, token, origin }, fetchImpl, simulated));
  if (delivery) await delivery;
  return ok();
}

// POST /api/newsletter/confirm. Returns { status: 'confirmed' | 'invalid', subscriber? }.
// 'invalid' covers malformed, unknown, expired and already-used tokens alike. subscriber
// ({ id, email, first_name }) is returned to the endpoint only for the Resend sync; the endpoint
// never puts it in a response.
export async function confirmPendingSubscriber(db, token, { now = Date.now(), recipientAllowed = () => true } = {}) {
  if (!isConfirmToken(token)) return { status: 'invalid' };
  const tokenHash = await hashConfirmToken(token);
  const nowText = sqlTime(now);
  const pending = await db
    .prepare(`SELECT id, email, first_name, external_ref FROM email_subscriber_pending WHERE confirm_token_hash = ? AND expires_at > ?`)
    .bind(tokenHash, nowText)
    .first();
  if (!pending || !recipientAllowed(pending.email)) return { status: 'invalid' };

  const subscriberId = 'sub_' + crypto.randomUUID();
  let results;
  try {
    results = await db.batch([
      // Copies the row only while it still holds this token and is unexpired.
      db
        .prepare(
          `INSERT INTO email_subscriber
             (id, email, first_name, status, source, external_ref, consent_text, unsubscribe_token, created_at, updated_at)
           SELECT ?, email, first_name, 'subscribed', source, external_ref, consent_text, ?, ?, ?
             FROM email_subscriber_pending WHERE id = ? AND confirm_token_hash = ? AND expires_at > ?`
        )
        .bind(subscriberId, newUnsubscribeToken(), nowText, nowText, pending.id, tokenHash, nowText),
      db
        .prepare(`DELETE FROM email_subscriber_pending WHERE id = ? AND confirm_token_hash = ? AND expires_at > ?`)
        .bind(pending.id, tokenHash, nowText),
      // Written only if THIS batch removed the pending row, so a concurrent second click adds nothing.
      db
        .prepare(
          `INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
           SELECT 'confirm_link', 'newsletter.confirm', 'email_subscriber', ?, ?, ? WHERE changes() = 1`
        )
        .bind(subscriberId, JSON.stringify({ status: 'pending', pending_id: pending.id }),
          JSON.stringify({ status: 'subscribed', external_ref: pending.external_ref })),
    ]);
  } catch (error) {
    // The address gained a subscriber row some other way while this one was pending (for
    // example the flag was off for a while). That row is left exactly as it is.
    if (isUniqueViolation(error)) {
      await db.prepare(`DELETE FROM email_subscriber_pending WHERE id = ? AND confirm_token_hash = ?`).bind(pending.id, tokenHash).run();
      return { status: 'invalid' };
    }
    throw error;
  }
  confirmBatch(results, 3);
  if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1) return { status: 'invalid' };
  return { status: 'confirmed', subscriber: { id: subscriberId, email: pending.email, first_name: pending.first_name } };
}

// A verified Resend webhook said this contact unsubscribed. Same audit pattern as
// handleUnsubscribe; idempotent. Any pending sign-up for the address is withdrawn too.
// eventId is the Svix message id; a repeat delivery of the same id changes nothing.
export async function handleProviderUnsubscribe(db, { email, eventId }) {
  const normalized = normalizeSubscriberEmail(email);
  if (!normalized || normalized.length > 254) return { changed: false };
  const seen = await db
    .prepare(`SELECT 1 AS n FROM audit_log WHERE action = 'newsletter.webhook' AND entity = 'resend_webhook' AND entity_id = ? LIMIT 1`)
    .bind(eventId)
    .first();
  if (seen) return { changed: false, duplicate: true };

  const row = await db.prepare(`SELECT id, status FROM email_subscriber WHERE email = ?`).bind(normalized).first();
  const pending = await db.prepare(`SELECT id FROM email_subscriber_pending WHERE email = ?`).bind(normalized).first();
  const now = sqlTime(Date.now());
  const statements = [];
  if (row && row.status === 'subscribed') {
    statements.push(
      db
        .prepare(`UPDATE email_subscriber SET status = 'unsubscribed', unsubscribed_at = ?, updated_at = ? WHERE id = ? AND status = 'subscribed'`)
        .bind(now, now, row.id),
      db
        .prepare(
          `INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
           SELECT 'resend_webhook', 'newsletter.unsubscribe', 'email_subscriber', ?, ?, ? WHERE changes() = 1`
        )
        .bind(row.id, JSON.stringify({ status: 'subscribed' }), JSON.stringify({ status: 'unsubscribed', via: 'resend' })),
    );
  }
  if (pending) {
    statements.push(
      db.prepare(`DELETE FROM email_subscriber_pending WHERE id = ?`).bind(pending.id),
      db
        .prepare(
          `INSERT INTO audit_log (actor, action, entity, entity_id, after_json)
           SELECT 'resend_webhook', 'newsletter.pending_withdrawn', 'email_subscriber_pending', ?, ? WHERE changes() = 1`
        )
        .bind(pending.id, JSON.stringify({ via: 'resend' })),
    );
  }
  // The delivery receipt names the Svix message id only.
  statements.push(
    db
      .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES ('resend_webhook', 'newsletter.webhook', 'resend_webhook', ?, ?)`)
      .bind(eventId, JSON.stringify({ type: 'contact.updated', unsubscribed: true })),
  );
  const results = await db.batch(statements);
  confirmBatch(results, statements.length);
  return { changed: statements.length > 1 && results.slice(0, -1).some((r) => r?.meta?.changes === 1) };
}
