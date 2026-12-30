// #174. The transport supplies only verified identities. D1 checks current
// authority and expiry inside every data operation, including retries.
import {activeMemberSql as active} from './community-wall-session.mjs';

const unexpired = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) < ?";
const member = `SELECT id FROM caregiver
  WHERE id = ? AND ${active} AND ${unexpired}
    AND EXISTS (SELECT 1 FROM community_wall_session s WHERE s.caregiver_id = caregiver.id
      AND s.session_digest = ? AND s.expires_ms = ? AND s.revoked_ms IS NULL)`;
const moderator = `SELECT s.email FROM staff_member s
  JOIN community_wall_moderator m ON m.email = s.email
  WHERE s.email = ? AND s.status = 'active' AND s.role IN ('staff','admin')
    AND m.enabled = 1 AND ${unexpired}`;
const visibleAuthor = `EXISTS (SELECT 1 FROM caregiver WHERE id = p.owner_id AND ${active})`;
// The latest Staff decision never overrides a personal hide or a deletion.
// Both member reads and new reports apply the same visibility rule.
const currentRevision = `COALESCE((SELECT MAX(v.revision)
  FROM community_wall_visibility v WHERE v.post_id = p.id), 0)`;
const hidden = `EXISTS (SELECT 1 FROM community_wall_visibility decision
  WHERE decision.post_id = p.id AND decision.revision = ${currentRevision}
    AND decision.action = 'hide')`;
const denied = {status: 403, error: 'forbidden'};
const accepted = {status: 200};
const pageSize = 20;

function access(db, actor) {
  const sql = actor.staff ? moderator : member;
  const args = [actor.id, actor.expiresAtMs];
  if (!actor.staff) args.push(actor.digest, actor.expiresAtMs);
  return {sql, args, check: db.prepare(sql).bind(...args)};
}

// Use one D1 transaction for the operation and its receipt. Never retry a
// failed batch here. The caller can reconcile using the same request ID.
async function guardedBatch(db, gate, ...statements) {
  const result = await db.batch([gate.check, ...statements]);
  if (result.length !== statements.length + 1 ||
      result.some(row => !row.success || !Array.isArray(row.results))) {
    throw new Error('Missing wall receipt');
  }
  return result[0].results.length === 1 ? result.slice(1) : null;
}

async function guarded(db, gate, ...statements) {
  const rows = await guardedBatch(db, gate, ...statements);
  return rows ? rows.at(-1).results : null;
}

export async function readWall(db, actor, {before, afterReport, reviewHidden, reviewPosts}) {
  const gate = access(db, actor);
  // Member and hidden lists use immutable post order. The cursor survives a restore or
  // removal because neither action deletes the post's sequence number.
  const cursor = before ? 'AND p.seq < (SELECT seq FROM community_wall_post WHERE id = ?)' : '';
  if (actor.staff) {
    // The default queue stays restricted to reports. The separate review page
    // does not join reports or disclose authors. Hidden text still requires
    // an individual review, even after every report has been dismissed.
    if (reviewPosts) {
      const posts = db.prepare(`SELECT p.id, p.body, p.created_at, ${currentRevision} AS revision
        FROM community_wall_post p
        WHERE EXISTS (${gate.sql}) AND p.removed_at IS NULL AND NOT ${hidden} ${cursor}
        ORDER BY p.seq DESC LIMIT ?`)
        .bind(...gate.args, ...(before ? [before] : []), pageSize + 1);
      const rows = await guarded(db, gate, posts);
      if (!rows) return denied;
      const page = rows.slice(0, pageSize);
      return {status:200, posts:page, before:rows.length > pageSize ? page.at(-1).id : null};
    }
    if (reviewHidden) {
      const review = db.prepare(`SELECT p.id, p.body, ${currentRevision} AS revision
        FROM community_wall_post p WHERE p.id = ? AND p.removed_at IS NULL
          AND EXISTS (${gate.sql}) AND ${hidden}`).bind(reviewHidden, ...gate.args);
      const rows = await guarded(db, gate, review);
      return rows ? {status:200, review:rows[0] ?? null} : denied;
    }
    // The boundary survives dismissal and post removal. Multiple reports can
    // share both a post and a timestamp, so use the immutable report ID.
    const after = afterReport ? `AND (h.reported_at, h.report_id) >
      (SELECT reported_at, report_id FROM community_wall_hide WHERE report_id = ?)` : '';
    // No reporter, owner, email, raw grant or private profile in the queue.
    const queue = db.prepare(`SELECT h.report_id, h.reason, h.reported_at, p.id, p.body,
      ${currentRevision} AS revision
      FROM community_wall_hide h JOIN community_wall_post p ON p.id = h.post_id
      WHERE EXISTS (${gate.sql}) AND h.reported_at IS NOT NULL
        AND h.dismissed_at IS NULL AND p.removed_at IS NULL ${after}
      ORDER BY h.reported_at, h.report_id LIMIT ?`)
      .bind(...gate.args, ...(afterReport ? [afterReport] : []), pageSize + 1);
    // Hidden posts must remain discoverable even after report dismissal.
    const held = db.prepare(`SELECT p.id, v.revision FROM community_wall_visibility v
      JOIN community_wall_post p ON p.id = v.post_id
      WHERE EXISTS (${gate.sql}) AND p.removed_at IS NULL
        AND v.action = 'hide' AND v.revision = ${currentRevision} ${cursor}
      ORDER BY p.seq DESC LIMIT ?`).bind(...gate.args, ...(before ? [before] : []), pageSize + 1);
    const rows = await guardedBatch(db, gate, queue, held);
    if (!rows) return denied;
    const decisions = rows[1].results;
    const page = decisions.slice(0, pageSize);
    const reports = rows[0].results.slice(0, pageSize);
    return {status: 200, reports, hidden: page,
      afterReport: rows[0].results.length > pageSize ? reports.at(-1).report_id : null,
      before: decisions.length > pageSize ? page.at(-1).id : null};
  }

  const feed = db.prepare(`SELECT p.id, p.created_at, p.author_label, p.body, p.owner_id = viewer.id AS own
    FROM community_wall_post p CROSS JOIN (${gate.sql}) viewer
    WHERE p.removed_at IS NULL AND NOT ${hidden} AND ${visibleAuthor} ${cursor}
      AND NOT EXISTS (SELECT 1 FROM community_wall_hide h
        WHERE h.viewer_id = viewer.id AND h.post_id = p.id)
    ORDER BY p.seq DESC LIMIT ?`)
    .bind(...gate.args, ...(before ? [before] : []), pageSize + 1);
  const rows = await guarded(db, gate, feed);
  if (!rows) return denied;
  const posts = rows.slice(0, pageSize).map(row => ({...row, own: row.own === 1}));
  return {status: 200, posts, before: rows.length > pageSize ? posts.at(-1).id : null};
}

function displayLabel(owner) {
  // Never fall back to a surname, email or handle. Refuse unsuitable profile
  // fields rather than echoing arbitrary data into another member's feed.
  const first = owner.first_name.trim().split(/\s+/u)[0];
  const initial = owner.last_name?.trim().match(/^\p{L}\p{M}*/u)?.[0];
  if (!initial || !/^\p{L}[\p{L}\p{M}'’-]{0,59}$/u.test(first)) return null;
  const label = `${first} ${initial.toUpperCase()}.`;
  return label.length <= 72 ? label : null;
}

async function createPost(db, gate, cmd) {
  const profile = db.prepare(`SELECT first_name, last_name FROM caregiver
    WHERE id IN (${gate.sql})`).bind(...gate.args);
  const owner = await profile.first();
  if (!owner) return denied;
  const label = displayLabel(owner);
  if (!label) return {status: 422, error: 'display_name_required'};

  // Count tombstones too. SQLite serializes this quota and uniqueness check
  // with the insert. The profile must still match the data used for the label.
  const id = crypto.randomUUID();
  const insert = db.prepare(`INSERT INTO community_wall_post
      (id, owner_id, request_id, author_label, body)
    SELECT ?, viewer.id, ?, ?, ? FROM (${gate.sql}) viewer
    WHERE EXISTS (SELECT 1 FROM caregiver WHERE id = viewer.id AND first_name = ? AND last_name = ?)
      AND (SELECT count(*) FROM community_wall_post
           WHERE owner_id = viewer.id AND created_at > unixepoch() - 3600) < 5
    ON CONFLICT(owner_id, request_id) DO NOTHING`)
    .bind(id, cmd.request_id, label, cmd.body, ...gate.args, owner.first_name, owner.last_name);
  const receipt = db.prepare(`SELECT p.id, p.body = ? AS matches FROM community_wall_post p
    JOIN (${gate.sql}) viewer ON viewer.id = p.owner_id WHERE p.request_id = ?`)
    .bind(cmd.body, ...gate.args, cmd.request_id);
  const rows = await guarded(db, gate, insert, receipt);
  if (!rows) return denied;
  if (!rows.length) {
    const current = await profile.first();
    if (!current) return denied;
    if (current.first_name !== owner.first_name || current.last_name !== owner.last_name) {
      return {status: 409, error: 'profile_changed'};
    }
    return {status: 429, error: 'post_limit'};
  }
  const row = rows[0];
  if (row.matches !== 1) return {status: 409, error: 'request_conflict'};
  return {status: id === row.id ? 201 : 200, id: row.id};
}

function hideOrReport(db, gate, cmd) {
  const reporting = cmd.action === 'report';
  return db.prepare(`INSERT INTO community_wall_hide
      (viewer_id, post_id, report_id, reason, reported_at)
    SELECT viewer.id, p.id, ?, ?, CASE WHEN ? THEN unixepoch() END
    FROM community_wall_post p CROSS JOIN (${gate.sql}) viewer
    WHERE p.id = ? AND p.owner_id <> viewer.id AND p.removed_at IS NULL AND NOT ${hidden} AND ${visibleAuthor}
    ON CONFLICT(viewer_id, post_id) DO UPDATE SET
      report_id = excluded.report_id, reason = excluded.reason, reported_at = excluded.reported_at
      WHERE community_wall_hide.report_id IS NULL AND excluded.report_id IS NOT NULL`)
    .bind(reporting ? crypto.randomUUID() : null, reporting ? cmd.reason : null,
      Number(reporting), ...gate.args, cmd.id);
}

export async function changeWall(db, actor, cmd) {
  const gate = access(db, actor);
  let statement;
  if (actor.staff) {
    if (cmd.action === 'hide' || cmd.action === 'restore') {
      // One conditional insert checks permission, expiry, current visibility
      // and expected revision before recording a decision. No report identity
      // or content is copied, and no command can restore a deleted post.
      const expected = cmd.action === 'restore' ? hidden : `NOT ${hidden}`;
      statement = db.prepare(`INSERT INTO community_wall_visibility
          (post_id, revision, action, reason, moderator)
        SELECT p.id, ? + 1, ?, ?, ? FROM community_wall_post p
        WHERE p.id = ? AND p.removed_at IS NULL AND EXISTS (${gate.sql})
          AND ${currentRevision} = ? AND ${expected}`)
        .bind(cmd.revision, cmd.action, cmd.reason ?? null, actor.id, cmd.id, ...gate.args, cmd.revision);
    } else if (cmd.action === 'dismiss') {
      statement = db.prepare(`UPDATE community_wall_hide SET dismissed_at = unixepoch(), dismissed_by = ?
        WHERE report_id = ? AND dismissed_at IS NULL AND EXISTS (${gate.sql})
          AND EXISTS (SELECT 1 FROM community_wall_post WHERE id = post_id AND removed_at IS NULL)`)
        .bind(actor.id, cmd.id, ...gate.args);
    } else if (cmd.action === 'remove') {
      // A hide followed by a restore can leave the same text on an outdated screen.
      // Check the revision in the write itself. Never disclose why a target was missed.
      const remove = db.prepare(`UPDATE community_wall_post AS p SET body = NULL, author_label = NULL,
          removed_at = unixepoch(), removal = ?, moderator = ?
        WHERE p.id = ? AND p.removed_at IS NULL AND EXISTS (${gate.sql})
          AND ${currentRevision} = ? RETURNING 1`)
        .bind(cmd.reason, actor.id, cmd.id, ...gate.args, cmd.revision);
      const rows = await guarded(db, gate, remove);
      if (!rows) return denied;
      return rows.length === 1 ? accepted : {status:409, error:'review_required'};
    }
  } else if (cmd.action === 'post') {
    return createPost(db, gate, cmd);
  } else if (cmd.action === 'hide' || cmd.action === 'report') {
    statement = hideOrReport(db, gate, cmd);
  } else if (cmd.action === 'delete') {
    statement = db.prepare(`UPDATE community_wall_post SET body = NULL, author_label = NULL,
        removed_at = unixepoch(), removal = 'owner'
      WHERE id = ? AND removed_at IS NULL AND owner_id IN (SELECT id FROM (${gate.sql}))`)
      .bind(cmd.id, ...gate.args);
  }
  // Inaccessible, already handled and missing targets get the same receipt.
  if (!statement) return denied;
  return await guarded(db, gate, statement) ? accepted : denied;
}
