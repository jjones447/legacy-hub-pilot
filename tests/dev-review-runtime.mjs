// Private build smoke against the packaged module and assets. All bindings are local fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';
import { publicDatabase, rendererQuery } from '../release/dev-review-data.mjs';

const assets = process.argv[2];
const spec = JSON.parse(await readFile(new URL('../release/dev-course.json', import.meta.url)));
const page = await readFile(join(assets, spec.page), 'utf8');
assert.match(page, /class="dev-review-banner">Development preview</);
const pdf = '/' + spec.course.asset_path;
async function staticAsset(request) {
  const path = new URL(request.url).pathname;
  const files = { '/': 'index.html', '/caregiver-tools': spec.page, [pdf]: spec.course.asset_path };
  if (!Object.hasOwn(files, path)) return new Response(null, { status: 404 });
  const bytes = await readFile(join(assets, files[path]));
  return new Response(bytes, { headers: { 'Content-Type': path === pdf ? 'application/pdf' : 'text/html' } });
}

const fixture = new Miniflare({
  cf: false,
  workers: [{ config: {
    name: 'review', compatibilityDate: '2026-07-01',
    manifest: { mainModule: 'worker.mjs', modules: {
      'worker.mjs': { type: 'esm', contents: await readFile(join(assets, '_worker.js'), 'utf8') },
    } },
    env: {
      LEGACY_DB: { type: 'd1', id: 'review-db' }, MEDIA: { type: 'r2', name: 'review-media' },
      ASSETS: { type: 'fetcher', handler: staticAsset },
    },
  } }],
});
try {
  const worker = await fixture.getWorker('review');
  const db = await fixture.getD1Database('LEGACY_DB', 'review');
  await db.prepare('CREATE TABLE content_item (id TEXT, data TEXT, status TEXT, type_id TEXT)').run();
  const rows = [
    ['ps_home.journey', '{"paragraph":"Synthetic published journey"}', 'published', 'page_section'],
    ['psXfixture', '{}', 'published', 'page_section'],
    ['ps_other_type', '{}', 'published', 'event'],
    ['ps_draft', '{}', 'draft', 'page_section'],
  ];
  for (const row of rows) await db.prepare('INSERT INTO content_item VALUES (?, ?, ?, ?)').bind(...row).run();
  const visible = await publicDatabase(db).prepare(rendererQuery).all();
  assert.deepEqual(visible.results, [{ id: rows[0][0], data: rows[0][1] }]);
  for (const host of ['dev.caregiversanctuary.org', 'dev.legacy-hub-5qo.pages.dev', 'a1b2c3d4.legacy-hub-5qo.pages.dev']) {
    const url = 'https://' + host;
    const coursePage = await worker.fetch(url + '/caregiver-tools');
    assert.equal(coursePage.status, 200);
    assert.equal(coursePage.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(await coursePage.text(), page);
    const health = await worker.fetch(url + '/api/health');
    assert.equal((await health.json()).d1, true);
    for (const path of ['/staff', '/api/staff/followups', '/api/portal/verify']) {
      assert.equal((await worker.fetch(url + path)).status, 403);
    }
    assert.equal((await worker.fetch(url + '/api/intake', { method: 'POST' })).status, 403);
  }
  const home = await worker.fetch('https://dev.caregiversanctuary.org/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Synthetic published journey/);
  const original = await worker.fetch('https://dev.caregiversanctuary.org' + pdf);
  assert.equal(original.status, 200);
  assert.equal(original.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  const bytes = Buffer.from(await original.arrayBuffer());
  assert.equal(bytes.length, spec.course.size);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), spec.course.sha256);
  const remaining = await db.prepare('SELECT id, data, status, type_id FROM content_item ORDER BY rowid').all();
  assert.deepEqual(remaining.results.map(row => [row.id, row.data, row.status, row.type_id]), rows);
  console.log('Dev review Worker, original media and read-only fixture checks passed.');
} finally {
  await fixture.dispose();
}
