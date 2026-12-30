// Customer-Test page integration. Synthetic sessions, in-memory SQLite, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {bindCommunityWallPage} from '../community-wall-ui.mjs';
import {onRequestGet, onRequestPost} from '../functions/api/portal/[[path]].js';
import {fixture, origin, mod, post} from './helpers/community-wall-fixture.mjs';
import {selectSiteFiles} from '../scripts/build-site.mjs';

const {JSDOM} = createRequire(import.meta.url)('jsdom');
const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const app = read('app.js');
function page(t, staff = false, host = origin) {
  const file = staff ? 'staff.html' : 'portal.html';
  const dom = new JSDOM(read(file), {url:host+'/'+file, runScripts:'outside-only', pretendToBeVisual:true});
  const win = dom.window;
  const section = win.document.getElementById(staff ? 'staffCommunityWall' : 'portalCommunityWall');
  assert.ok(section.hidden);
  t.after(() => win.close());
  return {win, section};
}
function auth(f, session, logout = false) {
  const path = logout ? '/api/portal/logout' : '/api/portal/me';
  return (logout ? onRequestPost : onRequestGet)({env:f.env, request:new Request(origin+path,
    {method:logout ? 'POST' : 'GET', headers:session.headers})});
}
async function until(check) {
  const end = Date.now()+2000;
  while (!check()) {
    assert.ok(Date.now()<end, 'page did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('asset allowlist and versioned references include the Wall only on portal and Staff', () => {
  const files = selectSiteFiles(new URL('../', import.meta.url).pathname);
  assert.ok(files.includes('community-wall-ui.mjs'));
  const stamp = createHash('sha256').update(read('community-wall-ui.mjs')).digest('hex').slice(0,12);
  const pages = files.filter(file => file.endsWith('.html') && read(file).includes('community-wall-ui.mjs'));
  assert.deepEqual(pages,['portal.html','staff.html']);
  for (const file of pages) assert.ok(read(file).includes('src="community-wall-ui.mjs?v='+stamp+'"'));
});

test('portal session opens the Wall and sign-out clears it before revocation returns', async t => {
  const f = fixture(t), session = await f.session();
  const {win, section} = page(t);
  const calls = [];
  let finish;
  win.fetch = (path, options) => {
    calls.push(path);
    if (path === '/api/portal/me') return auth(f, session);
    if (path === '/api/portal/logout') return new Promise(resolve => {finish=()=>resolve(auth(f, session, true));});
    return session.fetch(path, options);
  };
  // Run the page's actual session, invalidation and sign-out functions.
  // Avoid unrelated dashboard rendering, navigation and email paths.
  const slice = (a,b) => app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
  Object.assign(win,{takePortalHandoff(){}, renderPortalData(){}, loadWellness(){},
    loadPortalSupport(){}, scrollTo(){}, continueMembershipHandoff(){}});
  win.eval(slice('function checkPortalSession()', 'function continueMembershipHandoff(')
    + slice('function portalLogout()', 'function renderPortalData(')
    + slice('var portalSupportMountedViews =','function resetPortalSessionState()'));
  const stop = bindCommunityWallPage(win);
  assert.deepEqual(calls,[]);
  win.checkPortalSession();
  await until(() => !section.hidden);
  assert.deepEqual(calls, ['/api/portal/me','/api/portal/community-wall']);
  section.querySelector('textarea').value='Fictional unsent text';
  const pending = win.portalLogout();
  assert.equal(section.hidden,true);
  assert.equal(section.querySelector('textarea'), null);
  finish();
  await pending;
  assert.equal(win.document.getElementById('dashView').style.display, 'none');
  assert.equal((await session.call()).status,403);
  stop();
});

test('no display after cookie switch between dashboard and Wall, or a late read after logout', async t => {
  const f = fixture(t), a = await f.session('cg_a'), b = await f.session('cg_b');
  const {win,section} = page(t);
  const me = await (await auth(f,a)).json();
  assert.match(me.wall_session,/^[0-9a-f]{64}$/);
  win.portalFunctionalOwner = me.profile.id;
  win.fetch = b.fetch;
  const stop = bindCommunityWallPage(win);
  await win.portalWallRefresh(me.wall_session);
  assert.equal(section.hidden,true);
  let finish;
  win.fetch = (...args) => new Promise(resolve=>{finish=()=>resolve(a.fetch(...args));});
  const pending = win.portalWallRefresh(me.wall_session);
  win.portalWallInvalidate();
  finish();
  await pending;
  assert.equal(section.hidden,true);
  assert.equal(section.textContent,'');
  stop();
});

test('Staff display requires a current grant and clears on revocation or page hide', async t => {
  const f = fixture(t), moderator = await f.session(mod,{staff:true});
  const a = await f.login('cg_a'), b = await f.login('cg_b');
  const {id} = await a(post());
  await b({action:'report', id, reason:'privacy'});
  const {win, section} = page(t,true);
  win.fetch = moderator.fetch;
  const stop = bindCommunityWallPage(win);
  await until(() => !section.hidden);
  assert.match(section.textContent,/Fictional message/);
  assert.equal(section.querySelector('textarea'),null);
  f.raw.exec('UPDATE community_wall_moderator SET enabled=0');
  win.dispatchEvent(new win.Event('focus'));
  assert.equal(section.hidden,true);
  await until(() => !section.textContent);
  win.dispatchEvent(new win.Event('pagehide'));
  assert.equal(section.hidden,true);
  stop();
});

test('other sites and a disabled feature do not start a member request', async t => {
  const f = fixture(t), session = await f.session();
  f.env.PORTAL_COMMUNITY_WALL_ENABLED='0';
  const me = await (await auth(f,session)).json();
  assert.ok(me.ok && !me.wall_session);
  for (const host of [origin,'https://example.invalid']) {
    const {win,section} = page(t,false,host);
    win.portalFunctionalOwner = 'cg_a';
    let reads = 0;
    win.fetch=async()=>{reads++; throw Error('unexpected request');};
    const stop = bindCommunityWallPage(win);
    await win.portalWallRefresh?.(me.wall_session);
    assert.equal(reads,0);
    assert.equal(section.hidden,true);
    stop?.();
  }
});

test('switching sessions on focus clears the draft and history return rechecks only the same owner', async t => {
  const f=fixture(t), a=await f.session('cg_a'), b=await f.session('cg_b');
  const {win,section}=page(t);
  const me=await (await auth(f,a)).json();
  win.portalFunctionalOwner=me.profile.id;
  let current=a;
  const paths=[];
  win.fetch=(path,options)=>{
    paths.push(path);
    return path==='/api/portal/me' ? auth(f,current) : current.fetch(path,options);
  };
  const stop=bindCommunityWallPage(win);
  await win.portalWallRefresh(me.wall_session);
  section.querySelector('textarea').value='Unsent practice text';
  win.dispatchEvent(new win.Event('focus'));
  assert.equal(section.hidden,true);
  await until(()=>!section.hidden);
  assert.equal(section.querySelector('textarea').value,'Unsent practice text');
  current=b;
  win.dispatchEvent(new win.Event('focus'));
  await until(()=>section.hidden && !section.querySelector('textarea'));
  const back=()=>{
    win.dispatchEvent(new win.PageTransitionEvent('pagehide',{persisted:true}));
    win.dispatchEvent(new win.PageTransitionEvent('pageshow',{persisted:true}));
  };
  paths.length=0;
  back();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(section.hidden,true);
  assert.deepEqual(paths,['/api/portal/me']);
  current=a;
  back();
  await until(()=>!section.hidden);
  assert.equal(section.querySelector('textarea').value,'');
  assert.deepEqual(paths,['/api/portal/me','/api/portal/me','/api/portal/community-wall']);
  stop();
});

for (const [reason, transition] of [
  ['changed cookie', 'focus'],
  ['revoked membership', 'focus'],
  ['revoked moderator', 'focus'],
  ['pending logout', 'focus'],
  ['changed owner', 'visibility'],
  ['changed cookie', 'visibility'],
  ['same session', 'visibility']
]) test('first Wall read after ' + transition + ' with ' + reason, async t => {
  const f = fixture(t);
  const staff = reason === 'revoked moderator';
  const author = await f.login('cg_a');
  const {id} = await author(post());
  if (staff) {
    const reporter = await f.login('cg_b');
    await reporter({action:'report',id,reason:'privacy'});
  }
  const {win,section} = page(t, staff);
  let session = staff ? await f.session(mod,{staff:true}) : await f.session('cg_a');
  const me = staff ? null : await (await auth(f,session)).json();
  if (me) win.portalFunctionalOwner = me.profile.id;

  // Hold a completed response, not just the request. It contains an article
  // that would no longer be authorized if the session changes before paint.
  let release, revalidated;
  const methods = [];
  win.fetch = async (path, options) => {
    methods.push(options.method);
    const response = await session.fetch(path,options);
    if (methods.length === 1) return new Promise(resolve => { release=()=>resolve(response); });
    return new Promise(resolve => { revalidated=()=>resolve(response); });
  };
  let exposed = false;
  const observer = new win.MutationObserver(records => {
    if (records.some(r => r.oldValue === null)) exposed = true;
  });
  observer.observe(section,{attributes:true,attributeOldValue:true,attributeFilter:['hidden']});
  const stop = bindCommunityWallPage(win);
  const pending = staff ? null : win.portalWallRefresh(me.wall_session);
  await until(()=>release);
  const visibility = state => {
    Object.defineProperty(win.document,'visibilityState',{configurable:true,value:state});
    win.document.dispatchEvent(new win.Event('visibilitychange'));
  };
  if (transition === 'visibility') visibility('hidden');
  if (reason === 'changed cookie') session = await f.session('cg_a');
  if (reason === 'changed owner') win.portalFunctionalOwner = 'cg_b';
  if (reason === 'pending logout') win.document.getElementById('portalLogoutBtn').disabled=true;
  if (reason === 'revoked membership') f.raw.exec("UPDATE caregiver SET sanctuary_member=0 WHERE id='cg_a'");
  if (staff) f.raw.exec('UPDATE community_wall_moderator SET enabled=0');
  if (transition === 'visibility') visibility('visible');
  else win.dispatchEvent(new win.Event('focus'));
  assert.equal(section.hidden,true);
  release();
  const localStop = reason === 'pending logout' || reason === 'changed owner';
  if (!localStop) {
    await until(()=>revalidated || !section.hidden);
    assert.equal(section.hidden,true,'do not reveal the first result while checking access again');
    assert.equal(typeof revalidated,'function');
    revalidated();
  }
  if (pending) await pending;
  else await until(()=>!section.textContent || !section.hidden);
  assert.deepEqual(methods,localStop ? ['GET'] : ['GET','GET']);
  assert.equal(exposed,false,'no transient reveal');
  if (reason === 'same session') {
    assert.equal(section.hidden,false);
    assert.match(section.textContent,/Fictional message/);
  } else {
    assert.equal(section.hidden,true);
    assert.equal(section.textContent,'');
  }
  observer.disconnect();
  stop();
});
