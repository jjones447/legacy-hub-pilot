// Ephemeral test delivery. Never expose links through the ordinary login response.
import {confirmationActor, verifiedAccessStaffExpiry} from './agent-confirmation.mjs';
import {isPreviewMailOptIn} from './email.js';
import {isRespiteQaRequest} from './respite-qa-qualification.mjs';

export const TEST_INBOX_ORIGIN = 'https://customer-test.legacy-hub-5qo.pages.dev';
const capabilities = new WeakMap();
const tags = "CASE WHEN json_valid(c.segment_tags) AND json_type(c.segment_tags)='array' THEN c.segment_tags ELSE '[]' END";
const eligibleSql = `FROM caregiver c JOIN staff_member s ON s.email=? AND s.role='admin' AND s.status='active'
  WHERE c.id=? AND LOWER(TRIM(c.email))=? AND c.status!='archived'
  AND EXISTS (SELECT 1 FROM json_each(${tags}) WHERE value='qa_test')
  AND EXISTS (SELECT 1 FROM json_each(${tags}) WHERE value='exclude_reporting')
  AND (SELECT COUNT(*) FROM caregiver other
       WHERE LOWER(TRIM(other.email))=LOWER(TRIM(c.email)) AND other.status!='archived')=1`;
const memberSql = "c.status='active' AND c.sanctuary_member=1 AND c.source='customer_test_synthetic_fixture'";
// Both fixed members, their distinct addresses, and the moderator must still qualify at claim time.
const rehearsalSql = `${eligibleSql} AND ${memberSql}
  AND EXISTS (SELECT 1 FROM community_wall_moderator m WHERE m.email=s.email AND m.enabled=1)
  AND EXISTS (SELECT 1 ${eligibleSql} AND ${memberSql})`;

function validAddress(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email);
}
function validPair(id, email) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && validAddress(email);
}
export function testInboxEnabled(request, env) {
  return env.ENVIRONMENT === 'preview' && env.PORTAL_TEST_INBOX_ENABLED === '1'
    && new URL(request.url).origin === TEST_INBOX_ORIGIN
    && validPair(env.PORTAL_TEST_INBOX_CAREGIVER_ID, env.PORTAL_TEST_INBOX_EMAIL);
}

function inbox(request, env, rehearsal) {
  if (!testInboxEnabled(request, env)) return null;
  const primary = {id:env.PORTAL_TEST_INBOX_CAREGIVER_ID, email:env.PORTAL_TEST_INBOX_EMAIL.toLowerCase()};
  if (!rehearsal) return primary;
  if (env.PORTAL_WALL_REHEARSAL_ENABLED !== '1' || env.PORTAL_COMMUNITY_WALL_ENABLED !== '1'
      || env.ALLOW_DEV_CONSOLE === '1' || isRespiteQaRequest(new URL(request.url), env)
      || !isPreviewMailOptIn(env) || env.EMAIL_API_KEY
      || !validAddress(env.PORTAL_WALL_REHEARSAL_ADMIN)
      || !validPair(env.PORTAL_WALL_REHEARSAL_CAREGIVER_ID, env.PORTAL_WALL_REHEARSAL_EMAIL)) return null;
  const id = env.PORTAL_WALL_REHEARSAL_CAREGIVER_ID;
  const email = env.PORTAL_WALL_REHEARSAL_EMAIL.toLowerCase();
  if (id === primary.id || email === primary.email) return null;
  return {id, email, primary, operator:env.PORTAL_WALL_REHEARSAL_ADMIN.toLowerCase()};
}

function eligibility(cap) {
  const args = [cap.actor, cap.id, cap.email];
  if (!cap.primary) return {sql:eligibleSql, args};
  return {sql:rehearsalSql, args:[...args, cap.actor, cap.primary.id, cap.primary.email]};
}
function current(cap, request, env) {
  const target = inbox(request, env, Boolean(cap.primary));
  return cap.env === env && target?.id === cap.id && target.email === cap.email
    && (!cap.primary || (target.operator === cap.actor && cap.expires > Date.now()
      && target.primary.id === cap.primary.id && target.primary.email === cap.primary.email));
}
async function eligible(cap) {
  if (!current(cap, cap.request, cap.env)) return false;
  const {sql, args} = eligibility(cap);
  return Boolean(await cap.env.LEGACY_DB.prepare(`SELECT c.id ${sql}`).bind(...args).first());
}
async function authorizedInbox(request, env, data, rehearsal) {
  const target = inbox(request, env, rehearsal);
  const actor = confirmationActor(data);
  if (!target || !actor) return null;
  const expires = verifiedAccessStaffExpiry(data);
  if (rehearsal && (actor !== target.operator || !(expires > Date.now())
      || !request.headers.get('Cf-Access-Jwt-Assertion'))) return null;
  const cap = {env, request, actor, expires, ...target, message:null};
  return await eligible(cap) ? cap : null;
}

export async function wallRehearsalAvailable(request, env, data) {
  try {
    return Boolean(await authorizedInbox(request, env, data, true));
  } catch {
    // Missing Wall schema or unavailable preview configuration must not break Staff.
    return false;
  }
}

export async function openTestInboxCapture(request, env, data, rehearsal = false) {
  const cap = await authorizedInbox(request, env, data, rehearsal);
  if (!cap) return null;
  const context = {};
  capabilities.set(context, cap);
  return {context, cap};
}
export function testInboxCapture(data, request, env) {
  const cap = data && capabilities.get(data);
  if (!cap) return null;
  // A stale capture must never fall back to the normal mail transport.
  if (!current(cap, request, env)) throw Error('capture_unavailable');
  return cap;
}

// Keep rehearsal hashes outside the ordinary token lookup, including on a
// staging deployment that might share the same preview database.
const rehearsalKey = hash => 'wall-rehearsal:' + hash;
const storedKey = (cap, hash) => cap.primary ? rehearsalKey(hash) : hash;

export async function insertCapturedToken(cap, hash, expiry) {
  if (!current(cap, cap.request, cap.env)) throw Error('capture_unavailable');
  const {sql, args} = eligibility(cap);
  const r = await cap.env.LEGACY_DB.prepare(
    `INSERT INTO portal_token(token_hash,caregiver_id,expires_at,used) SELECT ?,c.id,?,0 ${sql}`)
    .bind(storedKey(cap,hash), expiry, ...args).run();
  if (r?.success !== true || r?.meta?.changes !== 1) throw Error('capture_unavailable');
}

// Called only after the normal token lookup missed. Continue uses the same
// CSRF check, expiry, one-winner claim and signed session as the primary inbox.
export async function rehearsalRedemption(request, env, hash) {
  const target = inbox(request, env, true);
  if (!target || /(?:^|;)\s*portal_session=/.test(request.headers.get('Cookie') || '')) return null;
  const key = rehearsalKey(hash);
  const row = await env.LEGACY_DB.prepare(
    'SELECT caregiver_id, used, expires_at FROM portal_token WHERE token_hash=? AND caregiver_id=?')
    .bind(key, target.id).first();
  if (!row) return null;
  const {sql, args} = eligibility({...target, actor:target.operator});
  return {row, claim: () => env.LEGACY_DB.prepare(
    `UPDATE portal_token SET used=1 WHERE token_hash=? AND used=0 AND caregiver_id=?
      AND expires_at > datetime('now') AND EXISTS (SELECT c.id ${sql})`)
    .bind(key, target.id, ...args).run()};
}

export async function deliverCapturedToken(cap, link, hash, expiresAt) {
  if (!await eligible(cap)) throw Error('capture_unavailable');
  await cap.env.LEGACY_DB.prepare("INSERT INTO audit_log(actor,action,entity,entity_id,after_json) VALUES(?,'portal.test_capture','caregiver',?,?)")
    .bind(cap.actor, cap.id, JSON.stringify({transport:'controlled_test_capture',ttl_seconds:300})).run();
  if (!await eligible(cap)) throw Error('capture_unavailable');
  cap.message = {link, token_hash:hash, expires_at:new Date(expiresAt).toISOString()};
}
export async function cleanupCapturedToken(cap, hash) {
  const {sql, args} = eligibility(cap);
  const r = await cap.env.LEGACY_DB.prepare(
    `UPDATE portal_token SET used=1 WHERE token_hash=? AND caregiver_id=? AND EXISTS(SELECT c.id ${sql})`)
    .bind(storedKey(cap,hash), cap.id, ...args).run();
  if (r?.success !== true || !Number.isInteger(r?.meta?.changes)) throw Error('cleanup_unavailable');
}
