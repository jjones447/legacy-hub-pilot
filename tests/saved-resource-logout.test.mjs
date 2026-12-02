import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BroadcastChannel } from 'node:worker_threads';
import { CookieJar, JSDOM } from 'jsdom';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const site = 'https://customer-test.legacy-hub-5qo.pages.dev';
const saved = read('resource-save.js');
const marker = '__Host-legacy_saved_logout=pending';
const expireMarker = '__Host-legacy_saved_logout=; Secure; SameSite=Strict; Path=/; Max-Age=0';
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });

async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.ok(check(), 'expected window state did not arrive');
}

async function openWindow(t, page, fetch, cookieJar) {
  const dom = new JSDOM(read(page + '.html'), {
    url: site + '/' + page, cookieJar, runScripts: 'outside-only', pretendToBeVisual: true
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
    const jar = new CookieJar();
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

    const catalog = await openWindow(t, 'caregiver-tools', api, jar);
    const card = catalog.document.querySelector('[data-resource-id]');
    const cardId = card.dataset.resourceId;
    catalog.dispatchEvent(new catalog.Event('pageshow'));

    const portal = await openWindow(t, 'portal', api, jar);
    portal.portalActiveCaregiverKey = 'fixture-owner|';
    portal.document.getElementById('dashView').style.display = 'block';
    const list = portal.document.getElementById('portalSavedResources');
    await waitFor(() => list.textContent.includes('Fixture guide') && card.querySelector('button')?.textContent === 'Saved');

    // A read that started in another window must not bring private controls back after logout.
    const pending = await openWindow(t, 'caregiver-tools', (_url, { signal }) => {
      lateSignal = signal;
      return new Promise(resolve => { lateRead = resolve; });
    }, jar);
    pending.dispatchEvent(new pending.Event('pageshow'));
    const oldResult = api('/api/portal/saved-resources');
    const source = await openWindow(t, sender, api, jar);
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

    assert.equal(jar.getCookieStringSync(site), marker);
    signedIn = false;
    jar.setCookieSync(expireMarker, site);
    finishLogout(response({ ok: true }));
    await waitFor(() => card.querySelector('[data-save-controls] a')?.textContent === 'Sign in to save');
    assert.equal(list.hidden, true);
    assert.equal(list.textContent, '');
  });
}

for (const recovery of ['logout', 'fresh sign-in']) {
  test('failed logout suppresses reload and late-open reads until ' + recovery, async t => {
    const jar = new CookieJar();
    let reads = 0;
    let owner = 'previous';
    let confirmLogout = false;
    const api = async url => {
      if (url === '/api/portal/logout') {
        assert.equal(jar.getCookieStringSync(site), marker, 'marker present before POST');
        if (!confirmLogout) return response({}, 503);
        owner = null;
        jar.setCookieSync(expireMarker, site);
        return response({ ok: true });
      }
      if (url !== '/api/portal/saved-resources') return response({}, 404);
      reads++;
      if (!owner) return response({}, 401);
      return response({ ok: true, caregiverId: owner, csrfToken: 'fixture', nextCursor: null,
        items: [{ resourceId: 'example', title: owner + ' guide', available: false }] });
    };
    const portal = async () => {
      const w = await openWindow(t, 'portal', api, jar);
      w.portalActiveCaregiverKey = owner + '|';
      w.document.getElementById('dashView').style.display = 'block';
      w.dispatchEvent(new w.Event('pageshow'));
      return w;
    };
    const old = await portal();
    await waitFor(() => old.document.getElementById('portalSavedResources').textContent.includes('previous guide'));
    old.eval(read('app.js'));
    assert.equal(await old.portalLogout(), false);
    const before = reads;
    old.close();

    // Replace the initiating document, then open a catalog in a new window sharing its cookies.
    const reloaded = await portal();
    const late = await openWindow(t, 'caregiver-tools', api, jar);
    late.dispatchEvent(new late.Event('pageshow'));
    reloaded.document.dispatchEvent(new reloaded.Event('visibilitychange'));
    await delay(0);
    assert.equal(reads, before);
    assert.equal(reloaded.document.getElementById('portalSavedResources').textContent, '');
    assert.equal(late.document.querySelector('[data-save-controls]'), null);
    assert.equal(jar.getCookieStringSync(site), marker);

    if (recovery === 'logout') {
      confirmLogout = true;
      reloaded.eval(read('app.js'));
      assert.equal(await reloaded.portalLogout(), true);
      await waitFor(() => late.document.querySelector('[data-save-controls] a')?.textContent === 'Sign in to save');
    } else {
      // Model the two Set-Cookie headers from successful token redemption, tested at handler level.
      owner = 'new';
      jar.setCookieSync(expireMarker, site);
      const next = await portal();
      await waitFor(() => next.document.getElementById('portalSavedResources').textContent.includes('new guide'));
      assert.ok(!next.document.getElementById('portalSavedResources').textContent.includes('previous guide'));
    }
    assert.ok(reads > before);
    assert.equal(jar.getCookieStringSync(site), '');
  });
}
