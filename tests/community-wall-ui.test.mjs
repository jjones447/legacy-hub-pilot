import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mountCommunityWall} from '../community-wall-ui.mjs';
import {fixture, memberPath, staffPath, mod} from './helpers/community-wall-fixture.mjs';

const {JSDOM} = createRequire(import.meta.url)('jsdom');

function screen(t, request, staff = false) {
  const dom = new JSDOM('<section></section>');
  const root = dom.window.document.querySelector('section');
  const ui = mountCommunityWall(root, {request, staff});
  t.after(() => { ui.dispose(); dom.window.close(); });
  const find = selector => root.querySelector(selector);
  async function click(label) {
    const target = [...root.querySelectorAll('button')].find(el => el.textContent === label);
    assert.ok(target, label);
    target.click();
    // Wait for the completed write and refresh, not a count of event-loop turns.
    if (root.getAttribute('aria-busy') === 'true') {
      await new Promise((resolve, reject) => {
        const observer = new dom.window.MutationObserver(() => {
          if (root.getAttribute('aria-busy') === 'true') return;
          clearTimeout(timer);
          observer.disconnect();
          resolve();
        });
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error('Wall remained busy after ' + label));
        }, 3000);
        observer.observe(root, {attributes:true, attributeFilter:['aria-busy']});
      });
    }
    assert.notEqual(root.getAttribute('aria-busy'), 'true');
  }
  async function submit(body) {
    find('textarea').value = body;
    find('input').checked = true;
    await click('Post to community');
  }
  return {root, ui, win:dom.window, find, click, submit};
}

// Exercise the real Pages handlers with only the browser boundary simulated.
async function user(t, f, id, staff=false) {
  const session = await f.session(id, {staff});
  const view = screen(t, undefined, staff);
  view.win.fetch = session.fetch;
  await view.ui.start();
  return view;
}

test('member post → another member reports → moderator removes → owner refreshes', async t => {
  const f = fixture(t), a = await user(t,f,'cg_a');
  assert.match(a.root.textContent, /first name and last initial/);
  assert.equal(a.find('a').getAttribute('href'), '/crisis-help.html');
  a.find('textarea').value = 'Fictional message';
  await a.click('Post to community');
  assert.equal(a.find('article'), null);
  await a.submit('Fictional message');
  assert.match(a.find('article').textContent, /Robin E\./);
  const b = await user(t,f,'cg_b');
  assert.doesNotMatch(b.root.textContent, /Delete my post/);
  b.find('select').value = 'crisis';
  await b.click('Confirm report and hide');
  assert.equal(b.find('article'), null);
  assert.match(b.find('[role=status]').textContent, /does not contact emergency/);
  const m = await user(t,f,mod,true);
  assert.equal(m.find('textarea'), null);
  assert.match(m.root.textContent, /crisis.*Fictional message/);
  assert.doesNotMatch(m.root.textContent, /cg_b|Robin|@/);
  m.find('[aria-label="Remove post reason"]').value = 'safety';
  await m.click('Confirm remove post');
  assert.equal(m.find('article'), null);
  await a.click('Refresh');
  assert.equal(a.find('article'), null);
});

test('personal hide leaves the original visible until its owner deletes it', async t => {
  const f = fixture(t), a = await user(t,f,'cg_a');
  await a.submit('Fictional second post');
  const b = await user(t,f,'cg_b');
  await b.click('Hide for me');
  assert.equal(b.find('article'), null);
  await a.click('Refresh');
  assert.ok(a.find('article'));
  await a.click('Confirm delete my post');
  assert.equal(a.find('article'), null);
});

test('a lost receipt preserves the draft and retry ID across refresh', async t => {
  const f = fixture(t), a = await user(t,f,'cg_a');
  f.state.loseAck = true;
  await a.submit('Only once');
  assert.match(a.root.textContent, /Result unknown/);
  assert.equal(a.find('textarea').value, 'Only once');
  f.state.loseAck = false;
  await a.click('Refresh');
  await a.click('Post to community');
  assert.equal(a.root.querySelectorAll('article').length, 1);
  assert.equal(a.find('textarea').value, '');
});

test('sign-out, page hide and dispose discard late reads and detached actions', async t => {
  let finish, requests = 0;
  const view = screen(t, () => {
    requests++;
    return new Promise(resolve => { finish = resolve; });
  });
  const result = {ok:true, proof:'session-a', posts:[]};
  const start = view.ui.start();
  view.ui.reset();
  finish(result);
  await start;
  assert.equal(view.root.textContent, '');
  const restarted = view.ui.start();
  finish(result);
  await restarted;
  const detached = view.find('button');
  view.win.dispatchEvent(new view.win.Event('pagehide'));
  assert.equal(view.root.hidden, true);
  detached.click();
  view.ui.dispose();
  await view.ui.start();
  assert.equal(requests, 2);
});

test('text has no active markup and session changes clear the first display', async t => {
  let proof = 'session-a';
  const view = screen(t, async () => ({ok:true, proof, posts:[
    {author_label:'Fictional A.',body:'<b>inert</b>',created_at:1,own:false},
  ]}));
  await view.ui.start();
  assert.equal(view.find('b'), null);
  assert.match(view.root.textContent, /<b>inert/);
  proof = 'session-b';
  await view.click('Refresh');
  assert.equal(view.root.textContent, '');
  assert.equal(view.root.hidden, true);
});

test('a nonmember and an unapproved Staff user get no controls', async t => {
  const f = fixture(t);
  for (const [id, staff] of [['nonmember',false],['other@example.invalid',true]]) {
    const view = await user(t,f,id,staff);
    assert.equal(view.root.hidden, true);
    assert.equal(view.find('button'), null);
  }
});

test('blank or invisible-only posts stay in the composer without a write', async t => {
  const f = fixture(t), member = await user(t,f,'cg_a');
  const before = f.state.batches;
  for (const value of [' \t ', '\u0085', '\u200b \u2060']) {
    await member.submit(value);
    assert.equal(member.find('[role=status]').textContent, 'Write a message first.');
    assert.equal(member.find('textarea').value, value);
    assert.equal(member.find('article'), null);
    assert.equal(f.state.batches, before);
  }
});

test('a second moderator restoring a post invalidates an open permanent removal', async t => {
  const f = fixture(t);
  const author = await user(t, f, 'cg_a');
  await author.submit('Keep the restored post');
  const reporter = await user(t, f, 'cg_b');
  reporter.find('select').value = 'privacy';
  await reporter.click('Confirm report and hide');
  const first = await user(t, f, mod, true);
  assert.match(first.root.textContent, /cannot undo this/);
  first.find('[aria-label="Remove post reason"]').value = 'safety';
  const record = () => f.raw.prepare('SELECT id,body,author_label,removed_at FROM community_wall_post').get();
  const original = record();
  assert.ok(original.body && original.author_label);

  f.raw.exec("INSERT INTO community_wall_moderator(email,enabled) VALUES ('other@example.invalid',1)");
  const second = await f.login('other@example.invalid', {staff:true});
  const id = original.id;
  assert.equal((await second({action:'hide',id,reason:'spam',revision:0})).status, 200);
  assert.equal((await second({action:'restore',id,revision:1})).status, 200);
  assert.equal((await second()).reports[0].revision, 2);

  const oldButton = [...first.root.querySelectorAll('button')].find(b => /Confirm remove/.test(b.textContent));
  await first.click('Confirm remove post');
  assert.deepEqual(record(), original);
  assert.equal(oldButton.isConnected, false);
  assert.match(first.find('[role=status]').textContent, /review again/i);
  assert.equal(first.find('[aria-label="Remove post reason"]').value, '');
  assert.match(first.find('article').textContent, /Keep the restored post/);
  await reporter.click('Refresh');
  assert.equal(reporter.find('article'), null);

  first.find('[aria-label="Remove post reason"]').value = 'safety';
  await first.click('Confirm remove post');
  assert.equal(record().body, null);
  assert.equal(record().author_label, null);
  assert.ok(record().removed_at);
});

test('moderator can hide, dismiss, review and restore while the reporter keeps a personal hide',async t=>{
  const f=fixture(t), a=await user(t,f,'cg_a'), b=await user(t,f,'cg_b');
  await a.submit('Fictional post to review');
  await b.click('Refresh');
  b.find('select').value='privacy';
  await b.click('Confirm report and hide');
  const m=await user(t,f,mod,true);
  m.find('[aria-label="Hide post reason"]').value='safety';
  await m.click('Confirm hide post');
  await a.click('Refresh');
  assert.equal(a.find('article'),null);
  await m.click('Confirm dismiss report');
  assert.match(m.root.textContent,/No open reports/);
  assert.doesNotMatch(m.root.textContent,/Fictional post to review/);
  await m.click('Review hidden post');
  assert.match(m.root.textContent,/Fictional post to review/);
  assert.doesNotMatch(m.root.textContent,/Robin|@|cg_a|cg_b/);
  await m.click('Confirm restore post');
  assert.match(m.root.textContent,/No hidden posts/);
  await a.click('Refresh');
  await b.click('Refresh');
  assert.match(a.root.textContent,/Fictional post to review/);
  assert.equal(b.find('article'),null);
});

test('Staff can reach both page 2 lists without resetting the other one',async t=>{
  const f=fixture(t), reporter=await f.login('cg_b'), staff=await f.login(mod,{staff:true});
  for (let i=0;i<21;i++) {
    const id=crypto.randomUUID();
    f.raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example',?)")
      .run(id,'double_page_test_'+i,'Demo '+i);
    await reporter({action:'report',id,reason:'privacy'});
    await staff({action:'hide',id,revision:0,reason:'safety'});
  }
  const m=await user(t,f,mod,true);
  const count=name=>m.find('[aria-label="'+name+'"]').querySelectorAll('article').length;
  const sizes=()=>[count('Open reports'),count('Hidden posts')];
  assert.deepEqual(sizes(),[20,20]);
  await m.click('More reports');
  assert.deepEqual(sizes(),[1,20]);
  await m.click('Older hidden posts');
  assert.deepEqual(sizes(),[1,1]);
  await m.click('Review hidden post');
  assert.match(m.find('[aria-label="Hidden posts"]').textContent,/Demo 0/);
  await m.click('Refresh');
  assert.deepEqual(sizes(),[20,20]);
  f.raw.exec('UPDATE community_wall_moderator SET enabled=0');
  await m.click('Review hidden post');
  assert.equal(m.root.hidden,true);
  assert.equal(m.root.textContent,'');
});

test('review refuses a changed hide, and an old restore button cannot undo a later hide',async t=>{
  const f=fixture(t), author=await f.login(), moderator=await f.login(mod,{staff:true});
  const {id}=await author({action:'post',body:'Practice only',guidelines_accepted:true,request_id:'fictional_recheck_001'});
  const hide=revision=>moderator({action:'hide',reason:'spam',revision,id});
  const restore=revision=>moderator({action:'restore',revision,id});
  await hide(0);
  const view=await user(t,f,mod,true);
  await restore(1);
  await hide(2);
  await view.click('Review hidden post');
  assert.doesNotMatch(view.root.textContent,/Practice only|Confirm restore/);
  assert.match(view.root.textContent,/list changed/);
  await view.click('Review hidden post');
  assert.match(view.root.textContent,/Practice only/);
  await restore(3);
  await hide(4);
  await view.click('Confirm restore post');
  assert.deepEqual((await moderator()).hidden,[{id,revision:5}]);
  assert.equal((await author()).posts.length,0);
  assert.doesNotMatch(view.root.textContent,/Practice only|Confirm restore/);
});

test('a hidden review arriving after logout cannot restore controls or text',async t=>{
  const id=crypto.randomUUID();
  let resolve;
  const pending=new Promise(done=>{resolve=done;});
  const view=screen(t,async ({reviewHidden})=>reviewHidden ? pending :
    {ok:true,proof:'fixed',reports:[],hidden:[{id,revision:1}]},true);
  await view.ui.start();
  view.find('article button').click();
  assert.equal(view.root.getAttribute('aria-busy'),'true');
  view.ui.reset();
  resolve({ok:true,proof:'fixed',review:{id,revision:1,body:'Late text'}});
  await new Promise(done=>setImmediate(done));
  assert.equal(view.root.hidden,true);
  assert.equal(view.root.textContent,'');
});


test('Wall requests keep practice text and session proof off URLs and read headers', async t => {
  for (const staff of [false, true]) {
    const view = screen(t, undefined, staff);
    const calls = [];
    view.win.fetch = async (url, options) => {
      calls.push({url, options});
      if (options.method === 'POST') {
        return Response.json({ok:true, id:'11111111-1111-4111-8111-111111111111'}, {status:201});
      }
      return Response.json({ok:true, proof:'fictional', posts:[], reports:[], hidden:[]});
    };
    await view.ui.start();
    if (!staff) await view.submit('Practice post');
    assert.equal(calls.length, staff ? 1 : 3);
    for (const {url, options} of calls) {
      assert.equal(url, staff ? staffPath : memberPath);
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.mode, 'same-origin');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.referrerPolicy, 'strict-origin');
      if (options.method === 'POST') {
        assert.equal(options.headers['X-Wall-Session'], 'fictional');
        assert.equal(options.headers['Content-Type'], 'application/json');
        assert.equal(JSON.parse(options.body).body, 'Practice post');
        assert.equal(Object.hasOwn(JSON.parse(options.body), 'proof'), false);
      } else {
        assert.equal(options.method, 'GET');
        assert.equal(options.headers['X-Wall-Session'], undefined);
        assert.equal(options.body, undefined);
      }
    }
  }
});

test('an expired sign-in clears the Wall on a write without following a redirect or resending', async t => {
  for (const reply of [
    () => ({type:'opaqueredirect'}),
    () => Response.redirect('https://example.invalid/login'),
    () => new Response('Sign in', {headers:{'Content-Type':'text/html'}}),
    () => Response.json({ok:true, status:200}, {status:403})
  ]) {
    const view = screen(t);
    const methods = [];
    view.win.fetch = async (_, options) => {
      methods.push(options.method);
      return options.method === 'GET' ? Response.json({ok:true, proof:'fictional', posts:[]}) : reply();
    };
    await view.ui.start();
    await view.submit('Fictional private draft');
    assert.deepEqual(methods, ['GET','POST']);
    assert.equal(view.root.hidden, true);
    assert.equal(view.root.childElementCount, 0);
  }
});

test('a misleading successful response preserves the draft and original retry ID', async t => {
  for (const reply of [
    () => Response.json({ok:true, proof:'fictional', posts:[]}),
    () => Response.json({ok:true}),
    () => Response.json({ok:true}, {status:202}),
    () => Response.json({ok:true, id:'invalid'}, {status:201})
  ]) {
    const view = screen(t);
    const ids = [];
    view.win.fetch = async (_, options) => {
      if (options.method === 'GET') return Response.json({ok:true, proof:'fictional', posts:[]});
      ids.push(JSON.parse(options.body).request_id);
      if (ids.length === 1) return reply();
      return Response.json({ok:true, id:'11111111-1111-4111-8111-111111111111'});
    };
    await view.ui.start();
    await view.submit('Fictional retry');
    assert.match(view.root.textContent, /Result unknown/);
    assert.equal(view.find('textarea').value, 'Fictional retry');
    await view.click('Refresh');
    await view.click('Post to community');
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
    assert.equal(view.find('textarea').value, '');
  }
});

test('a saved post with an incomplete reply retries the same request without duplicating the post', async t => {
  const f = fixture(t);
  const member = await user(t, f, 'cg_a');
  const send = member.win.fetch;
  const attempts = [];
  member.win.fetch = async (url, options) => {
    const response = await send(url, options);
    if (options.method !== 'POST') return response;
    const {id} = await response.clone().json();
    attempts.push({request:JSON.parse(options.body).request_id, status:response.status, id});
    return attempts.length === 1 ? Response.json({ok:true}, {status:201}) : response;
  };
  await member.submit('Fictional post with an incomplete reply');
  assert.match(member.find('[role=status]').textContent, /Result unknown/);
  assert.equal(attempts.length, 1);
  assert.equal(member.find('textarea').value, 'Fictional post with an incomplete reply');
  await member.click('Refresh');
  assert.equal(member.root.querySelectorAll('article').length, 1);
  await member.click('Post to community');
  assert.deepEqual(attempts.map(r => r.status), [201, 200]);
  assert.equal(attempts[0].request, attempts[1].request);
  assert.equal(attempts[0].id, attempts[1].id);
  assert.deepEqual(f.raw.prepare('SELECT id FROM community_wall_post').all().map(row => row.id), [attempts[0].id]);
  assert.equal(member.find('textarea').value, '');
  assert.match(member.find('[role=status]').textContent, /Request processed/);
});

test('a report list cannot confirm a Staff dismissal, even when it says the list is empty', async t => {
  const f = fixture(t);
  const author = await user(t, f, 'cg_a');
  await author.submit('Fictional report under review');
  const reporter = await user(t, f, 'cg_b');
  reporter.find('select').value = 'privacy';
  await reporter.click('Confirm report and hide');
  const staff = await user(t, f, mod, true);
  const send = staff.win.fetch;
  const methods = [];
  staff.win.fetch = async (url, options) => {
    methods.push(options.method);
    if (options.method === 'POST') return Response.json({ok:true, reports:[], hidden:[]});
    return send(url, options);
  };
  await staff.click('Confirm dismiss report');
  assert.deepEqual(methods, ['POST']);
  assert.match(staff.find('[role=status]').textContent, /Result unknown/);
  await staff.click('Refresh');
  assert.match(staff.find('article').textContent, /Fictional report under review/);
  staff.win.fetch = send;
  await staff.click('Confirm dismiss report');
  assert.match(staff.root.textContent, /No open reports/);
});

test('Staff can remove an ordinary post without a report only after choosing a reason and confirming', async t => {
  const f = fixture(t), author = await user(t,f,'cg_a');
  await author.submit('Ordinary sample');
  const m = await user(t,f,mod,true);
  assert.doesNotMatch(m.root.textContent,/Ordinary sample/);
  await m.click('Review wall posts');
  assert.match(m.root.textContent,/Ordinary sample/);
  assert.doesNotMatch(m.root.textContent,/Robin|cg_a|@|Dismiss report/);
  await m.click('Confirm remove post');
  const row = () => f.raw.prepare('SELECT body,author_label,removal FROM community_wall_post').get();
  assert.equal(row().body,'Ordinary sample');
  m.find('[aria-label="Remove post reason"]').value = 'guidelines';
  assert.equal(row().removal,null);
  await m.click('Confirm remove post');
  assert.deepEqual({...row()},{body:null,author_label:null,removal:'guidelines'});
  await author.click('Refresh');
  assert.equal(author.find('article'),null);
  assert.match(m.root.textContent,/No open reports/);
});

test('Staff can page to a dismissed post and cannot remove it after another decision or revocation', async t => {
  const f = fixture(t), author = await user(t,f,'cg_a');
  await author.submit('Earlier sample');
  const reporter = await user(t,f,'cg_b');
  reporter.find('select').value = 'privacy';
  await reporter.click('Confirm report and hide');
  const m = await user(t,f,mod,true);
  await m.click('Confirm dismiss report');
  const id = f.raw.prepare('SELECT id FROM community_wall_post').get().id;
  for (let i=0;i<20;i++) {
    f.raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example','Recent')")
      .run(crypto.randomUUID(),'moderation_page_'+i);
  }
  await m.click('Review wall posts');
  assert.doesNotMatch(m.root.textContent,/Earlier sample/);
  await m.click('Older wall posts');
  assert.match(m.root.textContent,/Earlier sample/);
  m.find('select').value = 'safety';
  const staff = await f.login(mod,{staff:true});
  await staff({action:'hide',id,reason:'safety',revision:0});
  await m.click('Confirm remove post');
  assert.match(m.root.textContent,/Review again/);
  await m.click('Review hidden post');
  assert.match(m.root.textContent,/Earlier sample/);
  m.find('[aria-label="Remove post reason"]').value = 'safety';
  f.raw.exec('UPDATE community_wall_moderator SET enabled=0');
  await m.click('Confirm remove post');
  assert.equal(m.root.textContent,'');
  assert.equal(f.raw.prepare('SELECT body FROM community_wall_post WHERE id=?').get(id).body,'Earlier sample');
});

test('member feed, Staff reports and review show the local Central date through daylight saving',async t=>{
  const f = fixture(t), author = await user(t,f,'cg_a');
  await author.submit('January evening');
  const reader = await user(t,f,'cg_b');
  reader.find('select').value='privacy';
  await reader.click('Confirm report and hide');
  f.raw.exec(`UPDATE community_wall_post SET created_at=unixepoch('2027-01-03T00:15:00Z');
    UPDATE community_wall_hide SET reported_at=unixepoch('2027-07-03T00:15:00Z')`);
  await author.click('Refresh');
  const winter = /Jan 2, 2027,? (?:at )?6:15\sPM CST/;
  assert.match(author.root.textContent,winter);
  const staff = await user(t,f,mod,true);
  assert.match(staff.root.textContent,/Jul 2, 2027,? (?:at )?7:15\sPM CDT/);
  await staff.click('Review wall posts');
  assert.match(staff.root.textContent,winter);
});
