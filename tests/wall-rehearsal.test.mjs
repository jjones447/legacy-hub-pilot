// Isolated synthetic fixtures only. Exercise both real inbox and Continue handlers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, origin, post} from './helpers/community-wall-fixture.mjs';
import {prepareConfirmation} from './helpers/confirmed-portal.mjs';
import {onRequest as inbox} from '../functions/api/staff/test-inbox.js';
import {onRequestGet as staffGet} from '../functions/api/staff/[[path]].js';
import {readFileSync} from 'node:fs';
import {fixtureKey, reviewVault} from './helpers/private-journal-envelope.mjs';
import {attachJournalAdapter} from '../functions/_lib/journal-portal.mjs';
import {onRequestGet as portalGet, onRequestPost as portalPost} from '../functions/api/portal/[[path]].js';
import {setVerifiedAccessStaffActor} from '../functions/_lib/agent-confirmation.mjs';

const admin = 'other@example.invalid';
const second = {action:'request_rehearsal'};
const first = {action:'request'};
const staging = 'https://staging.legacy-hub-5qo.pages.dev';

function pair(t) {
  const f = fixture(t);
  const {env,raw} = f;
  const sends = t.mock.method(globalThis, 'fetch', async () => {throw Error('No network');});
  t.after(() => assert.equal(sends.mock.callCount(), 0));
  raw.exec(`UPDATE caregiver SET email=id||'@example.invalid',segment_tags='["qa_test","exclude_reporting"]'
            WHERE id IN ('cg_a','cg_b','cg_c');
            INSERT INTO community_wall_moderator(email,enabled) VALUES ('other@example.invalid',1)`);
  Object.assign(env, {
    PORTAL_TEST_INBOX_ENABLED:'1', PORTAL_TEST_INBOX_CAREGIVER_ID:'cg_a',
    PORTAL_TEST_INBOX_EMAIL:'cg_a@example.invalid',
    PORTAL_WALL_REHEARSAL_ENABLED:'1', PORTAL_WALL_REHEARSAL_ADMIN:admin,
    PORTAL_WALL_REHEARSAL_CAREGIVER_ID:'cg_b', PORTAL_WALL_REHEARSAL_EMAIL:'cg_b@example.invalid',
  });

  function context({host=origin, actor=admin, verified=true, expiry=Date.now()+60000,
                    assertion=true, headers={}, body=second, me=false}={}) {
    const data = {};
    if (verified) setVerifiedAccessStaffActor(data,actor,expiry);
    // Mirror the verified middleware seam. The synthetic header alone grants nothing.
    const payload = btoa(JSON.stringify({email:actor}));
    const request = new Request(host + (me ? '/api/staff/me' : '/api/staff/test-inbox'), {
      method:me ? 'GET':'POST',
      headers:{Origin:host,'Content-Type':'application/json',
        ...(assertion ? {'Cf-Access-Jwt-Assertion':'fixture.'+payload+'.fixture'} : {}),...headers},
      ...(me ? {} : {body:JSON.stringify(body)}),
    });
    return {request,env,data};
  }
  const request = opts => inbox(context(opts));
  const status = async opts => {
    const r = await staffGet(context({...opts,me:true}));
    assert.equal(r.status,200);
    const result = await r.json();
    assert.doesNotMatch(JSON.stringify(result), /cg_[ab]|token_hash/);
    return result.wall_rehearsal;
  };
  async function link(body=second) {
    const r = await request({body});
    assert.equal(r.status,200);
    assert.match(r.headers.get('Cache-Control'),/no-store/);
    const result = await r.json();
    assert.equal(result.delivery,'controlled_test_capture');
    assert.equal(new URL(result.link).origin,origin);
    return result;
  }
  async function redeem(message, host=origin) {
    const form = await prepareConfirmation(message.link.replace(origin,host), env);
    return form.request ? portalPost({request:form.request(),env}) : form.landing;
  }
  return {...f,request,status,link,redeem};
}

test('separate one-use logins preserve ownership and logout isolation without sending mail',async t=>{
  const f = pair(t);
  assert.equal(await f.status(),true);
  const a = await f.link(first), b = await f.link();
  assert.notEqual(a.link,b.link);
  const ra = await f.redeem(a), rb = await f.redeem(b);
  assert.equal(ra.status,302);
  assert.equal(rb.status,302);
  assert.equal((await f.redeem(b)).status,400);
  const reader = await f.session('cg_a',{cookie:ra.headers.get('Set-Cookie').split(';')[0]});
  const writer = await f.session('cg_b',{cookie:rb.headers.get('Set-Cookie').split(';')[0]});
  assert.equal((await reader.call()).status,200);
  assert.equal((await writer.call()).status,200);
  const created = await writer.call(post());
  assert.equal(created.status,201);
  assert.equal((await writer.call()).posts[0].own,true);
  const other = (await reader.call()).posts[0];
  assert.equal(other.own,false);
  assert.equal(other.author_label,'Finch E.');
  assert.equal((await reader.call({action:'report',id:other.id,reason:'other'})).status,200);
  assert.equal((await reader.call()).posts.length,0);
  assert.equal((await writer.call()).posts.length,1);
  const logout = await portalPost({env:f.env,request:new Request(origin+'/api/portal/logout',{
    method:'POST',headers:{Cookie:writer.headers.get('Cookie'),Origin:origin},
  })});
  assert.equal(logout.status,200);
  assert.equal((await writer.call()).status,403);
  assert.equal((await reader.call()).status,200);
  assert.equal(f.raw.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='portal.link_emailed'").get().n,0);
});

test('no second entry or link outside the dedicated admin, two-member and no-mail configuration',async t=>{
  const f = pair(t);
  for (const override of [
    {PORTAL_WALL_REHEARSAL_ENABLED:'0'}, {PORTAL_TEST_INBOX_ENABLED:'0'},
    {PORTAL_COMMUNITY_WALL_ENABLED:'0'}, {PORTAL_PREVIEW_MAIL_ENABLED:'0'},
    {PORTAL_WALL_REHEARSAL_ADMIN:'else@example.invalid'}, {PORTAL_WALL_REHEARSAL_ADMIN:undefined},
    {PORTAL_WALL_REHEARSAL_CAREGIVER_ID:'cg_a'}, {PORTAL_WALL_REHEARSAL_EMAIL:'CG_A@example.invalid'},
    {PORTAL_WALL_REHEARSAL_CAREGIVER_ID:'bad id'}, {PORTAL_WALL_REHEARSAL_EMAIL:'bad'},
    {EMAIL_API_KEY:'offline-placeholder'}, {ALLOW_DEV_CONSOLE:'1'},
    {PORTAL_RESPITE_QA_ENABLED:'1'}, {ENVIRONMENT:'production'}, {ENVIRONMENT:'development'},
  ]) {
    const old = {...f.env};
    Object.assign(f.env,override);
    assert.equal(await f.status(),undefined);
    assert.ok([403,404].includes((await f.request()).status));
    for (const key of Object.keys(override)) f.env[key]=old[key];
  }
  for (const opts of [{verified:false},{assertion:false},{expiry:1},{actor:'moderator@example.invalid'},
    {host:staging},{host:'https://caregiversanctuary.org'}]) {
    assert.equal(await f.status(opts),undefined);
    assert.ok([403,404].includes((await f.request(opts)).status));
  }
  assert.equal((await f.request({headers:{Cookie:'portal_session=fictional'}})).status,409);
  for (const extra of [{email:'cg_c@example.invalid'},{id:'cg_c'},{actor:admin},{slot:1}]) {
    assert.equal((await f.request({body:{...second,...extra}})).status,400);
  }
  assert.equal(f.raw.prepare('SELECT count(*) n FROM portal_token').get().n,0);
  f.env.PORTAL_WALL_REHEARSAL_ENABLED = '0';
  assert.equal((await f.request({body:first})).status,200);
});

test('both members and the designated moderator must remain eligible through Continue',async t=>{
  const f = pair(t);
  const b = await f.link();
  for (const sql of [
    "UPDATE staff_member SET role='staff' WHERE role='admin'",
    "UPDATE community_wall_moderator SET enabled=0",
    "UPDATE caregiver SET email='CG_B@example.invalid' WHERE id='cg_c'",
    ...['cg_a','cg_b'].flatMap(id => ["source='site_form'","sanctuary_member=0","status='inactive'",
      "segment_tags='[]'","segment_tags='bad'","email='wrong@example.invalid'"].map(
      change => "UPDATE caregiver SET "+change+" WHERE id='"+id+"'")),
  ]) {
    f.raw.exec('BEGIN');
    f.raw.exec(sql);
    assert.equal(await f.status(),undefined);
    assert.equal((await f.request()).status,403);
    const result = await f.redeem(b);
    assert.equal(result.status,400);
    assert.equal(result.headers.get('Set-Cookie')?.includes('portal_session=') ?? false,false);
    f.raw.exec('ROLLBACK');
  }
  assert.equal((await f.redeem(b,staging)).status,400);
  f.env.PORTAL_WALL_REHEARSAL_ENABLED = '0';
  assert.equal((await f.redeem(b)).status,400);
  f.env.PORTAL_WALL_REHEARSAL_ENABLED = '1';
  assert.equal((await f.request({body:{action:'cleanup_rehearsal',token_hash:b.token_hash}})).status,200);
  assert.equal((await f.redeem(b)).status,400);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_session').get().n,0);
});

test('loss of permission during issuance withholds the second link',async t=>{
  const f = pair(t);
  const db = f.env.LEGACY_DB;
  const prepare = db.prepare.bind(db);
  let reachedInsert = false;
  t.mock.method(db,'prepare',sql=>{
    if (sql.startsWith('INSERT INTO portal_token')) {
      reachedInsert = true;
      f.raw.exec("UPDATE caregiver SET segment_tags='[]' WHERE id='cg_b'");
    }
    return prepare(sql);
  });
  const response = await f.request();
  assert.equal(reachedInsert,true);
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{ok:false,error:'capture_unavailable'});
  assert.equal(f.raw.prepare('SELECT count(*) n FROM portal_token').get().n,0);
});

test('rehearsal cleanup cannot consume a normal link and Continue refuses an occupied profile',async t=>{
  const f = pair(t);
  const a = await f.link(first), b = await f.link();
  assert.equal((await f.request({body:{action:'cleanup_rehearsal',token_hash:a.token_hash}})).status,200);
  const ra = await f.redeem(a);
  assert.equal(ra.status,302);
  const cookie = ra.headers.get('Set-Cookie').split(';')[0];
  const form = await prepareConfirmation(b.link,f.env);
  const occupied = await portalPost({env:f.env,request:form.request({headers:{Cookie:form.cookie+'; '+cookie}})});
  assert.equal(occupied.status,400);
  assert.equal(occupied.headers.get('Set-Cookie')?.includes('portal_session=') ?? false,false);
  f.raw.exec("UPDATE portal_token SET expires_at='2000-01-01 00:00:00' WHERE used=0");
  assert.equal((await f.redeem(b)).status,400);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_session').get().n,1);
});

test('the second Wall login has its own Journal and logout revokes both views', async t => {
  const f = pair(t);
  f.raw.exec(readFileSync(new URL('../schema/candidates/private_journal.sql', import.meta.url), 'utf8'));
  f.env.PORTAL_PRIVATE_JOURNAL_ENABLED = '1';
  t.after(attachJournalAdapter(f.env.LEGACY_DB, reviewVault(1, new Map([[1, await fixtureKey()]]))));
  async function login(action, id) {
    const response = await f.redeem(await f.link(action));
    assert.equal(response.status, 302);
    const cookie = response.headers.get('Set-Cookie').split(';')[0];
    const headers = {Origin:origin, Cookie:cookie, 'Content-Type':'application/json'};
    const get = path => portalGet({env:f.env, request:new Request(origin+'/api/portal/'+path, {headers})});
    const send = (path, text) => portalPost({env:f.env, request:new Request(origin+'/api/portal/'+path,
      {method:'POST', headers, body:JSON.stringify(text)})});
    const me = await (await get('me')).json();
    assert.ok(me.journal_session);
    headers['X-Journal-Session'] = me.journal_session;
    return {get, send, wall:await f.session(id, {cookie})};
  }
  const a = await login(first, 'cg_a');
  const b = await login(second, 'cg_b');
  const result = await b.send('journal', 'Fictional private entry');
  assert.equal(result.status, 201);
  const path = 'journal/' + (await result.json()).id;
  assert.equal((await b.get(path)).status, 200);
  assert.equal((await a.get(path)).status, 404);
  assert.equal((await b.wall.call()).status, 200);
  assert.equal((await b.send('logout')).status, 200);
  assert.equal((await b.get(path)).status, 401);
  assert.equal((await b.wall.call()).status, 403);
  assert.equal((await a.wall.call()).status, 200);
  assert.deepEqual((await (await a.get('journal')).json()).entries, []);
});
