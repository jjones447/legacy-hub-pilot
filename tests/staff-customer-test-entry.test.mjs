import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const origin = 'https://customer-test.legacy-hub-5qo.pages.dev';
const source = readFileSync(new URL('../staff.js', import.meta.url), 'utf8');
const page = readFileSync(new URL('../staff.html', import.meta.url), 'utf8');

function fixture({ rehearsal = false, host = origin, role = 'admin', status = 'active', link = origin + '/api/portal/verify?token=fictional' } = {}) {
  const panel = { hidden: true };
  const button = { disabled: false };
  const secondPanel = { hidden: true };
  const secondButton = { id:'openWallRehearsal', disabled:false };
  const message = { textContent: '' };
  const requests = [];
  const navigations = [];
  const elements = new Map([
    ['testCaregiverPortal', panel],
    ['wallRehearsalEntry', secondPanel],
    ['testCaregiverPortalStatus', message],
  ]);
  const context = vm.createContext({
    URL, console,
    document: {
      addEventListener() {},
      getElementById(id) { return elements.get(id) ?? null; },
    },
    location: { origin: host, assign(url) { navigations.push(url); } },
    async fetch(path, options) {
      requests.push({ path, options });
      return { ok: true, async json() { return { ok: true, delivery: 'controlled_test_capture', link }; } };
    },
    testIdentity: { role, status }, rehearsal,
  });
  context.window = context;
  vm.runInContext(source + '\nstaffMe = testIdentity; wallRehearsal = rehearsal; updatePeopleAddActions();', context);
  return { panel, button, message, requests, navigations, secondPanel,
    clickSecond: () => context.openTestCaregiverPortal({ currentTarget: secondButton }),
    click: () => context.openTestCaregiverPortal({ currentTarget: button }) };
}

test('only active admins on the exact Customer-Test origin can request an entry link', async () => {
  assert.match(page, /id="testCaregiverPortal" hidden/);
  for (const options of [{ role: 'staff' }, { status: 'deactivated' }, { host: 'https://caregiversanctuary.org' },
    { host: 'https://9b3d5974.legacy-hub-5qo.pages.dev' }]) {
    const view = fixture(options);
    assert.equal(view.panel.hidden, true);
    await view.click();
    assert.equal(view.requests.length, 0);
  }
  const view = fixture();
  assert.equal(view.panel.hidden, false);
  await Promise.all([view.click(), view.click()]);
  assert.equal(view.requests.length, 1);
  assert.equal(view.requests[0].path, '/api/staff/test-inbox');
  assert.equal(view.requests[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(view.requests[0].options.body), { action: 'request' });
  assert.deepEqual(view.navigations, [origin + '/api/portal/verify?token=fictional']);
});

test('an unexpected link is never opened or included in the error message', async () => {
  const view = fixture({ link: 'https://example.invalid/api/portal/verify?token=fictional' });
  await view.click();
  assert.equal(view.navigations.length, 0);
  assert.equal(view.button.disabled, false);
  assert.match(view.message.textContent, /Could not open/);
  assert.doesNotMatch(view.message.textContent, /fictional|example\.invalid/);
});

test('the second entry requires server availability and cannot select a caregiver', async () => {
  assert.match(page, /id="wallRehearsalEntry" hidden/);
  assert.match(page, /id="openWallRehearsal"[^>]*>Open second test caregiver/);
  for (const options of [{}, {rehearsal:true, role:'staff'}, {rehearsal:true, status:'inactive'},
    {rehearsal:true, host:'https://staging.legacy-hub-5qo.pages.dev'}]) {
    const view = fixture(options);
    assert.equal(view.secondPanel.hidden, true);
    await view.clickSecond();
    assert.equal(view.requests.length, 0);
  }
  const view = fixture({rehearsal:true});
  assert.equal(view.secondPanel.hidden, false);
  await Promise.all([view.clickSecond(), view.click(), view.clickSecond()]);
  assert.equal(view.requests.length, 1);
  assert.equal(view.requests[0].path, '/api/staff/test-inbox');
  assert.deepEqual(JSON.parse(view.requests[0].options.body), {action:'request_rehearsal'});
  assert.deepEqual(view.navigations, [origin + '/api/portal/verify?token=fictional']);
  const bad = fixture({rehearsal:true, link:origin + '/api/portal/verify?token=fictional&extra=1'});
  await bad.clickSecond();
  assert.equal(bad.navigations.length, 0);
  assert.doesNotMatch(bad.message.textContent, /fictional/);
});
