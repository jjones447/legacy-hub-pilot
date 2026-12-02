import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BroadcastChannel } from 'node:worker_threads';
import { JSDOM } from 'jsdom';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const site = 'https://customer-test.legacy-hub-5qo.pages.dev';
const saved = read('resource-save.js');
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.ok(check(), 'expected window state did not arrive');
}

async function openWindow(t, page, fetch) {
  const dom = new JSDOM(read(page + '.html'), {
    url: site + '/' + page, runScripts: 'outside-only', pretendToBeVisual: true
  });
  const w = dom.window;
  t.after(() => w.close());
  await new Promise(resolve => w.addEventListener('load', resolve, { once: true }));
  w.BroadcastChannel = class extends BroadcastChannel {
    constructor(name) {
      super(name);
      t.after(() => this.close());
    }
  };
  w.fetch = fetch;
  w.scrollTo = () => {};
  assert.ok(w.document.querySelector('script[src^="resource-save.js"]'));
  w.eval(saved);
  return w;
}

for (const sender of ['portal', 'profile']) {
  test(sender + ' logout clears Saved Resources in other visible windows', async t => {
    let signedIn = true;
    let finishLogout;
    let lateRead;
    let lateSignal;
    const api = (url, options = {}) => {
      if (url === '/api/portal/logout') {
        assert.equal(options.method, 'POST');
        return new Promise(resolve => { finishLogout = resolve; });
      }
      if (url !== '/api/portal/saved-resources' || !signedIn) return response({}, 401);
      return response({
        ok: true, caregiverId: 'fixture-owner', csrfToken: 'fixture', nextCursor: null,
        items: [{ resourceId: cardId, available: true, title: 'Fixture guide', href: '/caregiver-tools' }]
      });
    };

    const catalog = await openWindow(t, 'caregiver-tools', api);
    const card = catalog.document.querySelector('[data-resource-id]');
    const cardId = card.dataset.resourceId;
    catalog.dispatchEvent(new catalog.Event('pageshow'));

    const portal = await openWindow(t, 'portal', api);
    portal.portalActiveCaregiverKey = 'fixture-owner|';
    portal.document.getElementById('dashView').style.display = 'block';
    const list = portal.document.getElementById('portalSavedResources');
    await waitFor(() => list.textContent.includes('Fixture guide') && card.querySelector('button')?.textContent === 'Saved');

    // A read that started in another window must not bring private controls back after logout.
    const pending = await openWindow(t, 'caregiver-tools', (_url, { signal }) => {
      lateSignal = signal;
      return new Promise(resolve => { lateRead = resolve; });
    });
    pending.dispatchEvent(new pending.Event('pageshow'));
    const oldResult = api('/api/portal/saved-resources');
    const source = await openWindow(t, sender, api);
    if (sender === 'portal') {
      source.eval(read('app.js'));
      source.document.getElementById('portalLogoutBtn').click();
    } else {
      source.eval(read('caregiver-profile.js'));
      source.eval(read('profile-page.js'));
      source.document.getElementById('profilePageLogout').click();
    }

    await waitFor(() => finishLogout && lateSignal.aborted && list.hidden && !card.querySelector('[data-save-controls]'));
    assert.equal(list.textContent, '');
    lateRead(oldResult);
    catalog.document.dispatchEvent(new catalog.Event('visibilitychange'));
    await delay(0);
    assert.equal(card.querySelector('[data-save-controls]'), null);
    assert.equal(pending.document.querySelector('[data-save-controls]'), null);

    signedIn = false;
    finishLogout(response({ ok: true }));
    await waitFor(() => card.querySelector('[data-save-controls] a')?.textContent === 'Sign in to save');
    assert.equal(list.hidden, true);
    assert.equal(list.textContent, '');
  });
}
