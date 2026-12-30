import test from 'node:test';
import assert from 'node:assert/strict';
import {cookie} from './helpers/caregiver-profile-fixture.mjs';
import {fixture, memberPath, mod, post, origin} from './helpers/community-wall-fixture.mjs';
import {confirmPortal} from './helpers/confirmed-portal.mjs';
import {onRequest as capture} from '../functions/api/staff/test-inbox.js';
import {setVerifiedAccessStaffActor} from '../functions/_lib/agent-confirmation.mjs';
import {onRequestGet, onRequestPost} from '../functions/api/portal/[[path]].js';
import {sha256} from '../functions/_lib/portal-session-signing.mjs';

test('member post immediately visible with restricted author and own flag, private fields omitted', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  const created = await a(post());
  assert.equal(created.status, 201);
  const feed = await b();
  assert.equal(feed.posts.length, 1);
  const [row] = feed.posts;
  assert.deepEqual(row, {id: created.id, created_at: row.created_at, body: post().body,
    author_label: 'Robin E.', own: false});
  assert.equal((await a()).posts[0].own, true);
  assert.doesNotMatch(JSON.stringify(feed), /cg_a|Example|fictional_request|@/);
  assert.deepEqual(f.raw.prepare('PRAGMA foreign_key_check').all(), []);
});

test('feature, host, environment and preview containment must agree', async t => {
  const f = fixture(t), {call} = await f.session();
  for (const [key,value] of Object.entries({PORTAL_COMMUNITY_WALL_ENABLED:'0', ENVIRONMENT:'production',
    PORTAL_PREVIEW_MAIL_ENABLED:'0', PORTAL_RESPITE_QA_ENABLED:'1', ALLOW_DEV_CONSOLE:'1'})) {
    const saved = f.env[key];
    f.env[key] = value;
    assert.equal((await call()).status, 404);
    assert.equal((await call(post())).status, 404);
    f.env[key] = saved;
  }
  assert.equal((await call(undefined, {origin:'https://unknown.invalid'})).status, 404);
  assert.equal((await call(undefined, {path:memberPath + '/'})).status, 404);
  assert.equal((await call(undefined, {method:'HEAD'})).status, 405);
  assert.equal((await call(undefined, {method:'DELETE'})).status, 405);
  assert.equal((await call(undefined, {path:memberPath + '?all=true'})).status, 400);
  assert.equal(f.state.batches, 0);
});

test('requires a single valid unexpired portal cookie and active Sanctuary membership', async t => {
  const f = fixture(t), {call, headers} = await f.session();
  const value = headers.get('Cookie');
  for (const bad of [null, value + '; ' + value, value.replace('cg_a','cg_b'),
    await cookie('cg_a', Date.now()-1), 'portal_session=customer-test-qa-v1:cg_a:1:synthetic']) {
    assert.equal((await call(undefined, {headers:{Cookie:bad}})).status, 401);
  }
  for (const id of ['missing','nonmember','inactive','archived']) {
    assert.equal((await (await f.session(id)).call()).status, 403);
  }
  f.raw.exec("UPDATE caregiver SET source='site_form' WHERE id='cg_a'");
  assert.equal((await call()).status, 403);
  delete f.env.PORTAL_TOKEN_SECRET;
  assert.equal((await call()).status, 401);
});

test('cross-session proof, browser context, method, type and origin checks precede mutation', async t => {
  const f = fixture(t), a = await f.session(), b = await f.session('cg_b');
  assert.equal((await a.call(post())).status, 403);
  const {proof} = await a.call();
  await b.call();
  assert.equal((await b.call(post(), {headers:{'X-Wall-Session':proof}})).status, 403);
  for (const headers of [{Origin:null},{Origin:'https://other.invalid'},{'Sec-Fetch-Site':'cross-site'},
    {'Sec-Fetch-Site':null},{'X-Wall-Session':'invalid'}]) {
    assert.equal((await a.call(post(), {headers})).status, 403);
  }
  assert.equal((await a.call(post(), {headers:{'Content-Type':'text/plain'}})).status, 415);
  assert.equal((await a.call(post(), {path:memberPath+'?x=1'})).status, 400);
  assert.equal(f.state.batches, 2);
});

test('strict commands, reviewed guidelines, text limits and UTF-8', async t => {
  const f = fixture(t), a = await f.login();
  for (const value of [null, [], {...post(),owner_id:'cg_b'}, {...post(),author_label:'other'},
    {...post(),guidelines_accepted:false}, {...post(),request_id:'short'},
    ...['   ','<a>text</a>','A\u0000B','a'.repeat(2001),'x\ud800','🙂'.repeat(2000)+'x'].map(body => ({...post(), body})),
    {action:'report',id:crypto.randomUUID(),reason:'unbounded text'},
    {action:'remove',id:crypto.randomUUID(),reason:'spam',revision:0}]) {
    assert.equal((await a(value)).status, 400);
  }
  for (const raw of ['{', new Uint8Array([0xff]), JSON.stringify(post()) + ' '.repeat(8193)]) {
    assert.equal((await a(post(), {raw})).status, 400);
  }
  assert.equal((await a({...post(),body:'a'.repeat(2000)})).status, 201);
  f.raw.exec("UPDATE caregiver SET last_name=NULL WHERE id='cg_a'");
  assert.equal((await a(post(2))).status, 422);
});

test('unique owner key across parallel submissions, changed payload conflict, quota includes removals', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  const pair = await Promise.all([a(post()),a(post())]);
  assert.deepEqual(pair.map(r=>r.status).sort(), [200,201]);
  assert.equal(pair[0].id, pair[1].id);
  assert.equal((await a({...post(),body:'changed'})).status, 409);
  assert.equal((await b(post())).status, 201);
  for (let i=2; i<=5; i++) assert.equal((await a(post(i))).status, 201);
  assert.equal((await a(post())).status, 200);
  await a({action:'delete',id:pair[0].id});
  assert.equal((await a(post(6))).status, 429);
  assert.equal((await a(post())).status, 409);
  f.raw.exec('UPDATE community_wall_post SET created_at=unixepoch()-3601');
  assert.equal((await a(post(6))).status, 201);
});

test('lost acknowledgment is safely reconciled without a duplicate', async t => {
  const f = fixture(t), a = await f.login();
  f.state.loseAck = true;
  assert.deepEqual(await a(post()), {status:503, ok:false, error:'unavailable'});
  f.state.loseAck = false;
  assert.equal((await a(post())).status, 200);
  assert.equal((await a()).posts.length, 1);
});

test('hides are personal and reports are durable, deduplicated and visible only to moderators', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b'), c = await f.login('cg_c');
  const m = await f.login(mod, {staff:true});
  const {id} = await a(post());
  const report = {action:'report',id,reason:'crisis'};
  const receipt = {status:200,ok:true};
  assert.deepEqual(await b({action:'hide',id}), receipt);
  assert.equal((await b()).posts.length, 0);
  assert.deepEqual((await m()).reports, []);
  assert.deepEqual(await b(report), receipt);
  assert.deepEqual(await b({...report,reason:'other'}), receipt);
  assert.deepEqual(await b({...report,id:crypto.randomUUID()}), receipt);
  assert.equal((await a()).posts.length, 1);
  assert.equal((await c()).posts.length, 1);
  assert.doesNotMatch(JSON.stringify(await a()), /cg_b|crisis|report/);
  const {reports} = await m();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].id, id);
  assert.equal(reports[0].reason,'crisis');
  assert.doesNotMatch(JSON.stringify(reports), /cg_|@|viewer|author|Example/);
  assert.deepEqual(await m({action:'dismiss', id:reports[0].report_id}), receipt);
  assert.deepEqual(await b(report), receipt);
  assert.deepEqual((await m()).reports, []);
  assert.equal((await b()).posts.length, 0);
  await c(report);
  assert.equal((await m()).reports.length, 1);
  assert.equal((await c()).posts.length, 0);
});

test('no account can delete a different member’s post through the member route', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  const {id} = await a(post());
  const del = {action:'delete',id};
  assert.deepEqual(await b(del), await b({...del,id:crypto.randomUUID()}));
  assert.equal((await b()).posts.length, 1);
  assert.deepEqual(await a(del), await a(del));
  assert.deepEqual((await b()).posts, []);
  assert.deepEqual(await b({action:'report',id,reason:'privacy'}), {status:200,ok:true});
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_hide').get().n, 0);
  assert.equal(f.raw.prepare('SELECT removal FROM community_wall_post').get().removal, 'owner');
});

test('moderator needs verified unexpired Staff identity and a live explicit grant', async t => {
  const f = fixture(t);
  for (const opts of [{unverified:true}, {expiry:Date.now()-1000}]) {
    const u = await f.session(mod, {staff:true,...opts});
    assert.equal((await u.call()).status, 401);
  }
  const admin = await f.session('other@example.invalid', {staff:true});
  assert.equal((await admin.call()).status, 403);
  const m = await f.login(mod, {staff:true});
  assert.equal((await m(post())).status, 400);
  assert.equal((await m({action:'remove',reason:'not-allowed',id:crypto.randomUUID(),revision:0})).status, 400);
  assert.equal((await m(undefined, {headers:{'Cf-Access-Jwt-Assertion':null}})).status, 401);
  f.raw.exec("UPDATE staff_member SET status='deactivated'");
  assert.equal((await m()).status, 403);
  f.raw.exec("UPDATE staff_member SET status='active'");
  assert.equal((await m()).status, 403);
});

test('moderator removal wins once, clears content, and retires outstanding reports', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b'), m = await f.login(mod,{staff:true});
  const {id} = await a(post());
  await b({action:'report',id,reason:'privacy'});
  const removal = {action:'remove',id,reason:'safety',revision:0};
  assert.equal((await m(removal)).status, 200);
  await a({action:'delete',id});
  await m({...removal,reason:'spam'});
  assert.deepEqual((await a()).posts, []);
  assert.deepEqual((await m()).reports, []);
  const row = f.raw.prepare('SELECT * FROM community_wall_post').get();
  assert.equal(row.removal, 'safety');
  assert.equal(row.moderator, mod);
  assert.equal(row.body, null);
  assert.equal(row.author_label, null);
  assert.equal((await a(post())).status, 409);
});

test('member and moderator changes just before the write prevent the write', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b'), m = await f.login(mod,{staff:true});
  const {id} = await a(post());
  f.state.beforeBatch = () => f.raw.exec("UPDATE caregiver SET sanctuary_member=0 WHERE id='cg_b'");
  assert.equal((await b(post())).status, 403);
  assert.equal((await b({action:'report',id,reason:'spam'})).status, 403);
  assert.equal((await b()).status, 403);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_hide').get().n, 0);
  f.state.beforeBatch = () => f.raw.exec('UPDATE community_wall_moderator SET enabled=0');
  assert.equal((await m({action:'remove',id,reason:'spam',revision:0})).status, 403);
  assert.equal((await m()).status, 403);
  assert.equal((await a()).posts.length, 1);
});

test('profile race never publishes an out-of-date label and archived authors disappear', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  f.state.beforeBatch = () => f.raw.exec("UPDATE caregiver SET first_name='Wren' WHERE id='cg_a'");
  assert.equal((await a(post())).status, 409);
  assert.deepEqual((await b()).posts, []);
  const {id} = await a(post());
  assert.equal((await b()).posts[0].author_label, 'Wren E.');
  f.raw.exec("UPDATE caregiver SET status='archived' WHERE id='cg_a'");
  assert.deepEqual((await b()).posts, []);
  await b({action:'report',id,reason:'spam'});
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_hide').get().n, 0);
});

test('keyset feed is capped and does not revive deleted posts or repeat newer posts', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  const insert = f.raw.prepare(`INSERT INTO community_wall_post
    (id,owner_id,request_id,author_label,body) VALUES (?,'cg_a',?,'Robin E.',?)`);
  for (let i=0; i<23; i++) insert.run(crypto.randomUUID(), 'fixture_'+i, 'sample '+i);
  const page = await b();
  assert.equal(page.posts.length, 20);
  assert.equal(page.posts[0].body,'sample 22');
  await a({action:'delete',id:page.before});
  const page2 = await b(undefined, {path:memberPath+'?before='+page.before});
  assert.deepEqual(page2.posts.map(p => p.body), ['sample 2','sample 1','sample 0']);
  assert.equal(page2.before, null);
  assert.equal((await b(undefined, {path:memberPath+'?before='+page.before+'&all=1'})).status, 400);
});

test('unapplied migration returns a content-free failure and never creates a schema', async t => {
  const f = fixture(t), a = await f.login();
  f.state.expectFailure = true;
  f.raw.exec('DROP TABLE community_wall_hide; DROP TABLE community_wall_post');
  assert.deepEqual(await a(post()), {status:503,ok:false,error:'unavailable'});
  assert.deepEqual(await a(), {status:503,ok:false,error:'unavailable'});
  assert.equal(f.raw.prepare("SELECT count(*) n FROM sqlite_master WHERE name='community_wall_post'").get().n, 0);
});

test('rotated portal and Staff credentials cannot reuse an earlier write proof', async t => {
  const f = fixture(t), a = await f.login(), m = await f.login(mod,{staff:true});
  const {id} = await a(post());
  const rotated = await cookie('cg_a',Date.now()+30000);
  assert.equal((await a({action:'delete',id}, {headers:{Cookie:rotated}})).status, 403);
  assert.equal((await m({action:'remove',id,reason:'spam',revision:0},
    {headers:{'Cf-Access-Jwt-Assertion':'different-synthetic-session'}})).status, 403);
  assert.equal((await a()).posts.length, 1);
});

test('a membership change at read time denies the entire page and its write proof', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  await a(post());
  f.state.beforeBatch = () => f.raw.exec("UPDATE caregiver SET status='inactive' WHERE id='cg_b'");
  assert.deepEqual(await b(), {ok:false,status:403,error:'forbidden'});
});

test('old member session stays denied after reactivation', async t => {
  const f = fixture(t), a = await f.login();
  f.raw.exec("UPDATE caregiver SET status='inactive' WHERE id='cg_a'");
  assert.equal((await a()).status, 403);
  f.raw.exec("UPDATE caregiver SET status='active' WHERE id='cg_a'");
  const got = [(await a()).status, (await a(post())).status];
  assert.ok(got.every(s => [401,403].includes(s)), JSON.stringify(got));
});

async function signIn(f) {
  const token = crypto.randomUUID();
  f.raw.prepare(`INSERT INTO portal_token(token_hash,caregiver_id,expires_at)
    VALUES (?, 'cg_a', datetime('now','+10 minutes'))`).run(await sha256(token));
  const response = await confirmPortal({env:f.env, request:new Request(origin+'/api/portal/verify?token='+token)});
  assert.equal(response.status, 302);
  const credential = response.headers.get('Set-Cookie').split(';')[0];
  return f.session('cg_a', {cookie:credential});
}

function logout(f, login) {
  return onRequestPost({env:f.env, request:new Request(origin+'/api/portal/logout', {
    method:'POST', headers:{Cookie:login.headers.get('Cookie'), Origin:origin},
  })});
}

test('confirmed login grants wall access, logout revokes copied cookie and fresh login succeeds', async t => {
  const f = fixture(t), old = await signIn(f);
  assert.equal((await old.call()).status, 200);
  const reply = await logout(f, old);
  assert.equal(reply.status, 200);
  assert.match(reply.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal((await old.call()).status, 403);
  assert.equal((await old.call(post())).status, 403);
  const fresh = await signIn(f);
  assert.equal((await fresh.call()).status, 200);
  assert.equal((await fresh.call(post())).status, 201);
  assert.equal((await old.call()).status, 403);
});

test('no self-enrollment from a signed but unregistered portal cookie', async t => {
  const f = fixture(t);
  const stale = await f.session('cg_a', {cookie:await cookie('cg_a')});
  assert.equal((await stale.call()).status, 403);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_session').get().n, 0);
});

test('logout during a wall flag hold cannot resurrect the old login on re-enable', async t => {
  const f = fixture(t), old = await signIn(f);
  f.env.PORTAL_COMMUNITY_WALL_ENABLED = '0';
  assert.equal((await logout(f, old)).status, 200);
  f.env.PORTAL_COMMUNITY_WALL_ENABLED = '1';
  assert.equal((await old.call()).status, 403);
});

for (const [field, denied, restored] of [
  ['sanctuary_member',0,1], ['status','archived','active'],
  ['source','site_form','customer_test_synthetic_fixture'],
]) {
  test(field+' interruption ends all previous wall logins until fresh sign-in', async t => {
    const f = fixture(t), a = await f.login(), other = await f.login();
    const change = f.raw.prepare(`UPDATE caregiver SET ${field}=? WHERE id='cg_a'`);
    change.run(denied);
    change.run(restored);
    assert.equal((await a()).status, 403);
    assert.equal((await other(post())).status, 403);
    assert.equal((await (await f.login())()).status, 200);
  });
}

test('revocation inside the request before the transaction blocks read or mutation', async t => {
  const f = fixture(t), a = await f.login(), b = await f.login('cg_b');
  const {id} = await b(post());
  const revoke = () => f.raw.exec("UPDATE community_wall_session SET revoked_ms=1 WHERE caregiver_id='cg_a'");
  for (const cmd of [undefined, post(), {action:'report',id,reason:'privacy'}]) {
    const submit = cmd ? await f.login() : a;
    f.state.beforeBatch = revoke;
    assert.equal((await submit(cmd)).status, 403);
    f.state.beforeBatch = null;
  }
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_post').get().n, 1);
  assert.equal(f.raw.prepare('SELECT count(*) n FROM community_wall_hide').get().n, 0);
});

test('controlled test inbox Continue opens the member Wall without delivery and sign-out closes it', async t => {
  const f = fixture(t);
  let sends = 0;
  t.mock.method(globalThis, 'fetch', async () => { sends++; throw Error('offline'); });
  const admin = 'other@example.invalid';
  const email = 'member@example.invalid';
  f.raw.prepare(`UPDATE caregiver SET email=?, segment_tags=? WHERE id='cg_a'`)
    .run(email,JSON.stringify(['qa_test','exclude_reporting']));
  Object.assign(f.env, {PORTAL_TEST_INBOX_ENABLED:'1',PORTAL_TEST_INBOX_EMAIL:email,
    PORTAL_TEST_INBOX_CAREGIVER_ID:'cg_a'});
  const data = {agentStaffActor:admin};
  setVerifiedAccessStaffActor(data,admin);
  const r = await capture({env:f.env,data,request:new Request(origin+'/api/staff/test-inbox',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({action:'request'}),
  })});
  assert.equal(r.status,200);
  const message = await r.json();
  assert.equal(message.delivery,'controlled_test_capture');
  const redeem = () => confirmPortal({env:f.env,request:new Request(message.link)});
  const initial = await redeem();
  assert.equal(initial.status,302);
  assert.equal((await redeem()).status,400);
  const login = await f.session('cg_a',{cookie:initial.headers.get('Set-Cookie').split(';')[0]});
  const me = await onRequestGet({request:new Request(origin+'/api/portal/me',{headers:login.headers}),env:f.env});
  assert.equal(me.status,200);
  const profile = await me.json();
  const feed = await login.call();
  assert.equal(feed.status,200);
  assert.ok(feed.proof && feed.proof === profile.wall_session);
  assert.equal((await login.call(post())).status,201);
  assert.equal((await logout(f,login)).status,200);
  assert.equal((await login.call()).status,403);
  assert.equal((await login.call(post(2))).status,403);
  assert.equal(sends,0);
});
