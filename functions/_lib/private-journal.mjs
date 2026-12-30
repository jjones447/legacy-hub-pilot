// Owner-only handler. The portal supplies its verified owner-session callback,
// configured origin, D1 binding and a separately reviewed local sealing adapter.
// No default key, plaintext persistence, sharing, event, provider or staff path.
import { readSupportRequestBody } from './portal-support-request-http.mjs';
import { matchesSupportSession, portalSessionValue } from './support-session-proof.mjs';

export const journalScope = 'private-journal-v1';
const path = '/api/portal/journal';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const maximum = 8192;
const metadata = 'id,revision,created_at,updated_at';
const live = 'caregiver_id = ? AND deleted_at IS NULL';
const eligible = `SELECT 1 FROM private_journal_session s JOIN caregiver c ON c.id=s.caregiver_id
  WHERE c.id=? AND c.status='active' AND c.source='customer_test_synthetic_fixture'
    AND s.session_digest=? AND s.expires_ms=?
    AND s.revoked_ms IS NULL AND s.expires_ms > unixepoch('now','subsec')*1000`;

function reply(status, body = { error: 'unavailable' }) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// Call only from trusted issuance/revocation code and this authenticated handler.
async function journalSessionDigest(cookie) {
  const bytes = new TextEncoder().encode(journalScope + '\0' + cookie);
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

// Trusted portal hooks only. These are never request actions. A logout
// tombstone wins even if a delayed login tries to enroll the same cookie.
export async function journalSessionTransition(db, cookie, session, action) {
  const owner = session?.caregiverId;
  if (
    !cookie ||
    typeof cookie !== 'string' ||
    /[\s,;]/.test(cookie) ||
    !owner ||
    typeof owner !== 'string' ||
    !Number.isSafeInteger(session.expiresAtMs) ||
    (session.role !== undefined && session.role !== 'owner')
  )
    return false;
  const digest = await journalSessionDigest(cookie);
  const args = [digest, owner, session.expiresAtMs];
  if (action === 'revoke') {
    const row = await db
      .prepare(
        `INSERT INTO private_journal_session
      (session_digest,caregiver_id,expires_ms,revoked_ms) VALUES (?,?,?,?)
      ON CONFLICT(session_digest) DO UPDATE SET revoked_ms=coalesce(revoked_ms,excluded.revoked_ms)
      WHERE caregiver_id=excluded.caregiver_id AND expires_ms=excluded.expires_ms
      RETURNING revoked_ms`,
      )
      .bind(...args, Date.now())
      .first();
    return Boolean(row);
  }
  if (action !== 'issue' || session.expiresAtMs <= Date.now()) return false;
  const row = await db
    .prepare(
      `INSERT INTO private_journal_session
    (session_digest,caregiver_id,expires_ms)
    SELECT ?,?,? FROM caregiver WHERE id=? AND status='active' AND source='customer_test_synthetic_fixture'
    ON CONFLICT(session_digest) DO NOTHING RETURNING expires_ms`,
    )
    .bind(...args, owner)
    .first();
  return Boolean(row);
}

// One JSON string, no caller-selected owner, action or other fields.
// Bound both wire size (including escapes) and the decoded entry.
async function readText(request) {
  const wireLimit = maximum * 2;
  const declared = request.headers.get('Content-Length');
  if (
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('Content-Type') || '') ||
    request.headers.has('Content-Encoding') ||
    (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > wireLimit))
  )
    return null;
  const value = await readSupportRequestBody(request, wireLimit);
  // Keep meaningful text byte-for-byte, including spaces and emoji joiners.
  if (typeof value !== 'string' || !value.isWellFormed() ||
      !/[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u.test(value)) return null;
  const plain = new TextEncoder().encode(value);
  return plain.length <= maximum ? plain : null;
}

export async function privateJournal(request, { origin, readOwnerSession, db, vault }) {
  try {
    const url = new URL(request.url);
    const method = request.method;
    if (
      url.protocol !== 'https:' ||
      url.origin !== origin ||
      url.hash ||
      (request.headers.has('Origin') && request.headers.get('Origin') !== origin) ||
      (request.headers.has('Sec-Fetch-Site') &&
        request.headers.get('Sec-Fetch-Site') !== 'same-origin') ||
      (method !== 'GET' && request.headers.get('Origin') !== origin)
    )
      return reply(403);
    const id = url.pathname.startsWith(path + '/') ? url.pathname.slice(path.length + 1) : '';
    if (url.pathname !== path && !uuid.test(id)) return reply(404);
    if (!(id ? ['GET', 'PUT', 'DELETE'] : ['GET', 'POST']).includes(method)) return reply(405);
    const before = url.searchParams.get('before');
    if (
      url.search &&
      (id || method !== 'GET' || !uuid.test(before) || url.search !== '?before=' + before)
    )
      return reply(400);
    if ((method === 'DELETE' || method === 'GET') && request.body) return reply(400);
    const cookie = portalSessionValue(request.headers.get('Cookie'));
    if (!cookie || /[\s,;]/.test(cookie)) return reply(401);
    const session = await readOwnerSession();
    const owner = session?.caregiverId;
    if (
      typeof owner !== 'string' ||
      !owner ||
      !Number.isSafeInteger(session.expiresAtMs) ||
      session.expiresAtMs <= Date.now() ||
      (session.role !== undefined && session.role !== 'owner')
    )
      return reply(401);
    if (!(await matchesSupportSession(request, 'owner', owner, journalScope, 'X-Journal-Session')))
      return reply(403);
    const witness = [owner, await journalSessionDigest(cookie), session.expiresAtMs];
    const current = () =>
      db
        .prepare(eligible)
        .bind(...witness)
        .first();
    if (!(await current())) return reply(401);

    if (method === 'GET' && !id) {
      // A deleted anchor still has an immutable sort position. Look up only
      // that owner's position. The outer query still excludes every deletion.
      const cursor = before
        ? `AND (created_at,id) < (SELECT created_at,id FROM private_journal_entry
        WHERE caregiver_id=? AND id=?)`
        : '';
      const rows = await db
        .prepare(
          `SELECT ${metadata} FROM private_journal_entry
        WHERE ${live} AND EXISTS (${eligible}) ${cursor} ORDER BY created_at DESC,id DESC LIMIT 21`,
        )
        .bind(owner, ...witness, ...(before ? [owner, before] : []))
        .all();
      const entries = rows.results.slice(0, 20);
      return reply(200, { entries, next: rows.results.length > 20 ? entries.at(-1).id : null });
    }

    if (method === 'GET') {
      const row = await db
        .prepare(
          `SELECT ${metadata},sealed FROM private_journal_entry
        WHERE ${live} AND id=? AND EXISTS (${eligible})`,
        )
        .bind(owner, id, ...witness)
        .first();
      if (!row) return reply(404);
      const { sealed, ...item } = row;
      const plain = await vault.open(new Uint8Array(sealed), [owner, id, row.revision]);
      if (!(plain instanceof Uint8Array) || !plain.length || plain.length > maximum)
        return reply(503);
      // Recheck after asynchronous unsealing. An edit, delete or logout fences the response.
      if (
        !(await db
          .prepare(
            `SELECT 1 FROM private_journal_entry WHERE ${live}
          AND id=? AND revision=? AND EXISTS (${eligible})`,
          )
          .bind(owner, id, row.revision, ...witness)
          .first())
      )
        return reply(404);
      return reply(200, { ...item, text: new TextDecoder('utf-8', { fatal: true }).decode(plain) });
    }

    const version = /^"([1-9]\d{0,9})"$/.exec(request.headers.get('If-Match') || '');
    if (id && (!version || Number(version[1]) >= 2147483647)) return reply(428);
    if (!id && request.headers.has('If-Match')) return reply(400);
    const prior = id ? Number(version[1]) : 0;
    const entry = id || crypto.randomUUID();
    const deleting = method === 'DELETE';
    let sealed = null;
    if (!deleting) {
      // An inaccessible edit must never send input to the sealing adapter.
      if (
        id &&
        !(await db
          .prepare(
            `SELECT 1 FROM private_journal_entry WHERE ${live}
          AND id=? AND revision=? AND EXISTS (${eligible})`,
          )
          .bind(owner, id, prior, ...witness)
          .first())
      )
        return reply(404);
      const plain = await readText(request);
      if (!plain) return reply(400);
      const result = await vault.seal(plain, [owner, entry, prior + 1]);
      // Require an expanding authenticated envelope. This catches a missing
      // or identity adapter but cannot qualify the implementation or its keys.
      if (
        !(result instanceof Uint8Array) ||
        result.length < plain.length + 16 ||
        result.length > 12288
      )
        return reply(503);
      sealed = new Uint8Array(result).buffer;
    }
    // One conditional statement. Never check authority only before reading the body.
    const write = id
      ? db
          .prepare(
            `UPDATE private_journal_entry SET sealed=?, revision=revision+1,
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          deleted_at=CASE WHEN ?=1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END
          WHERE ${live} AND id=? AND revision=? AND EXISTS (${eligible}) RETURNING ${metadata}`,
          )
          .bind(sealed, Number(deleting), owner, id, prior, ...witness)
      : db
          .prepare(
            `INSERT INTO private_journal_entry(id,caregiver_id,revision,sealed)
          SELECT ?,?,1,? WHERE EXISTS (${eligible}) RETURNING ${metadata}`,
          )
          .bind(entry, owner, sealed, ...witness);
    const saved = await write.first();
    if (!saved) return reply(id ? 404 : 401);
    return reply(id ? 200 : 201, deleting ? { deleted: true } : saved);
  } catch {
    return reply(503);
  }
}
