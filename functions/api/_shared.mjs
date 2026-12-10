// Intake core — pure logic over a D1-shaped binding (prepare/bind/run/first/batch).
// No handler exports, so Pages creates no route for this file. Tested directly
// in tests/intake.test.mjs against the real schema via node:sqlite.
import { handleNewsletter, validateNewsletter } from '../_lib/newsletter.mjs';
import { handleNewsletterDoubleOptIn } from '../_lib/newsletter-optin.mjs';
import { isDoubleOptInEnabled } from '../_lib/newsletter-resend.mjs';

// 'newsletter' (email list, schema/0020) writes only email_subscriber: no caregiver record.
export const INTAKE_KINDS = ['support_request', 'membership', 'event_registration', 'grant_application', 'newsletter'];

export function validateIntake(body) {
  if (!body || typeof body !== 'object') return 'body must be a JSON object';
  if (!INTAKE_KINDS.includes(body.kind)) return `kind must be one of ${INTAKE_KINDS.join(', ')}`;
  if (body.kind === 'newsletter') return validateNewsletter(body);
  if (!body.first_name || typeof body.first_name !== 'string') return 'first_name is required';
  if (!body.email && !body.phone) return 'email or phone is required';
  if (!body.external_ref || typeof body.external_ref !== 'string') return 'external_ref is required';
  if (body.kind === 'event_registration' && !body.event_id) return 'event_id is required for event_registration';
  return null;
}

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

// The idempotency target table per intake kind.
const KIND_TABLE = {
  support_request: 'followup',
  membership: 'followup',
  event_registration: 'registration',
  grant_application: 'grant_application',
};

// newsletter: optional { env, origin, waitUntil } from the endpoint. Only when env turns
// NEWSLETTER_DOUBLE_OPTIN on does a sign-up wait for email confirmation (#158); otherwise it is
// the unchanged phase-1 path.
export async function handleIntake(db, body, newsletter = null) {
  // Email-list sign-ups keep the intake conventions (validation, IP limit, idempotency on
  // (source, external_ref)) but never touch caregiver or followup. Phase 1 sends no email;
  // with double opt-in on, the only email is the confirmation link.
  if (body && typeof body === 'object' && body.kind === 'newsletter') {
    if (newsletter && isDoubleOptInEnabled(newsletter.env)) return handleNewsletterDoubleOptIn(db, body, newsletter);
    return handleNewsletter(db, body);
  }
  const err = validateIntake(body);
  if (err) return { status: 400, body: { ok: false, error: err } };

  const source = body.source || 'site_form';
  const table = KIND_TABLE[body.kind];

  // Idempotency: same (source, external_ref) → no-op, report the earlier write.
  const dup = await db
    .prepare(`SELECT id FROM ${table} WHERE source = ? AND external_ref = ?`)
    .bind(source, body.external_ref)
    .first();
  if (dup) return { status: 200, body: { ok: true, duplicate: true } };

  // Upsert caregiver by email (fallback phone).
  const matchField = body.email ? 'email' : 'phone';
  const matchValue = body.email || body.phone;
  let caregiver = await db
    .prepare(`SELECT id, sanctuary_member FROM caregiver WHERE ${matchField} = ? AND status != 'archived'`)
    .bind(matchValue)
    .first();

  let caregiverId;
  let caregiverWrite;
  if (caregiver) {
    caregiverId = caregiver.id;
    caregiverWrite = db
      .prepare(`UPDATE caregiver SET updated_at = ? WHERE id = ?`)
      .bind(nowIso(), caregiverId);
  } else {
    caregiverId = 'cg_' + crypto.randomUUID();
    caregiverWrite = db
      .prepare(
        `INSERT INTO caregiver (id, first_name, last_name, email, phone, caring_for, relationship, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        caregiverId,
        body.first_name,
        body.last_name || null,
        body.email || null,
        body.phone || null,
        body.caring_for || null,
        body.relationship || null,
        source
      );
  }

  // Membership/support business mutations and their original audit commit together.
  // Keep the existing event/grant workflow and request-limit accounting unchanged.
  const atomic = body.kind === 'membership' || body.kind === 'support_request';
  const writes = atomic ? [caregiverWrite] : null;
  if (!atomic) await caregiverWrite.run();

  // Kind-specific workflow row.
  if (body.kind === 'event_registration') {
    const event = await db
      .prepare(`SELECT id, capacity FROM event WHERE id = ? AND publish_state = 'published'`)
      .bind(body.event_id)
      .first();
    if (!event) return { status: 404, body: { ok: false, error: 'event not found or not published' } };
    if (event.capacity !== null && event.capacity !== undefined) {
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM registration WHERE event_id = ? AND status IN ('registered','attended')`)
        .bind(body.event_id)
        .first();
      if (row.n >= event.capacity) {
        return { status: 409, body: { ok: false, error: 'event_full' } };
      }
    }
    await db
      .prepare(`INSERT INTO registration (caregiver_id, event_id, source, external_ref) VALUES (?, ?, ?, ?)`)
      .bind(caregiverId, body.event_id, source, body.external_ref)
      .run();
    await db
      .prepare(`INSERT INTO followup (caregiver_id, kind, detail, source, external_ref) VALUES (?, 'event_confirmation', ?, ?, ?)`)
      .bind(caregiverId, `Confirm registration for ${body.event_id}`, source, body.external_ref + ':fu')
      .run();
  } else if (body.kind === 'membership') {
    writes.push(db
      .prepare(`UPDATE caregiver SET sanctuary_member = 1, member_since = COALESCE(member_since, ?), updated_at = ? WHERE id = ?`)
      .bind(nowIso(), nowIso(), caregiverId));
    const note = typeof body.message === 'string' ? body.message : '';
    const detail = note.trim() ? `Welcome new Sanctuary member\n\n${note}` : 'Welcome new Sanctuary member';
    writes.push(db
      .prepare(`INSERT INTO followup (caregiver_id, kind, detail, source, external_ref) VALUES (?, 'membership_welcome', ?, ?, ?)`)
      .bind(caregiverId, detail, source, body.external_ref));
  } else if (body.kind === 'grant_application') {
    await db
      .prepare(
        `INSERT INTO grant_application (caregiver_id, status, requested_for, source, external_ref)
         VALUES (?, 'submitted', ?, ?, ?)`
      )
      .bind(caregiverId, body.requested_for || null, source, body.external_ref)
      .run();
    await db
      .prepare(`INSERT INTO followup (caregiver_id, kind, detail, source, external_ref) VALUES (?, 'grant_review', ?, ?, ?)`)
      .bind(caregiverId, 'New wellness-grant application', source, body.external_ref + ':fu')
      .run();
  } else {
    // support_request
    writes.push(db
      .prepare(`INSERT INTO followup (caregiver_id, kind, detail, source, external_ref) VALUES (?, 'support_request', ?, ?, ?)`)
      .bind(caregiverId, body.message || '(no message)', source, body.external_ref));
  }

  // Audit trail — every intake mutation lands here.
  const auditWrite = db
    .prepare(`INSERT INTO audit_log (actor, action, entity, entity_id, after_json) VALUES (?, ?, 'caregiver', ?, ?)`)
    .bind(
      source,
      `intake.${body.kind}`,
      caregiverId,
      JSON.stringify({ kind: body.kind, external_ref: body.external_ref, event_id: body.event_id || null })
    );

  if (atomic) {
    writes.push(auditWrite);
    const results = await db.batch(writes);
    if (!Array.isArray(results) || results.length !== writes.length || results.some(result => result?.success !== true)) {
      throw new Error('intake batch did not confirm all mutations');
    }
  } else {
    await auditWrite.run();
  }

  return { status: 201, body: { ok: true, caregiver_id: caregiverId } };
}

// Per-IP request limits, counted in audit_log (no new binding or table).
// The client address (CF-Connecting-IP) is only ever used as a SHA-256 digest:
// the raw address is never bound or stored. Any store error fails closed.
export const IP_LIMITS = {
  portalLogin: { action: 'portal.login_ip', limit: 20, windowMinutes: 15 },
  intake: { action: 'intake.submit_ip', limit: 10, windowMinutes: 60 },
  unsubscribe: { action: 'unsubscribe.submit_ip', limit: 20, windowMinutes: 60 },
  newsletterConfirm: { action: 'newsletter_confirm.submit_ip', limit: 20, windowMinutes: 60 },
};

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function checkIpRequestLimit(db, request, { action, limit, windowMinutes }) {
  try {
    const ip = (request.headers.get('CF-Connecting-IP') || '').trim() || 'unknown';
    const actor = await sha256Hex('ip:' + ip);
    const row = await db
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND actor = ? AND at > datetime('now', ?)`)
      .bind(action, actor, `-${windowMinutes} minutes`)
      .first();
    if (!row || typeof row.n !== 'number') throw new Error('request count unavailable');
    if (row.n >= limit) return { ok: false, status: 429, error: 'rate_limited' };
    await db
      .prepare(`INSERT INTO audit_log (actor, action, entity) VALUES (?, ?, 'request_limit')`)
      .bind(actor, action)
      .run();
    return { ok: true };
  } catch {
    return { ok: false, status: 503, error: 'unavailable' };
  }
}
