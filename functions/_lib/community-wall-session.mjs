// Wall access is deliberately narrower than a portal session. Never enroll a
// credential on a feed/API read, even if it still has a valid signature.
import {TEST_INBOX_ORIGIN} from './portal-test-inbox.mjs';
import {portalSessionValue} from './support-session-proof.mjs';
import {sha256} from './portal-session-signing.mjs';

export const activeMemberSql =
  "status = 'active' AND sanctuary_member = 1 AND source = 'customer_test_synthetic_fixture'";
export const wallSessionDigest = value => sha256('community-wall-login-v1:' + value);

export const wallScope = 'community-wall-v1';

export function wallPreviewEnabled(request, env) {
  return preview(request, env) && env.PORTAL_COMMUNITY_WALL_ENABLED === '1';
}

function preview(request, env) {
  return env.ENVIRONMENT === 'preview' && new URL(request.url).origin === TEST_INBOX_ORIGIN;
}

function requireWrite(result) {
  // D1 returns zero affected rows for a nonmember or an already ended login.
  if (result?.success !== true || ![0, 1].includes(result.meta?.changes)) {
    throw new Error('Wall session update unavailable');
  }
}

export async function registerWallLogin(request, env, id, expiresMs, signedValue) {
  if (!wallPreviewEnabled(request, env)) return;
  // An exact duplicate must never replace a revoked row. A collision refuses
  // issuance instead of returning the same credential for a second sign-in.
  const digest = await wallSessionDigest(signedValue);
  requireWrite(await env.LEGACY_DB.prepare(`INSERT INTO community_wall_session
    (session_digest, caregiver_id, expires_ms)
    SELECT ?, id, ? FROM caregiver WHERE id = ? AND ${activeMemberSql}`)
    .bind(digest, expiresMs, id).run());
}

export async function revokeWallLogin(request, env) {
  if (!preview(request, env)) return;
  const cookie = request.headers.get('Cookie');
  const value = portalSessionValue(cookie);
  if (!value && /(?:^|;)\s*portal_session=/.test(cookie || '')) {
    throw new Error('Ambiguous session');
  }
  if (!value || value.split(':').length !== 3) return;
  // Logout still invalidates the original record during a feature-off window.
  // Before the migration the disabled feature has no records to invalidate.
  const db = env.LEGACY_DB;
  if (env.PORTAL_COMMUNITY_WALL_ENABLED !== '1' &&
      !await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='community_wall_session'").first()) return;
  requireWrite(await db.prepare(`UPDATE community_wall_session
    SET revoked_ms = CAST(unixepoch('now','subsec') * 1000 AS INTEGER)
    WHERE session_digest = ? AND revoked_ms IS NULL`)
    .bind(await wallSessionDigest(value)).run());
}
