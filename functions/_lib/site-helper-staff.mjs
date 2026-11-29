import staffPack from './site-helper-staff-pack.mjs';
import { asksForEvents, publicSources, retrieve, upcomingEvents } from './site-helper-knowledge.mjs';

const staffSources = staffPack.map(record => ({
  ...record, url: `/api/agent/chat/source?id=${record.id}`,
}));

export function staffGuide(id) {
  return staffSources.find(record => record.id === id) || null;
}

export async function staffContext(message, getDb) {
  const sources = retrieve(message, [...staffSources, ...publicSources]);
  if (asksForEvents(message)) {
    const text = await upcomingEvents(getDb());
    sources.unshift({
      title: 'Events', url: '/events.html',
      text: text ?? 'Current event listings could not be read. Refer the reader to the Events page.',
    });
  }
  return sources.slice(0, 4);
}
