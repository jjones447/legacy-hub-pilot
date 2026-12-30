// Fictional users, real cookie issuance, dashboard, owner dispatcher and SQLite.
// No network calls, persistent keys, hosted sessions or customer data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {fixture, origin} from './helpers/community-wall-fixture.mjs';
import {prepareConfirmation} from './helpers/confirmed-portal.mjs';
import {fixtureKey, reviewVault} from './helpers/private-journal-envelope.mjs';
import {attachJournalAdapter} from '../functions/_lib/journal-portal.mjs';
import {sha256} from '../functions/_lib/portal-session-signing.mjs';
import * as portal from '../functions/api/portal/[[path]].js';
import {bindPrivateJournal} from '../private-journal-ui.mjs';
import {selectSiteFiles} from '../scripts/build-site.mjs';
const {JSDOM}=createRequire(import.meta.url)('jsdom');
const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
const url='/api/portal/journal';
const methods={GET:portal.onRequestGet,POST:portal.onRequestPost,PUT:portal.onRequestPut,DELETE:portal.onRequestDelete};
async function setup(t,enabled=true) {
  const f=fixture(t);
  f.raw.exec(read('schema/candidates/private_journal.sql'));
  f.env.PORTAL_PRIVATE_JOURNAL_ENABLED='1';
  const vault=reviewVault(1,new Map([[1,await fixtureKey()]]));
  const detach=enabled ? attachJournalAdapter(f.env.LEGACY_DB,vault) : null;
  async function login(id='cg_a',previous='') {
    const token=crypto.randomUUID();
    f.raw.prepare("INSERT INTO portal_token(token_hash,caregiver_id,expires_at) VALUES(?,?,datetime('now','+10 minutes'))")
      .run(await sha256(token),id);
    const form=await prepareConfirmation(origin+'/api/portal/verify?token='+token,f.env);
    const r=await portal.onRequestPost({env:f.env,request:form.request({headers:{Cookie:
      previous ? form.cookie+'; '+previous : form.cookie}})});
    assert.equal(r.status,302);
    const cookie=r.headers.get('Set-Cookie').split(';')[0];
    const fetch=(path,options={},host=origin)=>{
      const headers=new Headers(options.headers);
      headers.set('Cookie',cookie);
      headers.set('Origin',origin);
      const method=options.method||'GET';
      return methods[method]({env:f.env,request:new Request(host+path,{method,headers,body:options.body})});
    };
    const me=await (await fetch('/api/portal/me')).json();
    function call(method='GET',suffix='',text,version,proof=me.journal_session) {
      const headers={'X-Journal-Session':proof,'Content-Type':'application/json'};
      if (version) headers['If-Match']='"'+version+'"';
      return fetch(url+suffix,{method,headers,body:JSON.stringify(text)});
    }
    return {cookie,fetch,call,me};
  }
  return {...f,login,detach};
}
async function until(check) {
  const end=Date.now()+3000;
  while (!check()) {
    assert.ok(Date.now()<end,'Journal did not settle');
    await new Promise(resolve=>setImmediate(resolve));
  }
}
function page(t,session) {
  const dom=new JSDOM(read('portal.html'),{url:origin+'/portal.html',runScripts:'outside-only',pretendToBeVisual:true});
  const win=dom.window;
  const el=id=>win.document.getElementById('journal'+id);
  const root=win.document.getElementById('privateJournal');
  const app=read('app.js');
  const slice=(a,b)=>app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
  Object.assign(win,{fetch:session.fetch,takePortalHandoff(){},renderPortalData(){},loadWellness(){},
    loadPortalSupport(){},scrollTo(){},continueMembershipHandoff(){}});
  win.eval(slice('function checkPortalSession()', 'function continueMembershipHandoff(')
    +slice('function portalLogout()', 'function renderPortalData(')
    +slice('var portalSupportMountedViews =','function resetPortalSessionState()'));
  const stop=bindPrivateJournal(win);
  t.after(()=>{stop();win.close();});
  const idle=()=>until(()=>root.getAttribute('aria-busy')==='false');
  const type=text=>{
    el('Text').value=text;
    el('Text').dispatchEvent(new win.Event('input'));
  };
  const click=async name=>{el(name).click();await idle();};
  const open=async ()=>{el('Entries').querySelector('button').click();await idle();};
  const start=async ()=>{win.checkPortalSession();await until(()=>!root.hidden);};
  return {win,root,el,click,type,idle,open,start};
}

test('only the portal includes versioned journal assets, with a closed initial view',()=>{
  const root=new URL('../',import.meta.url).pathname;
  const files=selectSiteFiles(root);
  for (const name of ['private-journal-ui.mjs','private-journal.css']) {
    assert.ok(files.includes(name));
    const version=createHash('sha256').update(read(name)).digest('hex').slice(0,12);
    assert.ok(read('portal.html').includes(name+'?v='+version));
    assert.deepEqual(files.filter(p=>p.endsWith('.html')&&read(p).includes(name)),['portal.html']);
  }
});

test('real dashboard opens, writes, rereads, edits, cancels deletion and deletes',async t=>{
  const f=await setup(t), session=await f.login();
  const {root,el,click,type,start,open}=page(t,session);
  assert.ok(root.hidden);
  await start();
  assert.equal(el('Entries').children.length,0);
  await click('New');
  for(const invalid of ['  ','\u200b','🌼'.repeat(2049)]) {
    type(invalid); assert.ok(el('Save').disabled);
  }
  const text='Fictional <img src=x>\nA quiet minute 🌼';
  type(text);
  await click('Save');
  assert.equal(el('Status').textContent,'Entry saved.');
  assert.equal(el('Entries').children.length,1);
  assert.ok(!root.textContent.includes('Fictional'));
  assert.equal(el('Text').value,'');
  await open();
  assert.equal(el('Text').value,text);
  assert.equal(root.querySelector('img'),null);
  type('Fictional revision');
  await click('Cancel');await click('Keep');
  assert.equal(el('Text').value,'Fictional revision');
  await click('Save');
  await open();
  assert.equal(el('Text').value,'Fictional revision');
  await click('Delete');await click('Keep');
  assert.equal(el('Entries').children.length,1);
  await click('Delete');await click('Yes');
  assert.equal(el('Status').textContent,'Entry deleted.');
  assert.equal(el('Entries').children.length,0);
  assert.equal(f.raw.prepare('SELECT sealed FROM private_journal_entry').get().sealed,null);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_post').get().n,0);
  assert.ok(!JSON.stringify(f.raw.prepare('SELECT * FROM audit_log').all()).includes('Fictional'));
});

test('owner, session and product boundaries hold across all four dispatcher methods',async t=>{
  const f=await setup(t),a=await f.login(),b=await f.login('cg_b');
  const r=await a.call('POST','','Fictional');
  assert.equal(r.status,201);
  const {id}=await r.json();
  assert.equal((await b.call('GET','/'+id)).status,404);
  assert.equal((await b.call('PUT','/'+id,'edit',1)).status,404);
  assert.equal((await b.call('DELETE','/'+id,undefined,1)).status,404);
  assert.deepEqual((await (await b.call()).json()).entries,[]);
  for (const proof of [a.me.wall_session,b.me.journal_session,'']) {
    assert.equal((await a.call('GET','',undefined,null,proof)).status,403);
  }
  assert.equal((await a.call('GET','/staff')).status,404);
  assert.equal((await a.call('GET','?owner=cg_b')).status,400);
  assert.equal((await a.call('GET','/logout')).status,404);
  const response=await a.call('GET','/'+id);
  assert.equal((await response.json()).text,'Fictional');
  assert.match(response.headers.get('Cache-Control'),/no-store/);
});

test('portal signs out before a delayed read can repaint, old cookies lose access',async t=>{
  const f=await setup(t),a=await f.login();
  assert.equal((await a.call('POST','','Fictional')).status,201);
  const p=page(t,a);
  await p.start();
  let release;
  p.win.fetch=async (path,options)=>{
    const r=await a.fetch(path,options);
    if (path.startsWith(url+'/')) return new Promise(resolve=>{release=()=>resolve(r);});
    return r;
  };
  p.el('Entries').querySelector('button').click();
  await until(()=>release);
  const pending=p.win.portalLogout();
  assert.ok(p.root.hidden);
  release();
  await pending;
  assert.equal(p.el('Text').value,'');
  assert.equal(p.el('Entries').children.length,0);
  assert.equal((await a.call()).status,401);
  const b=await f.login();
  assert.equal((await b.call()).status,200);
  assert.equal((await (await b.call()).json()).entries.length,1);
});

test('feature and storage gates are independent of the Wall',async t=>{
  const f=await setup(t,false),a=await f.login();
  assert.equal(a.me.journal_session,undefined);
  assert.equal((await a.call()).status,404);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM private_journal_session').get().n,0);
  assert.ok(a.me.wall_session);
});

test('older entries are accessible, content only loads on demand and a stale edit cannot overwrite',async t=>{
  const f=await setup(t),a=await f.login();
  for(let i=0;i<21;i++) assert.equal((await a.call('POST','','Fictional '+i)).status,201);
  const p=page(t,a);
  await p.start();
  assert.equal(p.el('Entries').children.length,20);
  assert.ok(!p.el('More').hidden);
  await p.click('More');
  assert.equal(p.el('Entries').children.length,21);
  assert.equal(p.el('More').hidden,true);
  const first=(await (await a.call()).json()).entries[0];
  await p.open();
  assert.equal((await a.call('PUT','/'+first.id,'newer revision',1)).status,200);
  p.type('uncommitted revision');
  await p.click('Save');
  assert.match(p.el('Status').textContent,/unconfirmed/);
  assert.ok(p.el('Save').disabled);
  assert.equal((await (await a.call('GET','/'+first.id)).json()).text,'newer revision');
});

test('lost success never automatically repeats or allows a blind second save',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  await p.start();
  let posts=0;
  p.win.fetch=async (path,options)=>{
    const r=await a.fetch(path,options);
    if (options.method==='POST') {posts++;throw Error('offline');}
    return r;
  };
  await p.click('New');
  p.type('Fictional unsent');
  p.el('Save').click();p.el('Save').click();
  await p.idle();
  assert.equal(posts,1);
  assert.ok(p.el('Save').disabled);
  await p.click('Cancel');
  assert.equal(p.el('Entries').children.length,1);
  assert.equal(p.el('Text').value,'');
});

test('focus verifies login again and never reveals an earlier owner’s draft to another account',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  await p.start();await p.click('New');
  p.type('Fictional draft');
  p.win.dispatchEvent(new p.win.Event('blur'));
  assert.ok(p.root.hidden);
  p.win.dispatchEvent(new p.win.Event('focus'));await p.idle();
  assert.equal(p.root.hidden,false);
  assert.equal(p.el('Text').value,'Fictional draft');
  const b=await f.login('cg_b');
  p.win.fetch=b.fetch;
  p.win.dispatchEvent(new p.win.Event('focus'));
  assert.ok(p.root.hidden);
  await p.idle();
  assert.equal(p.el('Text').value,'');
  assert.ok(p.root.hidden);
});

test('returning to the tab fences a delayed first read across login rotation',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  p.win.portalFunctionalOwner='cg_a';
  let release;
  p.win.fetch=async (...args)=>{
    const result=await a.fetch(...args);
    return new Promise(resolve=>{release=()=>resolve(result);});
  };
  const pending=p.win.portalJournalRefresh(a.me.journal_session);
  await until(()=>release);
  const b=await f.login('cg_a',a.cookie);
  assert.equal((await a.call()).status,401);
  p.win.fetch=b.fetch;
  p.win.dispatchEvent(new p.win.Event('focus'));
  await p.idle();release();await pending;
  assert.ok(p.root.hidden);
  await p.win.portalJournalRefresh(b.me.journal_session);
  assert.equal(p.root.hidden,false);
  p.win.dispatchEvent(new p.win.Event('pagehide'));
  assert.ok(p.root.hidden);
});

test('disabled login, no fixture and untrusted modes do not grant access',async t=>{
  const f=await setup(t);
  f.env.PORTAL_PRIVATE_JOURNAL_ENABLED='0';
  const a=await f.login();
  assert.equal(a.me.journal_session,undefined);
  f.env.PORTAL_PRIVATE_JOURNAL_ENABLED='1';
  const freshProof=(await (await a.fetch('/api/portal/me')).json()).journal_session;
  assert.equal((await a.call('GET','',undefined,undefined,freshProof)).status,401);
  const b=await f.login();
  for (const [key,value] of Object.entries({ENVIRONMENT:'production',PORTAL_PREVIEW_MAIL_ENABLED:'0',
      ALLOW_DEV_CONSOLE:'1',PORTAL_RESPITE_QA_ENABLED:'1'})) {
    const prior=f.env[key];f.env[key]=value;
    assert.equal((await b.call()).status,404);
    f.env[key]=prior;
  }
  assert.equal((await b.fetch(url,{},'https://elsewhere.invalid')).status,404);
  f.raw.exec("UPDATE caregiver SET source='unverified' WHERE id='cg_a'");
  assert.equal((await b.call()).status,401);
  const c=await f.login();
  assert.equal(c.me.journal_session,undefined);
  f.raw.exec("UPDATE caregiver SET source='customer_test_synthetic_fixture' WHERE id='cg_a'");
  assert.equal((await b.call()).status,401);
  assert.equal((await (await f.login()).call()).status,200);
});

test('session revoked even with the adapter withdrawn and the preview flag off',async t=>{
  const f=await setup(t),a=await f.login();
  f.detach();f.env.PORTAL_PRIVATE_JOURNAL_ENABLED='0';
  assert.equal((await a.fetch('/api/portal/logout',{method:'POST'})).status,200);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM private_journal_session WHERE revoked_ms IS NULL').get().n,0);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_session WHERE revoked_ms IS NULL').get().n,0);
});

test('failure to revoke never acknowledges sign-out, and still attempts Wall revocation',async t=>{
  const f=await setup(t),a=await f.login();
  f.raw.exec("CREATE TRIGGER stop_revoke BEFORE UPDATE ON private_journal_session BEGIN SELECT RAISE(ABORT,'fixture'); END");
  const r=await a.fetch('/api/portal/logout',{method:'POST'});
  assert.equal(r.status,500);
  assert.equal(r.headers.get('Set-Cookie'),null);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_session WHERE revoked_ms IS NULL').get().n,0);
});

test('a late save cannot refresh under a replacement session',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  await p.start();
  await p.click('New');
  p.type('Fictional entry');
  let release;
  p.win.fetch=async (path,options)=>{
    const response=await a.fetch(path,options);
    return new Promise(resolve=>{release=()=>resolve(response);});
  };
  p.el('Save').click();
  await until(()=>release);
  p.win.portalJournalInvalidate();
  const b=await f.login('cg_b',a.cookie);
  let requests=0;
  p.win.fetch=(...args)=>{requests++;return b.fetch(...args);};
  await p.win.portalJournalRefresh(b.me.journal_session);
  release();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests,1);
  assert.equal(p.el('Entries').children.length,0);
  assert.equal(p.el('Text').value,'');
});

test('a deleted entry stays concealed on return from another tab',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  const {id}=await (await a.call('POST','','Fictional entry')).json();
  await p.start();await p.open();
  p.win.dispatchEvent(new p.win.Event('blur'));
  assert.equal((await a.call('DELETE','/'+id,undefined,1)).status,200);
  p.win.dispatchEvent(new p.win.Event('focus'));await p.idle();
  assert.ok(p.root.hidden);
  assert.equal(p.el('Text').value,'');
});

test('returning to a pending create cannot offer a second save before the first settles',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  await p.start();
  await p.click('New');
  p.type('Fictional delayed draft');
  let release, writes=0, completed=0, reads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  p.win.fetch=async (path,options)=>{
    if (options.method!=='POST') {reads++;return a.fetch(path,options);}
    if (++writes===1) await gate;
    const result=await a.fetch(path,options);
    completed++;
    return result;
  };
  p.el('Save').click();
  await until(()=>writes===1);
  p.win.dispatchEvent(new p.win.Event('blur'));
  assert.ok(p.root.hidden);
  p.win.dispatchEvent(new p.win.Event('focus'));
  // Let a premature list read complete while the create has not reached storage.
  if (reads) await p.idle();
  if (!p.root.hidden && !p.el('Cancel').disabled) {
    await p.click('Cancel');
    if (!p.el('List').hidden && !p.el('New').disabled) {
      await p.click('New');
      p.type('Fictional delayed draft');
      p.el('Save').click();
    }
  }
  release();
  await until(()=>completed===writes);
  await p.idle();
  assert.equal(f.raw.prepare('SELECT count(*) n FROM private_journal_entry').get().n,1);
  assert.equal(writes,1);
  await until(()=>!p.root.hidden);
  assert.ok(p.el('Save').disabled);
  await p.click('Cancel');
  assert.equal(p.el('Entries').children.length,1);
  await p.open();
  assert.equal(p.el('Text').value,'Fictional delayed draft');
});

test('a dashboard refresh and repeated focus cannot read past a pending save or restore it after logout',async t=>{
  const f=await setup(t),a=await f.login(),p=page(t,a);
  await p.start();
  await p.click('New');
  p.type('Fictional interrupted entry');
  let release, started=false, reads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  p.win.fetch=async (path,options)=>{
    if (path===url && options.method==='GET') reads++;
    if (path===url && options.method==='POST') {
      started=true;
      await gate;
    }
    return a.fetch(path,options);
  };
  p.el('Save').click();
  await until(()=>started);
  for (const event of ['blur','focus','blur','focus']) p.win.dispatchEvent(new p.win.Event(event));
  const refresh=p.win.portalJournalRefresh(a.me.journal_session);
  assert.ok(p.root.hidden);
  assert.equal(reads,0);
  await p.win.portalLogout();
  release();
  await refresh;
  assert.ok(p.root.hidden);
  assert.equal(p.el('Text').value,'');
  assert.equal(reads,0);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM private_journal_entry').get().n,0);
});

test('browser history restores only a freshly verified list and never a discarded draft',async t=>{
  const f=await setup(t), a=await f.login(), p=page(t,a);
  await p.start();
  await p.click('New');
  p.type('Discard this draft');
  p.win.dispatchEvent(new p.win.PageTransitionEvent('pagehide',{persisted:true}));
  assert.ok(p.root.hidden);
  assert.equal(p.el('Text').value,'');
  const reads=[];
  p.win.fetch=(path,opts)=>{
    reads.push([path,opts?.method || 'GET',opts?.cache]);
    return a.fetch(path,opts);
  };
  p.win.dispatchEvent(new p.win.PageTransitionEvent('pageshow',{persisted:false}));
  assert.equal(reads.length,0);
  p.win.dispatchEvent(new p.win.PageTransitionEvent('pageshow',{persisted:true}));
  assert.equal(reads.length,1);
  assert.ok(p.root.hidden);
  await until(()=>!p.root.hidden);
  assert.deepEqual(reads,[['/api/portal/me','GET','no-store'],[url,'GET','no-store']]);
  assert.ok(p.el('Editor').hidden);
  assert.equal(p.el('Text').value,'');
});

for (const change of ['another owner','logout during restore']) {
  test('history restoration stays closed after '+change,async t=>{
    const f=await setup(t), a=await f.login(), p=page(t,a);
    await p.start();
    p.win.dispatchEvent(new p.win.PageTransitionEvent('pagehide',{persisted:true}));
    const current=change==='another owner'?await f.login('cg_b'):a;
    let release;
    const reads=[];
    p.win.fetch=async (path,options)=>{
      reads.push(path);
      const response=await current.fetch(path,options);
      if (path!=='/api/portal/me') return response;
      return new Promise(resolve=>{release=()=>resolve(response);});
    };
    p.win.dispatchEvent(new p.win.PageTransitionEvent('pageshow',{persisted:true}));
    assert.equal(reads.length,1);
    await until(()=>release);
    if (change==='logout during restore') p.win.portalJournalInvalidate();
    release();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(reads,['/api/portal/me']);
    assert.ok(p.root.hidden);
  });
}

test('restoring from history waits for the interrupted create without replaying it',async t=>{
  const f=await setup(t), a=await f.login(), p=page(t,a);
  await p.start();
  await p.click('New');
  p.type('Fictional pending draft');
  let release, writes=0, reads=0;
  const gate=new Promise(resolve=>{release=resolve;});
  p.win.fetch=async (path,options)=>{
    if (options.method==='POST') { writes++; await gate; }
    else reads++;
    return a.fetch(path,options);
  };
  p.el('Save').click();
  await until(()=>writes===1);
  p.win.dispatchEvent(new p.win.PageTransitionEvent('pagehide',{persisted:true}));
  p.win.dispatchEvent(new p.win.PageTransitionEvent('pageshow',{persisted:true}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(p.root.hidden);
  assert.equal(reads,0);
  release();
  await until(()=>!p.root.hidden);
  assert.equal(writes,1);
  assert.equal(p.el('Entries').children.length,1);
  assert.equal(p.el('Text').value,'');
});
