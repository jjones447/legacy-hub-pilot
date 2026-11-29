import { asksForEvents, citations, navigationSources, publicSources, readBoundedJson, retrieve, upcomingEvents } from '../_lib/site-helper-knowledge.mjs';
import { rateConfigured, reserveGuideRequest } from '../_lib/site-helper-rate.mjs';

const enabled = env => env.PUBLIC_ASSISTANT_ENABLED === '1' && rateConfigured(env);
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export function onRequestGet({ env }) {
  return json({ enabled: enabled(env) });
}

export async function onRequestPost({ env, request }) {
  if (!enabled(env)) return json({ ok: false, error: 'Helpful Guide is unavailable.' }, 404);
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    return json({ ok: false, error: 'Same-site requests are required.' }, 403);
  }
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return json({ ok: false, error: 'Send a JSON question.' }, 415);
  }
  const { status, body } = await readBoundedJson(request, 2048);
  if (status !== 200) return json({ ok: false, error: 'Invalid or oversized question.' }, status);
  if (!body || Object.keys(body).length !== 1 || typeof body.question !== 'string'
      || !body.question.trim() || body.question.length > 350) {
    return json({ ok: false, error: 'Please enter a question of 1–350 characters.' }, 400);
  }
  const reserved = await reserveGuideRequest(env, request);
  if (reserved !== 200) {
    return json({ ok: false, error: reserved === 429 ? 'The guide has reached a usage limit. Please try again later.'
      : 'Helpful Guide is temporarily unavailable.' }, reserved);
  }
  const question = body.question.trim();
  if (asksForEvents(question)) {
    const reply = await upcomingEvents(env.LEGACY_DB);
    return json({ ok: true, reply: reply ?? 'See Events for the current schedule.',
      sources: [{ title: 'Events', url: '/events.html' }] });
  }
  const matches = retrieve(question, publicSources, 2);
  return json({
    ok: true,
    reply: matches.length ? matches.map(row => row.text).join('\n\n')
      : 'I couldn’t find an answer in the published guide. Try the links below or contact the Legacy team.',
    sources: matches.length ? citations(matches) : navigationSources,
  });
}
