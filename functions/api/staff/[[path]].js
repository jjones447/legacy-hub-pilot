import {isRespitePath, respiteRequest} from '../../_lib/respite-http.mjs';
import {supportSessionProof} from '../../_lib/support-session-proof.mjs';
import { wallRehearsalAvailable } from '../../_lib/portal-test-inbox.mjs';
import { confirmationActor } from '../../_lib/agent-confirmation.mjs';
import { staffSupportRequest } from '../../_lib/portal-support-staff-http.mjs';
// GET/POST /api/staff/[[path]] — staff endpoints for queue and caregiver management (slice 08).
import { getActor } from '../../_lib/actor.js';
import { internalError } from '../../_lib/errors.js';
import * as caregiversDomain from '../../_lib/domain/caregivers.js';
import * as eventsDomain from '../../_lib/domain/events.js';
import { getStaffMember, listStaff, updateStaffMember, createStaffMember } from '../../_lib/staff.js';
import { staffSeries, caregiversWithCheckins } from '../../_lib/wellness.js';
import { _resetContentCache } from '../../_content.mjs';
import { listSubscribers, subscribedForExport, subscribersCsv } from '../../_lib/newsletter.mjs';
import { NEWSLETTER_TEST_PATH, newsletterTestSend } from '../../_lib/newsletter-test-send.mjs';
import { staffCaregiverProfile, staffProfileSummary } from '../../_lib/caregiver-profile-staff.js';
import * as journey from '../../_lib/journey-needs.mjs';
import * as timeline from '../../_lib/journey-timeline.mjs';
import * as feedback from '../../_lib/journey-feedback.mjs';
import * as queue from '../../_lib/journey-queue.mjs';

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Caregiver journey increment 1 (#158). 404 unless CAREGIVER_JOURNEY is '1'. Writes are
// same-origin JSON only, bounded to 4 KB; the actor always comes from the verified request.
const JOURNEY_BODY_MAX = 4096;

function journeyOff() {
  return json({ ok: false, error: 'not found' }, 404);
}

async function journeyBody(request, url) {
  if (request.headers.get('Origin') !== url.origin ||
      ![null, 'same-origin'].includes(request.headers.get('Sec-Fetch-Site'))) {
    return { response: json({ ok: false, error: 'Refresh the staff page and try again.' }, 403) };
  }
  if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    return { response: json({ ok: false, error: 'Use a JSON request.' }, 415) };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > JOURNEY_BODY_MAX) {
    return { response: json({ ok: false, error: 'The request is too large.' }, 413) };
  }
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return { body };
  } catch {
    return { response: json({ ok: false, error: 'Send a valid JSON object.' }, 400) };
  }
}

async function journeyResult(work) {
  try {
    const { status, ...rest } = await work();
    return json(rest, status);
  } catch (error) {
    if (journey.isJourneySchemaMissing(error)) return json({ ok: false, error: 'journey_unavailable' }, 503);
    console.error('journey handler error:', error instanceof Error ? error.name : typeof error);
    return json({ ok: false, error: 'internal_error' }, 500);
  }
}

function positiveId(segment) {
  const id = Number(segment);
  return /^\d+$/.test(segment) && Number.isSafeInteger(id) && id >= 1 ? id : null;
}

export async function onRequestGet({ request, env, data }) {
  if (isRespitePath(new URL(request.url).pathname, 'staff')) return respiteRequest({request, env, data});
  if (new URL(request.url).pathname.startsWith('/api/staff/support-requests')) return staffSupportRequest({request,env,data});
  try {
    const url = new URL(request.url);
    if (url.pathname === NEWSLETTER_TEST_PATH) return await newsletterTestSend({ request, env, data });
    const pathSegments = url.pathname.split('/').filter(Boolean); // ['api', 'staff', 'queue'] or ['api', 'staff', 'caregiver', ':id']

    if (pathSegments.length < 3) {
      return json({ ok: false, error: 'invalid route parameters' }, 400);
    }

    const subRoute = pathSegments[2];

    if (subRoute === 'caregiver-profile' || subRoute === 'profile-summary') {
      try {
        return await (subRoute === 'caregiver-profile' ? staffCaregiverProfile : staffProfileSummary)({ request, env, data });
      } catch (error) {
        // Database errors may contain sensitive bound values. Do not pass them
        // through the older generic staff logger or cache an error response.
        console.error('profile staff handler error:', error instanceof Error ? error.name : typeof error);
        return new Response(JSON.stringify({ ok: false, error: 'internal_error' }), {
          status: 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }
    }

    if (subRoute === 'queue') {
      // GET /api/staff/queue — open follow-up items
      const { results } = await env.LEGACY_DB.prepare(`
        SELECT f.id, f.caregiver_id, f.kind, f.detail, f.due, f.status, f.source, f.external_ref, f.created_at,
               c.first_name AS caregiver_first_name, c.last_name AS caregiver_last_name
        FROM followup f
        JOIN caregiver c ON f.caregiver_id = c.id
        WHERE f.status = 'open'
          AND ${caregiversDomain.notInternalTestCaregiverSql('c')}
        ORDER BY COALESCE(f.due, f.created_at) ASC, f.created_at ASC
      `).all();

      return json({ ok: true, queue: results });
    }

    if (subRoute === 'journey-queue') {
      // GET /api/staff/journey-queue — staff follow-up list and basic counts (#158 increment 4).
      // Read-only projection; no free text or contact details; small counts withheld.
      if (!queue.journeyEnabled(env)) return journeyOff();
      return journeyResult(() => queue.readJourneyQueue(env.LEGACY_DB, getActor(request, env)));
    }

    if (subRoute === 'caregiver' && pathSegments.length === 5 && pathSegments[4] === 'journey') {
      // GET /api/staff/caregiver/:id/journey — needs with history, task planning fields, assignable Staff
      if (!journey.journeyEnabled(env)) return journeyOff();
      return journeyResult(() => journey.readJourney(env.LEGACY_DB, getActor(request, env), pathSegments[3]));
    }

    if (subRoute === 'caregiver' && pathSegments.length === 5 && pathSegments[4] === 'timeline') {
      // GET /api/staff/caregiver/:id/timeline — recommended/scheduled/received projection (#158 increment 2)
      if (!timeline.journeyEnabled(env)) return journeyOff();
      return journeyResult(() => timeline.readTimeline(env.LEGACY_DB, getActor(request, env), pathSegments[3]));
    }

    if (subRoute === 'caregiver' && pathSegments.length === 5 && pathSegments[4] === 'feedback') {
      // GET /api/staff/caregiver/:id/feedback — the caregiver's own feedback answers (#158 increment 3)
      if (!feedback.journeyEnabled(env)) return journeyOff();
      return journeyResult(() => feedback.readFeedback(env.LEGACY_DB, getActor(request, env), pathSegments[3]));
    }

    if (subRoute === 'caregiver') {
      // GET /api/staff/caregiver/:id — profile + registrations + grants/awards + followups + notes
      if (pathSegments.length !== 4) {
        return json({ ok: false, error: 'missing caregiver id' }, 400);
      }
      const caregiverId = pathSegments[3];

      // 1. Profile
      const profile = await env.LEGACY_DB.prepare(`
        SELECT * FROM caregiver WHERE id = ?
      `).bind(caregiverId).first();

      if (!profile) {
        return json({ ok: false, error: 'caregiver not found' }, 404);
      }

      // 2. Registrations
      const { results: registrations } = await env.LEGACY_DB.prepare(`
        SELECT r.id, r.event_id, r.status, r.source, r.external_ref, r.created_at, r.updated_at,
               e.title AS event_title, e.starts_at AS event_starts_at, e.location AS event_location
        FROM registration r
        JOIN event e ON r.event_id = e.id
        WHERE r.caregiver_id = ?
        ORDER BY e.starts_at DESC
      `).bind(caregiverId).all();

      // 3. Grant applications & awards
      const { results: grants } = await env.LEGACY_DB.prepare(`
        SELECT g.id, g.requested_for, g.status, g.review_notes, g.source, g.external_ref, g.created_at, g.updated_at,
               a.id AS award_id, a.amount AS award_amount, a.care_package AS award_care_package, a.outcome AS award_outcome
        FROM grant_application g
        LEFT JOIN award a ON g.id = a.grant_application_id
        WHERE g.caregiver_id = ?
        ORDER BY g.created_at DESC
      `).bind(caregiverId).all();

      // 4. Followups
      const { results: followups } = await env.LEGACY_DB.prepare(`
        SELECT id, kind, detail, due, status, source, external_ref, created_at
        FROM followup
        WHERE caregiver_id = ?
        ORDER BY created_at DESC
      `).bind(caregiverId).all();

      // 5. Notes
      const { results: notes } = await env.LEGACY_DB.prepare(`
        SELECT id, author, body, visibility, status, created_at
        FROM note
        WHERE caregiver_id = ? AND status = 'active'
        ORDER BY created_at DESC
      `).bind(caregiverId).all();

      // 6. Contact history
      const { results: contact_history } = await env.LEGACY_DB.prepare(`
        SELECT id, caregiver_id, occurred_at, channel, direction, summary, recorded_by, created_at
        FROM contact_history
        WHERE caregiver_id = ?
        ORDER BY occurred_at DESC, created_at DESC
      `).bind(caregiverId).all();

      return json({
        ok: true,
        profile,
        registrations,
        grants,
        followups,
        notes,
        contact_history
      });
    }

    if (subRoute === 'caregivers') {
      // GET /api/staff/caregivers — caregiver search/filter
      const q = (url.searchParams.get('q') || '').trim();
      const segment = (url.searchParams.get('segment') || '').trim();
      const status = (url.searchParams.get('status') || '').trim();
      const caregiverType = (url.searchParams.get('caregiver') || '').trim();
      const limitRaw = parseInt(url.searchParams.get('limit') || '25', 10);
      const offsetRaw = parseInt(url.searchParams.get('offset') || '0', 10);

      const limit = Math.min(Math.max(isNaN(limitRaw) ? 25 : limitRaw, 1), 100);
      const offset = Math.max(isNaN(offsetRaw) ? 0 : offsetRaw, 0);

      const conditions = [];
      const params = [];

      if (q) {
        const pattern = `%${q}%`;
        conditions.push(`(
          c.first_name LIKE ? OR
          c.last_name LIKE ? OR
          (c.first_name || ' ' || c.last_name) LIKE ? OR
          c.email LIKE ? OR
          c.phone LIKE ?
        )`);
        params.push(pattern, pattern, pattern, pattern, pattern);
      }

      if (segment === 'qa_test') {
        conditions.push(caregiversDomain.isInternalTestCaregiverSql('c'));
      } else if (segment) {
        conditions.push(`EXISTS (
          SELECT 1 FROM json_each(COALESCE(NULLIF(c.segment_tags, ''), '[]'))
          WHERE value = ?
        )`);
        params.push(segment);
      }

      if (status) {
        conditions.push(`c.status = ?`);
        params.push(status);
      }

      if (caregiverType && !['yes', 'no', 'unknown'].includes(caregiverType)) {
        return json({ ok: false, error: 'caregiver must be yes, no or unknown' }, 400);
      }
      const { results: columns } = await env.LEGACY_DB.prepare('PRAGMA table_info(caregiver)').all();
      const supportsCaregiverType = columns.some(column => column.name === 'is_caregiver');
      if (caregiverType && !supportsCaregiverType) {
        return json({ ok: false, supportsCaregiverType, error: 'Caregiver type is unavailable.' }, 409);
      }

      if (caregiverType === 'yes' || caregiverType === 'no') {
        conditions.push(`c.is_caregiver = ?`);
        params.push(caregiverType);
      } else if (caregiverType === 'unknown') {
        conditions.push(`c.is_caregiver IS NULL`);
      }

      if (!caregiversDomain.INTERNAL_TEST_QUERY_SEGMENTS.includes(segment)) {
        conditions.push(caregiversDomain.notInternalTestCaregiverSql('c'));
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      // Count total
      const countSql = `SELECT COUNT(*) AS total FROM caregiver c ${whereClause}`;
      const countRow = await env.LEGACY_DB.prepare(countSql).bind(...params).first();
      const total = countRow ? countRow.total : 0;

      // Select caregivers
      const selectSql = `
        SELECT c.*
        FROM caregiver c
        ${whereClause}
        ORDER BY c.updated_at DESC, c.id DESC
        LIMIT ? OFFSET ?
      `;
      const selectParams = [...params, limit, offset];
      const { results: caregivers } = await env.LEGACY_DB.prepare(selectSql).bind(...selectParams).all();

      return json({
        ok: true,
        caregivers,
        supportsCaregiverType,
        total,
        limit,
        offset
      });
    }

    if (subRoute === 'content') {
      // GET /api/staff/content -- published content items & content type schemas
      const { results: items } = await env.LEGACY_DB.prepare(`
        SELECT id, type_id, data, status, updated_by, updated_at
        FROM content_item
        WHERE status = 'published'
        ORDER BY type_id ASC, id ASC
      `).all();

      const { results: types } = await env.LEGACY_DB.prepare(`
        SELECT id, json_schema
        FROM content_type
        ORDER BY id ASC
      `).all();

      return json({
        ok: true,
        items: items || [],
        content_items: items || [],
        types: types || [],
        content_types: types || []
      });
    }

    if (subRoute === 'recent-changes') {
      // The staff change log includes supported event/team edits too, not every
      // auth/provider diagnostic stream. Preserve original audit insertion order.
      const { results: changes } = await env.LEGACY_DB.prepare(`
        SELECT id, actor, action, entity, entity_id, before_json, after_json, at
        FROM audit_log
        WHERE (
          action LIKE 'content_item.%'
          OR action LIKE 'caregiver.%'
          OR (entity IN ('content_item', 'caregiver') AND action = 'undo')
          OR action LIKE '%.undo'
          OR (entity = 'event' AND action IN ('event.create', 'event.update', 'event.publish', 'event.unpublish', 'event.archive', 'event.photo.updated'))
          OR (entity = 'staff_member' AND action IN ('staff.created', 'staff.updated', 'staff.first_sign_in'))
        )
        AND NOT (
          (entity = 'caregiver' OR action LIKE 'caregiver.%')
          AND EXISTS (
            SELECT 1 FROM caregiver c
            WHERE c.id = audit_log.entity_id
              AND ${caregiversDomain.isInternalTestCaregiverSql('c')}
          )
        )
        ORDER BY id DESC
        LIMIT 50
      `).all();

      // Find all already undone audit IDs
      const undoneIds = new Set();
      const { results: undoLogs } = await env.LEGACY_DB.prepare(
        "SELECT before_json, after_json FROM audit_log WHERE action = 'undo' OR action LIKE '%.undo'"
      ).all();

      for (const u of (undoLogs || [])) {
        for (const str of [u.before_json, u.after_json]) {
          if (!str) continue;
          try {
            const parsed = JSON.parse(str);
            const uId = parsed.original_audit_id ?? parsed.undone_audit_id ?? parsed.audit_id;
            if (uId) undoneIds.add(Number(uId));
          } catch {}
        }
      }

      const nonRestorableActions = [
        'event.photo.updated',
        'caregiver.contact_added',
        'caregiver.note_added',
        'undo'
      ];

      const enriched = (changes || []).map(row => {
        const isNonRestorable = nonRestorableActions.includes(row.action) ||
                                row.entity === 'event' || row.entity === 'staff_member' ||
                                row.action.startsWith('grant.') ||
                                row.action.startsWith('agent_change.') ||
                                row.action.endsWith('.undo') ||
                                !row.before_json;
        const isUndone = undoneIds.has(Number(row.id));
        const restorable = !isNonRestorable && !isUndone;
        return {
          ...row,
          restorable,
          can_undo: restorable,
          is_undone: isUndone
        };
      });

      return json({
        ok: true,
        changes: enriched,
        recent_changes: enriched
      });
    }

    if (subRoute === 'events') {
      // GET /api/staff/events -- all events with registration counts and status
      const { results } = await env.LEGACY_DB.prepare(`
        SELECT e.id, e.title, e.type, e.starts_at, e.ends_at, e.location, e.capacity,
               e.recurring, e.publish_state, e.created_at, e.updated_at, e.description, e.registration_url,
               e.photo_key, e.photo_alt,
               COUNT(r.id) AS registered_count
        FROM event e
        LEFT JOIN registration r ON e.id = r.event_id
          AND r.status IN ('registered', 'attended')
          AND NOT EXISTS (
            SELECT 1 FROM caregiver c
            WHERE c.id = r.caregiver_id
              AND ${caregiversDomain.isInternalTestCaregiverSql('c')}
          )
        GROUP BY e.id
        ORDER BY e.starts_at ASC
      `).all();

      return json({ ok: true, events: results });
    }

    if (subRoute === 'subscribers' || subRoute === 'subscribers.csv') {
      // GET /api/staff/subscribers[?q=&status=&limit=] -- email list (schema/0020), read-only.
      // GET /api/staff/subscribers.csv (or ?format=csv) -- every subscribed address as CSV.
      // Never returns unsubscribe tokens. Staff-only: /api/staff/ is behind the Access guard.
      if (pathSegments.length !== 3) return json({ ok: false, error: 'unsupported route' }, 404);
      if (subRoute === 'subscribers.csv' || url.searchParams.get('format') === 'csv') {
        const rows = await subscribedForExport(env.LEGACY_DB);
        await env.LEGACY_DB.prepare(`
          INSERT INTO audit_log (actor, action, entity, after_json) VALUES (?, 'subscriber.export', 'email_subscriber', ?)
        `).bind(getActor(request, env), JSON.stringify({ rows: rows.length })).run();
        const date = new Date().toISOString().slice(0, 10);
        return new Response('﻿' + subscribersCsv(rows), {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="legacy-email-subscribers-${date}.csv"`,
            'cache-control': 'no-store',
          },
        });
      }
      const list = await listSubscribers(env.LEGACY_DB, {
        q: url.searchParams.get('q') || '',
        status: url.searchParams.get('status') || '',
        limit: url.searchParams.get('limit') || 200,
      });
      const response = json({ ok: true, ...list });
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }

    if (subRoute === 'me') {
      // GET /api/staff/me -- the signed-in person's staff record (role decides admin controls)
      const actor = getActor(request, env);
      const member = await getStaffMember(env.LEGACY_DB, actor);
      const supportEnabled = env.PORTAL_SUPPORT_REQUEST_ENABLED === '1' && member?.status === 'active'
        && ['staff','admin'].includes(member.role) && confirmationActor(data) === member.email;
      const supportProof = url.search === '?support=1' && supportEnabled
        ? await supportSessionProof(request, 'staff', member.email) : null;
      const rehearsal = !url.search && member?.role === 'admin' && member.status === 'active'
        && confirmationActor(data) === member.email && await wallRehearsalAvailable(request, env, data);
      const response = json({ ok: true, me: member || { email: actor, display_name: null, role: 'staff', status: 'active' },
        ...(rehearsal ? {wall_rehearsal:true} : {}),
        ...(url.search === '?support=1' ? { capabilities: { support_requests: Boolean(supportProof) } } : {}),
        ...(supportProof ? {support_session: supportProof} : {}) });
      response.headers.set('Cache-Control', 'no-store');
      return response;
    }

    if (subRoute === 'wellness') {
      // GET /api/staff/wellness?caregiver=<id>&caregiver=<id>&range=month|quarter|year
      // With no caregiver, returns who has check-ins (for the selector).
      const ids = url.searchParams.getAll('caregiver');
      if (ids.length === 0) {
        return json({ ok: true, caregivers: await caregiversWithCheckins(env.LEGACY_DB) });
      }
      return json({ ok: true, ...(await staffSeries(env.LEGACY_DB, ids, url.searchParams.get('range') || 'quarter')) });
    }

    if (subRoute === 'team') {
      // GET /api/staff/team -- everyone who has a staff record
      return json({ ok: true, team: await listStaff(env.LEGACY_DB) });
    }

    return json({ ok: false, error: 'unsupported route' }, 404);
  } catch (e) {
    return internalError('/api/staff GET', e);
  }
}

export async function onRequestPost({ request, env, data }) {
  if (isRespitePath(new URL(request.url).pathname, 'staff')) return respiteRequest({request, env, data});
  if (new URL(request.url).pathname.startsWith('/api/staff/support-requests')) return staffSupportRequest({request,env,data});
  try {
    const url = new URL(request.url);
    if (url.pathname === NEWSLETTER_TEST_PATH) return await newsletterTestSend({ request, env, data });
    const pathSegments = url.pathname.split('/').filter(Boolean);

    if (pathSegments.length === 3 && pathSegments[2] === 'caregivers') {
      // Browser-only record creation; separate from enrollment/intake and staff access.
      if (request.headers.get('Origin') !== url.origin ||
          ![null, 'same-origin'].includes(request.headers.get('Sec-Fetch-Site'))) {
        return json({ ok: false, error: 'Refresh the staff page before adding a person.' }, 403);
      }
      if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json({ ok: false, error: 'Use a JSON record.' }, 415);
      }
      const reader = request.body?.getReader();
      if (!reader) return json({ ok: false, error: 'Enter a caregiver record.' }, 400);
      let body;
      try {
        const chunks = []; let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 4096) { await reader.cancel(); return json({ ok: false, error: 'The record is too large.' }, 413); }
          chunks.push(value);
        }
        const bytes = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      } catch { return json({ ok: false, error: 'Enter a valid caregiver record.' }, 400); }
      finally { reader.releaseLock(); }
      const result = await caregiversDomain.create(env.LEGACY_DB, body, getActor(request, env));
      return json(result, result.status);
    }

    if (pathSegments.length === 3 && pathSegments[2] === 'team') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }
      const result = await createStaffMember(env.LEGACY_DB, getActor(request, env), body);
      if (!result.ok) return json({ ok: false, error: result.error }, result.status);
      return json({ ok: true, member: result.member }, result.status);
    }

    // Timeline writes (#158 increment 2): recommendations, their state, and delivery evidence.
    if ((pathSegments.length === 5 && pathSegments[2] === 'caregiver' &&
          ['recommendations', 'deliveries'].includes(pathSegments[4])) ||
        (pathSegments.length === 5 && pathSegments[2] === 'recommendation' && pathSegments[4] === 'state') ||
        (pathSegments.length === 5 && pathSegments[2] === 'delivery' && pathSegments[4] === 'correct')) {
      if (!timeline.journeyEnabled(env)) return journeyOff();
      const [, , kind, target, action] = pathSegments;
      const id = kind === 'caregiver' ? target : positiveId(target);
      if (!id) return json({ ok: false, error: `invalid ${kind} id` }, 400);
      const { body, response } = await journeyBody(request, url);
      if (response) return response;
      const actor = getActor(request, env);
      return journeyResult(() => {
        if (action === 'recommendations') return timeline.createRecommendation(env.LEGACY_DB, actor, id, body);
        if (action === 'deliveries') return timeline.recordDelivery(env.LEGACY_DB, actor, id, body);
        if (kind === 'recommendation') return timeline.setRecommendationState(env.LEGACY_DB, actor, id, body);
        return timeline.correctDelivery(env.LEGACY_DB, actor, id, body);
      });
    }

    // Feedback writes (#158 increment 3): Staff record a verbatim phone/in-person answer or
    // correct one. The caregiver's own portal answers are never written here.
    if ((pathSegments.length === 5 && pathSegments[2] === 'caregiver' && pathSegments[4] === 'feedback') ||
        (pathSegments.length === 5 && pathSegments[2] === 'feedback' && pathSegments[4] === 'revise')) {
      if (!feedback.journeyEnabled(env)) return journeyOff();
      const [, , kind, target, action] = pathSegments;
      const id = kind === 'caregiver' ? target : positiveId(target);
      if (!id) return json({ ok: false, error: `invalid ${kind} id` }, 400);
      const { body, response } = await journeyBody(request, url);
      if (response) return response;
      const actor = getActor(request, env);
      return journeyResult(() => kind === 'caregiver'
        ? feedback.createFeedback(env.LEGACY_DB, { actor, caregiverId: id,
            respondent: 'staff_recorded_verbatim', input: body })
        : feedback.reviseFeedback(env.LEGACY_DB, { actor, caregiverId: null,
            respondent: 'staff_recorded_verbatim', input: body }));
    }

    // Journey writes (#158 increment 1).
    if ((pathSegments.length === 5 && pathSegments[2] === 'caregiver' && pathSegments[4] === 'needs') ||
        (pathSegments.length === 5 && pathSegments[2] === 'need' && pathSegments[4] === 'state') ||
        (pathSegments.length === 5 && pathSegments[2] === 'followup' && ['plan', 'close'].includes(pathSegments[4]))) {
      if (!journey.journeyEnabled(env)) return journeyOff();
      const [, , kind, target, action] = pathSegments;
      const id = kind === 'caregiver' ? target : positiveId(target);
      if (!id) return json({ ok: false, error: `invalid ${kind} id` }, 400);
      const { body, response } = await journeyBody(request, url);
      if (response) return response;
      const actor = getActor(request, env);
      return journeyResult(() => {
        if (kind === 'caregiver') return journey.createNeed(env.LEGACY_DB, actor, id, body);
        if (kind === 'need') return journey.setNeedState(env.LEGACY_DB, actor, id, body);
        return (action === 'plan' ? journey.planTask : journey.closeTask)(env.LEGACY_DB, actor, id, body);
      });
    }

    // 1. POST /api/staff/followup/:id/resolve
    if (pathSegments.length === 5 && pathSegments[2] === 'followup' && pathSegments[4] === 'resolve') {
      const id = Number(pathSegments[3]);
      if (!/^\d+$/.test(pathSegments[3]) || !Number.isSafeInteger(id) || id < 1) {
        return json({ ok: false, error: 'invalid followup id' }, 400);
      }
      if (request.headers.get('Origin') !== url.origin ||
          ![null, 'same-origin'].includes(request.headers.get('Sec-Fetch-Site'))) {
        return json({ ok: false, error: 'Refresh the staff page before reviewing this item.' }, 403);
      }
      if ((request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        return json({ ok: false, error: 'Use a JSON review decision.' }, 415);
      }
      const body = await request.json().catch(() => null);
      const targetStatus = body?.status;
      if (!['done', 'dismissed'].includes(targetStatus)) {
        return json({ ok: false, error: "status must be 'done' or 'dismissed'" }, 400);
      }

      const [update] = await env.LEGACY_DB.batch([
        // With the journey on (0024 applied), the queue's Reviewed button also records who
        // completed the task and when, and moves its revision so an open plan/close form is stale.
        journey.journeyEnabled(env)
          ? journey.queueResolveStatement(env.LEGACY_DB, getActor(request, env), id, targetStatus)
          : env.LEGACY_DB.prepare(`
            UPDATE followup SET status = ?
            WHERE id = ? AND status = 'open' AND source IS NOT 'portal_owner_support_request'
          `).bind(targetStatus, id),
        env.LEGACY_DB.prepare(`
          INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
          SELECT ?, 'followup.resolve', 'followup', ?, ?, ? WHERE changes() = 1
        `).bind(getActor(request, env), String(id), JSON.stringify({ status: 'open' }), JSON.stringify({ status: targetStatus })),
      ]);
      if (!update.meta.changes) {
        const row = await env.LEGACY_DB.prepare('SELECT status, source FROM followup WHERE id = ?').bind(id).first();
        if (!row) return json({ ok: false, error: 'followup not found' }, 404);
        if (row.source === 'portal_owner_support_request') {
          return json({ ok: false, error: 'use_support_status' }, 409);
        }
        if (row.status === 'open' && journey.journeyEnabled(env)) {
          const refused = await journey.queueResolveRefusal(env.LEGACY_DB, getActor(request, env), id);
          if (refused) return json({ ok: false, error: refused.error }, refused.status);
        }
        return json({ ok: false, error: `cannot resolve from status ${row.status}` }, 409);
      }
      return json({ ok: true });
    }

    // 2. POST /api/staff/caregiver/:id/contact
    if (pathSegments.length === 5 && pathSegments[2] === 'caregiver' && pathSegments[4] === 'contact') {
      const caregiverId = pathSegments[3];
      if (!caregiverId) {
        return json({ ok: false, error: 'missing caregiver id' }, 400);
      }

      const caregiver = await env.LEGACY_DB.prepare(`
        SELECT id FROM caregiver WHERE id = ?
      `).bind(caregiverId).first();

      if (!caregiver) {
        return json({ ok: false, error: 'caregiver not found' }, 404);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json({ ok: false, error: 'body must be a JSON object' }, 400);
      }

      const allowedKeys = ['occurred_at', 'channel', 'direction', 'summary'];
      for (const key of Object.keys(body)) {
        if (!allowedKeys.includes(key)) {
          return json({ ok: false, error: `unknown or forbidden field: ${key}` }, 400);
        }
      }

      const { occurred_at, channel, direction, summary } = body;

      if (!occurred_at || typeof occurred_at !== 'string' || isNaN(Date.parse(occurred_at))) {
        return json({ ok: false, error: 'occurred_at must be a valid ISO timestamp string' }, 400);
      }

      const validChannels = ['phone', 'email', 'in_person', 'event', 'other'];
      if (!channel || !validChannels.includes(channel)) {
        return json({ ok: false, error: `channel must be one of: ${validChannels.join(', ')}` }, 400);
      }

      const validDirections = ['inbound', 'outbound'];
      if (!direction || !validDirections.includes(direction)) {
        return json({ ok: false, error: `direction must be one of: ${validDirections.join(', ')}` }, 400);
      }

      if (!summary || typeof summary !== 'string' || !summary.trim()) {
        return json({ ok: false, error: 'summary is required and must not be empty' }, 400);
      }

      const actor = getActor(request, env);

      // The original audit captures the preceding contact INSERT's ID in this transaction.
      // Keep last_insert_rowid() inside the ordered batch, not in a separate call.
      const [insertResult] = await env.LEGACY_DB.batch([
        env.LEGACY_DB.prepare(`
          INSERT INTO contact_history (caregiver_id, occurred_at, channel, direction, summary, recorded_by)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(caregiverId, occurred_at, channel, direction, summary.trim(), actor),
        env.LEGACY_DB.prepare(`
          INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
          VALUES (?, 'caregiver.contact_added', 'caregiver', ?, NULL,
            json_object('contact_id', last_insert_rowid(), 'occurred_at', ?, 'channel', ?,
              'direction', ?, 'summary', ?, 'recorded_by', ?))
        `).bind(actor, caregiverId, occurred_at, channel, direction, summary.trim(), actor)
      ]);

      const newId = insertResult?.meta?.last_row_id || insertResult?.lastRowId || null;

      return json({
        ok: true,
        contact: {
          id: newId,
          caregiver_id: caregiverId,
          occurred_at,
          channel,
          direction,
          summary: summary.trim(),
          recorded_by: actor
        }
      }, 201);
    }

    // 3. POST /api/staff/caregiver/:id/note
    if (pathSegments.length === 5 && pathSegments[2] === 'caregiver' && pathSegments[4] === 'note') {
      const caregiverId = pathSegments[3];
      if (!caregiverId) {
        return json({ ok: false, error: 'missing caregiver id' }, 400);
      }

      const caregiver = await env.LEGACY_DB.prepare(`
        SELECT id FROM caregiver WHERE id = ?
      `).bind(caregiverId).first();

      if (!caregiver) {
        return json({ ok: false, error: 'caregiver not found' }, 404);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return json({ ok: false, error: 'body must be a JSON object' }, 400);
      }

      const allowedKeys = ['body'];
      for (const key of Object.keys(body)) {
        if (!allowedKeys.includes(key)) {
          return json({ ok: false, error: `unknown or forbidden field: ${key}` }, 400);
        }
      }

      if (!('body' in body)) {
        return json({ ok: false, error: 'body is required' }, 400);
      }

      if (typeof body.body !== 'string') {
        return json({ ok: false, error: 'body must be a string' }, 400);
      }

      const trimmedBody = body.body.trim();
      if (!trimmedBody) {
        return json({ ok: false, error: 'body is required and must not be empty' }, 400);
      }

      if (trimmedBody.length > 2000) {
        return json({ ok: false, error: 'body exceeds maximum length of 2000 characters' }, 400);
      }

      const actor = getActor(request, env);

      // Within this ordered transaction, the audit captures the preceding note INSERT's ID.
      // Do not move last_insert_rowid() to a separate call or use the audit INSERT's result.
      const [insertResult] = await env.LEGACY_DB.batch([
        env.LEGACY_DB.prepare(`
          INSERT INTO note (caregiver_id, author, body, visibility, status)
          VALUES (?, ?, ?, 'staff', 'active')
        `).bind(caregiverId, actor, trimmedBody),
        env.LEGACY_DB.prepare(`
          INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
          VALUES (?, 'caregiver.note_added', 'caregiver', ?, NULL,
            json_object('note_id', last_insert_rowid(), 'author', ?, 'body', ?))
        `).bind(actor, caregiverId, actor, trimmedBody)
      ]);

      const newId = insertResult?.meta?.last_row_id || insertResult?.lastRowId || null;

      const createdNote = await env.LEGACY_DB.prepare(`
        SELECT id, caregiver_id, author, body, visibility, status, created_at
        FROM note WHERE id = ?
      `).bind(newId).first();

      return json({
        ok: true,
        note: createdNote
      }, 201);
    }

    // 4. POST /api/staff/note/:id/archive
    if (pathSegments.length === 5 && pathSegments[2] === 'note' && pathSegments[4] === 'archive') {
      const id = parseInt(pathSegments[3], 10);
      if (isNaN(id)) {
        return json({ ok: false, error: 'invalid note id' }, 400);
      }

      const note = await env.LEGACY_DB.prepare(`
        SELECT id, caregiver_id, author, body, status, created_at FROM note WHERE id = ?
      `).bind(id).first();

      if (!note) {
        return json({ ok: false, error: 'note not found' }, 404);
      }

      if (note.status === 'archived') {
        return json({ ok: false, error: 'note is already archived' }, 409);
      }

      const actor = getActor(request, env);

      // Archival and its original caregiver audit must commit together.
      await env.LEGACY_DB.batch([
        env.LEGACY_DB.prepare(`
          UPDATE note SET status = 'archived' WHERE id = ?
        `).bind(id),
        env.LEGACY_DB.prepare(`
          INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
          VALUES (?, 'caregiver.note_archived', 'caregiver', ?, ?, ?)
        `).bind(
          actor,
          note.caregiver_id,
          JSON.stringify({ note_id: id, status: note.status }),
          JSON.stringify({ note_id: id, status: 'archived' })
        )
      ]);

      return json({ ok: true });
    }

    // 5. POST /api/staff/undo/:audit_id
    if (pathSegments.length === 4 && pathSegments[2] === 'undo') {
      const auditId = parseInt(pathSegments[3], 10);
      if (isNaN(auditId)) {
        return json({ ok: false, error: 'invalid audit id' }, 400);
      }

      const original = await env.LEGACY_DB.prepare(`
        SELECT * FROM audit_log WHERE id = ?
      `).bind(auditId).first();

      if (!original) {
        return json({ ok: false, error: 'audit log entry not found' }, 404);
      }

      // Refusal 1: missing before_json
      if (!original.before_json) {
        return json({ ok: false, error: 'cannot undo change: no before_json recorded' }, 409);
      }

      // Refusal 2: non-restorable actions (grant transitions, contact appends, note additions, undo)
      const nonRestorableActions = [
        'event.photo.updated',
        'caregiver.contact_added',
        'caregiver.note_added',
        'undo'
      ];
      if (
        nonRestorableActions.includes(original.action) ||
        original.action.startsWith('grant.') ||
        original.action.startsWith('agent_change.') ||
        original.action.endsWith('.undo')
      ) {
        return json({ ok: false, error: `action ${original.action} is not restorable` }, 409);
      }

      // Refusal 3: already undone
      const { results: existingUndos } = await env.LEGACY_DB.prepare(
        "SELECT before_json, after_json FROM audit_log WHERE action = 'undo' OR action LIKE '%.undo'"
      ).all();

      let alreadyUndone = false;
      for (const u of (existingUndos || [])) {
        for (const str of [u.before_json, u.after_json]) {
          if (!str) continue;
          try {
            const parsed = JSON.parse(str);
            const uId = parsed.original_audit_id ?? parsed.undone_audit_id ?? parsed.audit_id;
            if (Number(uId) === auditId) {
              alreadyUndone = true;
              break;
            }
          } catch {}
        }
        if (alreadyUndone) break;
      }

      if (alreadyUndone) {
        return json({ ok: false, error: `audit entry ${auditId} has already been undone` }, 409);
      }

      const actor = getActor(request, env);
      let beforeObj;
      try {
        beforeObj = JSON.parse(original.before_json);
      } catch (e) {
        return json({ ok: false, error: 'malformed before_json in audit log' }, 409);
      }

      let contentUndoStatements = null;
      if (original.action === 'caregiver.note_archived') {
        const noteId = beforeObj.note_id;
        const noteStatus = beforeObj.status || 'active';
        if (!noteId) {
          return json({ ok: false, error: 'missing note_id in before_json' }, 409);
        }
        await env.LEGACY_DB.prepare(
          "UPDATE note SET status = ? WHERE id = ?"
        ).bind(noteStatus, noteId).run();
      } else if (original.entity === 'caregiver' || original.action.startsWith('caregiver.')) {
        const ALLOWED_CAREGIVER_FIELDS = [
          'first_name',
          'last_name',
          'email',
          'phone',
          'preferred_contact',
          'relationship_to_patient',
          'patient_diagnosis_stage',
          'care_setting',
          'notes',
          'caring_for',
          'relationship',
          'status',
          'segment_tags',
          'sanctuary_member',
          'outcome_status',
          'outcome_notes'
        ];

        const setClauses = [];
        const params = [];
        for (const [key, val] of Object.entries(beforeObj)) {
          if (ALLOWED_CAREGIVER_FIELDS.includes(key)) {
            setClauses.push(`${key} = ?`);
            params.push(val);
          }
        }

        if (setClauses.length > 0) {
          setClauses.push("updated_at = datetime('now')");
          if ('outcome_status' in beforeObj || 'outcome_notes' in beforeObj) {
            setClauses.push("outcome_updated_at = datetime('now')");
          }
          params.push(original.entity_id);
          await env.LEGACY_DB.prepare(
            `UPDATE caregiver SET ${setClauses.join(', ')} WHERE id = ?`
          ).bind(...params).run();
        }
      } else if (original.entity === 'content_item' || original.action.startsWith('content_item.')) {
        contentUndoStatements = [];
        let targetData = null;
        let targetStatus = null;

        if (beforeObj && typeof beforeObj === 'object' && 'data' in beforeObj && 'status' in beforeObj) {
          targetData = typeof beforeObj.data === 'string' ? beforeObj.data : JSON.stringify(beforeObj.data);
          targetStatus = beforeObj.status;
        } else if (beforeObj && typeof beforeObj === 'object' && 'data' in beforeObj) {
          targetData = typeof beforeObj.data === 'string' ? beforeObj.data : JSON.stringify(beforeObj.data);
          if ('status' in beforeObj) targetStatus = beforeObj.status;
        } else {
          targetData = JSON.stringify(beforeObj);
        }

        if (targetStatus && targetData) {
          contentUndoStatements.push(env.LEGACY_DB.prepare(`
            UPDATE content_item
            SET data = ?, status = ?, updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `).bind(targetData, targetStatus, 'staff_' + actor, original.entity_id));
        } else if (targetData) {
          contentUndoStatements.push(env.LEGACY_DB.prepare(`
            UPDATE content_item
            SET data = ?, updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `).bind(targetData, 'staff_' + actor, original.entity_id));
        } else if (targetStatus) {
          contentUndoStatements.push(env.LEGACY_DB.prepare(`
            UPDATE content_item
            SET status = ?, updated_by = ?, updated_at = datetime('now')
            WHERE id = ?
          `).bind(targetStatus, 'staff_' + actor, original.entity_id));
        }
      } else {
        return json({ ok: false, error: `entity ${original.entity} does not support undo` }, 409);
      }

      // Write undo audit row referencing original audit ID
      const undoMeta = {
        original_audit_id: original.id,
        undone_audit_id: original.id,
        audit_id: original.id,
        original_action: original.action,
        entity: original.entity,
        entity_id: original.entity_id
      };

      const undoAudit = env.LEGACY_DB.prepare(`
        INSERT INTO audit_log (actor, action, entity, entity_id, before_json, after_json)
        VALUES (?, 'undo', ?, ?, ?, ?)
      `).bind(
        actor,
        original.entity,
        original.entity_id,
        original.after_json,
        JSON.stringify(undoMeta)
      );

      if (contentUndoStatements) {
        // Content restoration and its original-reference audit must commit together.
        await env.LEGACY_DB.batch([...contentUndoStatements, undoAudit]);
        try {
          _resetContentCache();
        } catch {}
      } else {
        await undoAudit.run();
      }

      return json({ ok: true, undone_audit_id: original.id });
    }

    // 6. POST /api/staff/event (create)
    if (pathSegments.length === 3 && pathSegments[2] === 'event') {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }
      const actor = getActor(request, env);
      const result = await eventsDomain.apply(env.LEGACY_DB, { operation: 'create', payload: body }, actor);
      if (!result.ok) {
        return json({ ok: false, error: result.error }, result.status || 400);
      }
      return json({ ok: true, event: result.event }, 201);
    }

    // 7. POST /api/staff/event/:id/publish
    if (pathSegments.length === 5 && pathSegments[2] === 'event' && ['publish', 'unpublish'].includes(pathSegments[4])) {
      const eventId = pathSegments[3];
      const body = await request.json().catch(() => ({}));
      const actor = getActor(request, env);
      const result = await eventsDomain.apply(env.LEGACY_DB, { id: eventId, operation: pathSegments[4], payload: body }, actor);
      if (!result.ok) {
        return json({ ok: false, error: result.error }, result.status || 400);
      }
      return json({ ok: true, event: result.event });
    }

    // 8. POST /api/staff/event/:id/archive
    if (pathSegments.length === 5 && pathSegments[2] === 'event' && pathSegments[4] === 'archive') {
      const eventId = pathSegments[3];
      const body = await request.json().catch(() => ({}));
      const actor = getActor(request, env);
      const result = await eventsDomain.apply(env.LEGACY_DB, { id: eventId, operation: 'archive', payload: body }, actor);
      if (!result.ok) {
        return json({
          ok: false,
          error: result.error,
          ...(result.registration_count != null ? { registration_count: result.registration_count } : {})
        }, result.status || 400);
      }
      return json({ ok: true, event: result.event });
    }

    return json({ ok: false, error: 'invalid route parameters' }, 400);
  } catch (e) {
    return internalError('/api/staff POST', e);
  }
}

export async function onRequestPatch({ request, env }) {
  try {
    const url = new URL(request.url);
    const pathSegments = url.pathname.split('/').filter(Boolean);

    // PATCH /api/staff/caregiver/:id
    if (pathSegments.length === 4 && pathSegments[2] === 'caregiver') {
      const caregiverId = pathSegments[3];
      if (!caregiverId) {
        return json({ ok: false, error: 'missing caregiver id' }, 400);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }

      const actor = getActor(request, env);
      // Only this authenticated Staff Console route may set the People search Caregiver? marker.
      const result = await caregiversDomain.apply(env.LEGACY_DB, { id: caregiverId, operation: 'update', payload: body, staffConsole: true }, actor);
      if (!result.ok) {
        return json({ ok: false, error: result.error }, result.status);
      }

      return json({
        ok: true,
        profile: result.profile
      });
    }

    // PATCH /api/staff/event/:id
    if (pathSegments.length === 4 && pathSegments[2] === 'event') {
      const eventId = pathSegments[3];
      if (!eventId) {
        return json({ ok: false, error: 'missing event id' }, 400);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }

      const actor = getActor(request, env);
      const result = await eventsDomain.apply(env.LEGACY_DB, { id: eventId, operation: 'update', payload: body }, actor);
      if (!result.ok) {
        return json({ ok: false, error: result.error }, result.status || 400);
      }

      return json({
        ok: true,
        event: result.event
      });
    }

    // PATCH /api/staff/team -- an admin changes one staff record. The email travels in the body,
    // not the URL, so it stays out of access logs.
    if (pathSegments.length === 3 && pathSegments[2] === 'team') {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid JSON body' }, 400);
      }
      if (!body || typeof body.email !== 'string' || !body.email.trim()) {
        return json({ ok: false, error: 'email is required' }, 400);
      }
      const { email, ...changes } = body;
      const result = await updateStaffMember(env.LEGACY_DB, getActor(request, env), email, changes);
      if (!result.ok) return json({ ok: false, error: result.error }, result.status);
      return json({ ok: true, member: result.member });
    }

    return json({ ok: false, error: 'invalid route parameters' }, 400);
  } catch (e) {
    return internalError('/api/staff PATCH', e);
  }
}

