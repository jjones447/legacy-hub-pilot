import publicPack from './site-helper-public-pack.mjs';

const COMMON = new Set('a an and are be can could do does for from get how i in is it later me my of on or please says say tell that the their them there this to up us want was we what when where which who will with would you your'.split(' '));
const terms = value => new Set((value.toLowerCase().match(/[a-z0-9]+/g) || [])
  .filter(word => word.length > 1 && !COMMON.has(word))
  .map(word => word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word));
const scores = (query, source) => {
  const text = terms(source.text);
  const labels = terms(source.keywords);
  return [...query].reduce((result, word) =>
    result + (text.has(word) ? 3 : 0) + (labels.has(word) ? 1 : 0), 0);
};

export function retrieve(question, pack, limit = 4) {
  const query = terms(question);
  const ranked = pack.map(source => ({ source, score: scores(query, source) }))
    .filter(row => row.score >= 3).sort((a, b) => b.score - a.score);
  const found = [];
  const counts = new Map();
  for (const { source } of ranked) {
    const count = counts.get(source.url) || 0;
    if (count >= 2) continue;
    counts.set(source.url, count + 1);
    found.push(source);
    if (found.length === limit) break;
  }
  return found;
}

export const publicSources = publicPack;
export const navigationSources = [
  { title: 'Resources', url: '/resources.html' },
  { title: 'Events', url: '/events.html' },
  { title: 'Caregiver Portal', url: '/portal.html' },
  { title: 'Request Support', url: '/request-support.html' },
];

export function citations(records) {
  return [...new Map(records.map(({ title, url }) => [url, { title, url }])).values()];
}

export function asksForEvents(question) {
  return /\b(events?|classes|workshops?|calendar)\b/i.test(question)
    && /\b(upcoming|next|live|scheduled|when|calendar|list)\b/i.test(question)
    && !/\b(publish|unpublish|archive|edit|draft|create)\b/i.test(question);
}

export async function upcomingEvents(db) {
  try {
    const { results } = await db.prepare(`
      SELECT substr(title, 1, 140) AS title, starts_at FROM event
      WHERE publish_state = 'published' AND datetime(starts_at) >= datetime('now')
      ORDER BY datetime(starts_at), id LIMIT 6
    `).all();
    if (!Array.isArray(results)) return null;
    if (!results.length) return 'No upcoming published events are listed right now.';
    const formatter = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Chicago',
    });
    return results.map(({ title, starts_at }) =>
      `${String(title).replace(/[\r\n]/g, ' ')} — ${formatter.format(new Date(starts_at))} Central`).join('\n');
  } catch {
    return null;
  }
}

export async function readBoundedJson(request, limit) {
  const reader = request.body?.getReader();
  const chunks = [];
  let length = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      return { status: 413 };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return { status: 200, body };
  } catch {
    return { status: 400 };
  }
}
