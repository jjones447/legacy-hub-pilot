// Entry 894 (legacy-caregiver-hub#54): footer social row + share bar.
// Reads the committed, generated HTML (verify-templates keeps it in sync with build.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(ROOT, name), 'utf8');
const pages = readdirSync(ROOT).filter((name) => name.endsWith('.html'));
const EXCLUDED = ['portal.html', 'profile.html', 'staff.html', 'unsubscribe.html', 'coming-soon.html'];

function footerConnect(html) {
  const start = html.indexOf('<div class="footer-connect">');
  if (start === -1) return null;
  return html.slice(start, html.indexOf('<div class="footer-bottom">', start));
}

test('social.json holds only the five known networks and they are empty until confirmed', () => {
  const { profiles } = JSON.parse(read('content/social.json'));
  assert.deepEqual(Object.keys(profiles).sort(), ['facebook', 'instagram', 'linkedin', 'x', 'youtube']);
  for (const [name, url] of Object.entries(profiles)) assert.equal(url, '', `${name} must stay empty until confirmed`);
});

test('no page renders a profile row while every profile URL is empty', () => {
  for (const page of pages) assert.ok(!read(page).includes('footer-social'), page);
});

test('excluded signed-in and placeholder pages render neither the row nor the share bar', () => {
  for (const page of EXCLUDED) assert.equal(footerConnect(read(page)), null, page);
});

test('each public footer shares its own canonical URL, fully encoded, through plain links only', () => {
  let checked = 0;
  for (const page of pages) {
    const html = read(page);
    const block = footerConnect(html);
    if (!html.includes('<footer') || EXCLUDED.includes(page)) continue;
    assert.ok(block, `${page} is missing the share bar`);
    const canonical = html.match(/<meta property="og:url" content="([^"]+)">/)?.[1];
    assert.ok(canonical?.startsWith('https://caregiversanctuary.org/'), page);
    const encoded = encodeURIComponent(canonical);
    const hrefs = [...block.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, [
      `https://www.facebook.com/sharer/sharer.php?u=${encoded}`,
      `https://www.linkedin.com/sharing/share-offsite/?url=${encoded}`,
      `https://twitter.com/intent/tweet?url=${encoded}`,
      `mailto:?subject=Legacy%20Home%20%26%20Respite%20Care%20Foundation&amp;body=${encoded}`,
    ], page);
    assert.ok(!/<script|<iframe|<img/i.test(block), `${page}: share bar must not load third-party content`);
    for (const tag of block.match(/<a [^>]*target="_blank"[^>]*>/g) ?? []) {
      assert.match(tag, /rel="noopener noreferrer"/, page);
    }
    for (const tag of block.match(/<a [^>]*>/g) ?? []) assert.match(tag, /aria-label="[^"]+"/, page);
    checked += 1;
  }
  assert.ok(checked >= 20, `expected the public pages to carry the share bar, saw ${checked}`);
});
