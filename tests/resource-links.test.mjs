import { findResourceCard } from '../functions/_lib/resource-cards.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = resolve(__dirname, '..');

function loadHtml(relPath) {
  return readFileSync(resolve(rootDir, relPath), 'utf-8');
}

function renderPartial(collection) {
  const script = `
import json, sys
from pathlib import Path
from jinja2 import Environment, FileSystemLoader, StrictUndefined

root = Path(sys.argv[1])
env = Environment(loader=FileSystemLoader(root / 'templates'), undefined=StrictUndefined, keep_trailing_newline=True)
coll = json.loads(sys.argv[2])
tmpl = env.get_template('_resource-links.html.j2')
print(tmpl.render(collection=coll))
`;
  return execFileSync('python', ['-c', script, rootDir, JSON.stringify(collection)], { encoding: 'utf-8' });
}

test('(a) a grouped collection renders its group titles and every item', () => {
  const html = loadHtml('trusted-resources.html');
  const groupTitles = [
    'Dementia & Caregiver Support',
    'Navigating Care & Services',
    'Respite & Financial Support',
    'Legal Support',
  ];
  for (const title of groupTitles) {
    assert.ok(html.includes(`<h3>${title}</h3>`), `Expected group heading <h3>${title}</h3> in trusted-resources.html`);
  }
  const orgNames = [
    "Alzheimer's Association – Wisconsin Chapter",
    "Wisconsin Alzheimer's Institute – Milwaukee",
    "Lorenzo's House",
    "Milwaukee County Aging & Disability Resource Center (ADRC)",
    "CarePatrol of the Milwaukee Area",
    "Oasis Senior Advisors – Milwaukee",
    "Life Navigators",
    "Respite Care Association of Wisconsin (RCAW)",
    "Hilarity for Charity (HFC)",
    "St. Ann Center for Intergenerational Care",
    "SeniorLAW – Legal Action of Wisconsin",
  ];
  for (const name of orgNames) {
    assert.ok(html.includes(name), `Expected ${name} in trusted-resources.html`);
  }

  // Synthetic check
  const synthetic = {
    title: 'Synthetic Grouped',
    groups: [
      {
        title: 'Group One',
        items: [
          { name: 'Item 1A', url: 'https://example.com/1a' },
          { name: 'Item 1B', url: 'https://example.com/1b' }
        ]
      },
      {
        title: 'Group Two',
        blurb: 'Group two description',
        items: [
          { name: 'Item 2A', url: 'https://example.com/2a' }
        ]
      }
    ]
  };
  const rendered = renderPartial(synthetic);
  assert.match(rendered, /<h3>Group One<\/h3>/);
  assert.match(rendered, /<h3>Group Two<\/h3>/);
  assert.match(rendered, /<p class="muted measure-640">Group two description<\/p>/);
  assert.match(rendered, /<h3>Item 1A<\/h3>/);
  assert.match(rendered, /<h3>Item 1B<\/h3>/);
  assert.match(rendered, /<h3>Item 2A<\/h3>/);
});

test('(b) a flat collection still renders unchanged', () => {
  const html = loadHtml('trusted-resources.html');
  assert.match(html, /<h2>Our caregivers' trusted resources<\/h2>/);
  assert.match(html, /We are gathering these now\. If you have one to suggest/);
  assert.match(html, /<span class="badge-phase2">Content coming<\/span>/);

  // Synthetic flat collection with items
  const syntheticFlat = {
    title: 'Flat Collection',
    blurb: 'Flat blurb',
    items: [
      { name: 'Flat Item 1', note: 'Note 1', url: 'https://example.com/1' },
      { name: 'Flat Item 2', note: 'Note 2', url: '' }
    ]
  };
  const rendered = renderPartial(syntheticFlat);
  assert.match(rendered, /<h2>Flat Collection<\/h2>/);
  assert.match(rendered, /<p class="muted measure-640">Flat blurb<\/p>/);
  assert.match(rendered, /<h3>Flat Item 1<\/h3>/);
  assert.match(rendered, /Visit Flat Item 1 &rarr;/);
  assert.match(rendered, /<h3>Flat Item 2<\/h3>/);
  assert.match(rendered, /<span class="badge-phase2">Link coming<\/span>/);
  assert.doesNotMatch(rendered, /<div class="mt-40">/);
});

test('(c) an item with several links renders each one', () => {
  const html = loadHtml('follow-and-learn.html');
  assert.match(html, /<h3>Adria Thompson \| Be Light Care<\/h3>/);
  assert.match(html, /href="https:\/\/www\.instagram\.com\/belightcare\/" target="_blank" rel="noopener">Instagram<\/a>/);
  assert.match(html, /href="https:\/\/www\.belightcare\.com\/" target="_blank" rel="noopener">Website<\/a>/);

  // Synthetic item with 4 links
  const synthetic = {
    title: 'Multi-Link Collection',
    items: [
      {
        name: 'Creator Multi',
        links: [
          { label: 'Instagram', url: 'https://instagram.com/creator' },
          { label: 'Website', url: 'https://creator.com' },
          { label: 'YouTube', url: 'https://youtube.com/creator' },
          { label: 'Substack', url: 'https://creator.substack.com' }
        ]
      }
    ]
  };
  const rendered = renderPartial(synthetic);
  assert.match(rendered, /Instagram<\/a> &middot;/);
  assert.match(rendered, /Website<\/a> &middot;/);
  assert.match(rendered, /YouTube<\/a> &middot;/);
  assert.match(rendered, /Substack<\/a>/);
});

test('(d) an item with an empty url still renders the "link coming" treatment rather than a dead link', () => {
  const synthetic = {
    title: 'Pending Links',
    items: [
      { name: 'Unlinked Org', note: 'Awaiting client link', url: '' }
    ]
  };
  const rendered = renderPartial(synthetic);
  assert.match(rendered, /<h3>Unlinked Org<\/h3>/);
  assert.match(rendered, /<span class="badge-phase2">Link coming<\/span>/);
  assert.doesNotMatch(rendered, /href=""/);
  assert.doesNotMatch(rendered, /href="#"/);
});

test('(e) pending blog stories have noninteractive coming-soon copy, not fake article links', () => {
  for (const path of ['blog.html', 'templates/blog.html.j2']) {
    const html = loadHtml(path);
    assert.equal((html.match(/Story coming soon\./g) || []).length, 3);
    assert.doesNotMatch(html, /<a[^>]+href="#"[^>]*>Read more<\/a>/);
  }
});

test('(f) Programs schedule copy comes from canonical sections without unconfirmed dates or reminder promises', () => {
  // Schedule confirmed by the client (Shanelle, Slack 2026-10-30): weekly, every Wednesday 5-6 PM.
  const sections = JSON.parse(loadHtml('content/page-sections.json')).items;
  const copy = JSON.stringify([sections['programs.membership'], sections['programs.support_group']]);
  assert.doesNotMatch(copy, /reminders.*come to you/i);
  assert.equal(sections['programs.support_group'].rows[0].v, 'Every Wednesday, 5–6 PM');
  assert.equal(sections['programs.support_group'].panel_cta_label, 'View Events');
  const html = loadHtml('programs-events.html');
  assert.match(html, /<span class="k">When<\/span><span class="v">Every Wednesday, 5–6 PM<\/span>/);
  assert.match(html, /Our weekly virtual support group offers a welcoming space to share experiences/);
  assert.match(html, />View upcoming sessions<\/button>/);
  assert.deepEqual(sections['programs.support_group'].sessions.map(s => s.date),
    ['2026-11-04', '2026-11-11', '2026-11-18', '2026-12-02', '2026-12-09', '2026-12-16',
      '2027-01-06', '2027-01-13', '2027-01-20', '2027-01-27', '2027-02-03', '2027-02-10', '2027-02-17', '2027-02-24']);
  assert.deepEqual(
    Array.from(html.matchAll(/data-session="([^"]+)" data-session-date="([^"]+)"/g), ([, label, date]) => ({ date, label })),
    sections['programs.support_group'].sessions,
  );
  assert.doesNotMatch(html, /reminders.*come to you/);
  assert.match(html, /id="supportGroupInterestForm"/);
});

test('(g) Events registration receipt and canonical description do not promise unsent email or reminders', () => {
  const events = JSON.parse(loadHtml('content/events.json')).items;
  const supportGroup = events.find(event => event.id === 'ev_virtual_support_group');
  assert.ok(supportGroup);
  assert.doesNotMatch(supportGroup.description, /link and reminders come to you/);
  for (const path of ['events.html', 'templates/events.html.j2']) {
    const html = loadHtml(path);
    assert.match(html, /Registration received — thank you\./);
    assert.doesNotMatch(html, /A confirmation is on its way|link and reminders come to you/);
    assert.match(html, /id="regForm" data-action="submit-register"/);
  }
});

// Synthetic Jinja renders only: no external destinations are requested.
function collectionFor(items, grouped) {
  return grouped
    ? { title: 'Synthetic Pending', groups: [{ title: 'Synthetic Group', items }] }
    : { title: 'Synthetic Pending', items };
}

test('(h) flat and grouped multi-link cards keep unavailable destinations noninteractive', () => {
  for (const grouped of [false, true]) {
    const rendered = renderPartial(collectionFor([{
      name: 'Synthetic Creator',
      links: [
        { label: 'Known', url: 'https://example.invalid/known' },
        { label: 'Empty', url: '' },
        { label: 'Missing' },
        { label: 'Null', url: null },
        { label: 'Whitespace', url: ' \t ' }
      ]
    }], grouped));
    assert.equal((rendered.match(/<a\b/g) || []).length, 1);
    assert.match(rendered, /href="https:\/\/example\.invalid\/known" target="_blank" rel="noopener">Known<\/a>/);
    for (const label of ['Empty', 'Missing', 'Null', 'Whitespace']) {
      assert.ok(rendered.includes(`<span class="badge-phase2">${label}: Link coming</span>`));
    }
    assert.doesNotMatch(rendered, /href="(?:\s*|None|#)"/);
    assert.equal((rendered.match(/ &middot;/g) || []).length, 4);
  }
});

test('(i) flat and grouped single destinations treat blank, missing and null as pending', () => {
  for (const grouped of [false, true]) {
    const rendered = renderPartial(collectionFor([
      { name: 'Known', url: 'https://example.invalid/known' },
      { name: 'Empty', url: '' },
      { name: 'Missing' },
      { name: 'Null', url: null },
      { name: 'Whitespace', url: ' \t ' }
    ], grouped));
    assert.equal((rendered.match(/<a\b/g) || []).length, 1);
    assert.match(rendered, /href="https:\/\/example\.invalid\/known"/);
    assert.equal((rendered.match(/<span class="badge-phase2">Link coming<\/span>/g) || []).length, 4);
    assert.doesNotMatch(rendered, /href="(?:\s*|None|#)"/);
  }
});

test('link cards and downloadable guides expose unique catalog IDs for available resources', () => {
  const links = JSON.parse(loadHtml('content/resource-links.json'));
  const resources = JSON.parse(loadHtml('content/resources.json'));
  const ids = new Set();

  function linkCards(collection) {
    const items = collection.groups?.flatMap(group => group.items) ?? collection.items;
    return items.filter(item => item.url?.trim() || item.links?.some(link => link.url?.trim()));
  }

  const pages = [
    ['trusted-resources.html', [...linkCards(links.trusted_organizations), ...linkCards(links.caregiver_recommended)]],
    ['follow-and-learn.html', linkCards(links.follow_and_learn)],
    ['caregiver-tools.html', resources.downloads],
  ];
  for (const [page, entries] of pages) {
    const expected = entries.map(entry => entry.resource_id);
    for (const id of expected) {
      assert.match(id, /^[a-z0-9][a-z0-9_-]{0,79}$/);
      assert.ok(!ids.has(id), `Duplicate resource ID on ${page}: ${id}`);
      ids.add(id);
    }
    for (const entry of entries) {
      const id = entry.resource_id;
      assert.deepEqual(findResourceCard(id), { title: entry.title ?? entry.name, href: '/' + page.replace('.html', '') + '#' + id });
      assert.ok(loadHtml(page).includes(' id="' + id + '" data-resource-id="' + id + '"'));
    }
    const rendered = Array.from(loadHtml(page).matchAll(/data-resource-id="([^"]*)"/g), match => match[1]);
    assert.deepEqual(rendered.sort(), expected.sort(), page);
  }
  for (const item of resources.items.filter(item => item.link.startsWith('#'))) {
    assert.equal(item.resource_id, undefined, item.title);
  }
});
