// #174 L29. Real member and Staff handlers, synthetic identities, memory-only SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, mod, post, memberPath} from './helpers/community-wall-fixture.mjs';

const staffPath = '/api/staff/community-wall';
const ok = {status:200, ok:true};
const hide = (id, revision=0) => ({action:'hide', id, reason:'safety', revision});
const restore = (id, revision=1) => ({action:'restore', id, revision});
const flag = (id, reason='privacy') => ({action:'report', id, reason});
const visible = async (call, id) => (await call()).posts.some(row => row.id === id);

async function setup(t) {
  const f = fixture(t);
  f.raw.exec("UPDATE caregiver SET email='reporter@example.invalid',first_name='Finchmarker' WHERE id='cg_b'");
  const author = await f.login(), reporter = await f.login('cg_b'), bystander = await f.login('cg_c');
  const staff = await f.login(mod, {staff:true});
  const {id, status} = await author(post());
  assert.equal(status,201);
  return {...f, author, reporter, bystander, staff, id};
}

test('Staff hide is global, restore respects personal hides and report hides',async t=>{
  const {author,reporter,bystander,staff,id} = await setup(t);
  await reporter(flag(id));
  await bystander({action:'hide',id});
  assert.equal(await visible(author,id),true);
  assert.deepEqual(await staff(hide(id)),ok);
  assert.equal(await visible(author,id),false);
  const queue = await staff();
  assert.equal(queue.reports.length,1);
  assert.deepEqual(queue.hidden,[{id,revision:1}]);
  assert.deepEqual(await staff(restore(id)),ok);
  assert.deepEqual((await staff()).hidden,[]);
  assert.equal(await visible(author,id),true);
  assert.equal(await visible(reporter,id),false);
  assert.equal(await visible(bystander,id),false);
  assert.equal((await staff()).reports[0].report_id, queue.reports[0].report_id);
});

test('Staff can restore a hidden post without an open report',async t=>{
  const {author,reporter,bystander,staff,id} = await setup(t);
  assert.deepEqual(await staff(hide(id)),ok);
  for (const user of [author,reporter,bystander]) assert.equal(await visible(user,id),false);
  assert.deepEqual(await reporter(flag(id)),ok);
  assert.deepEqual((await staff()).reports,[]);
  assert.deepEqual(await staff(restore(id)),ok);
  for (const user of [author,reporter,bystander]) assert.equal(await visible(user,id),true);
});

test('stale moderation retries cannot undo a newer decision, including a lost receipt',async t=>{
  const {raw,state,staff,id,bystander} = await setup(t);
  state.loseAck=true;
  assert.equal((await staff(hide(id))).status,503);
  state.loseAck=false;
  for (const cmd of [hide(id),restore(id),hide(id),hide(id,2),restore(id)]) {
    assert.deepEqual(await staff(cmd),ok);
  }
  assert.equal(await visible(bystander,id),false);
  assert.deepEqual((await staff()).hidden,[{id,revision:3}]);
  const history=raw.prepare('SELECT revision, action, moderator FROM community_wall_visibility ORDER BY revision').all();
  assert.deepEqual(history.map(r=>[r.revision,r.action,r.moderator]),[[1,'hide',mod],[2,'restore',mod],[3,'hide',mod]]);
});

for(const removal of ['author','moderator']) test(removal+' deletion cannot be reversed by Staff restore',async t=>{
  const {raw,author,staff,id,bystander} = await setup(t);
  assert.deepEqual(await staff(hide(id)),ok);
  if(removal==='author') assert.deepEqual(await author({action:'delete',id}),ok);
  else assert.deepEqual(await staff({action:'remove',id,reason:'spam',revision:1}),ok);
  assert.deepEqual(await staff(restore(id)),await staff(restore(crypto.randomUUID())));
  assert.equal(await visible(bystander,id),false);
  assert.deepEqual((await staff()).hidden,[]);
  const row=raw.prepare('SELECT body,author_label,removed_at FROM community_wall_post').get();
  assert.ok(row.removed_at && row.body===null && row.author_label===null);
});

test('restoration never makes an inactive author visible',async t=>{
  const {raw,staff,id,bystander} = await setup(t);
  assert.deepEqual(await staff(hide(id)),ok);
  raw.exec("UPDATE caregiver SET status='inactive' WHERE id='cg_a'");
  await staff(restore(id));
  assert.equal(await visible(bystander,id),false);
});

test('a member, an ordinary admin and a revoked moderator cannot change global visibility',async t=>{
  const {session,raw,author,staff,id,state,bystander} = await setup(t);
  const admin=await session('other@example.invalid',{staff:true});
  assert.equal((await admin.call()).status,403);
  for (const cmd of [hide(id),restore(id)]) assert.equal((await author(cmd)).status,400);
  assert.equal((await author(undefined,{path:staffPath})).status,404);
  assert.equal(await visible(bystander,id),true);
  assert.deepEqual(await staff(hide(id)),ok);
  state.beforeBatch=()=>raw.exec('UPDATE community_wall_moderator SET enabled=0');
  assert.equal((await staff(restore(id))).status,403);
  state.beforeBatch=null;
  assert.equal(await visible(bystander,id),false);
});

test('invalid or unscoped Staff changes are refused before a write',async t=>{
  const {staff,id,bystander} = await setup(t);
  for (const cmd of [{action:'hide',id},{action:'restore',id},hide(id,-1),hide(id,1.5),
    restore(id,'1'),restore(id,2**53),{...hide(id),reason:'arbitrary'},
    {...restore(id),viewer_id:'cg_b'},{...hide(id),moderator:mod}]) {
    assert.equal((await staff(cmd)).status,400);
  }
  assert.equal((await staff(hide(id),{headers:{'X-Wall-Session':null}})).status,403);
  assert.equal(await visible(bystander,id),true);
});

test('report retries preserve the original report, including after dismissal',async t=>{
  const {staff,reporter,bystander,id,state,raw}=await setup(t);
  await reporter({action:'hide',id});
  state.loseAck=true;
  assert.equal((await reporter(flag(id))).status,503);
  state.loseAck=false;
  const [first]=(await staff()).reports;
  for(const reason of ['other','crisis','spam']) assert.deepEqual(await reporter(flag(id,reason)),ok);
  assert.deepEqual((await staff()).reports,[first]);
  assert.equal(first.reason,'privacy');
  await staff({action:'dismiss',id:first.report_id});
  await reporter(flag(id));
  assert.deepEqual((await staff()).reports,[]);
  await bystander(flag(id));
  const second=(await staff()).reports;
  assert.equal(second.length,1);
  assert.notEqual(second[0].report_id,first.report_id);
  assert.equal(raw.prepare('SELECT count(*) n FROM community_wall_hide WHERE report_id IS NOT NULL').get().n,2);
});

test('author and other member see identical feeds before and after reporting',async t=>{
  const {staff,reporter,author,bystander,id}=await setup(t);
  const original=[await author(),await bystander()];
  assert.deepEqual(await reporter(flag(id)),ok);
  const [report]=(await staff()).reports;
  assert.ok(report.report_id);
  const exposed = new RegExp('cg_b|Finchmarker|reporter@example|viewer_id|reported_at|report_id|privacy|'+report.report_id,'i');
  for(const [i,user] of [author,bystander].entries()){
    const feed=await user();
    assert.deepEqual(feed,original[i]);
    assert.deepEqual(Object.keys(feed.posts[0]).sort(),['author_label','body','created_at','id','own']);
    for(const reply of [feed,await user(undefined,{path:memberPath+'?before='+id}),
      await user({action:'dismiss',id:report.report_id}),await user(undefined,{path:staffPath})]){
      assert.doesNotMatch(JSON.stringify(reply),exposed);
    }
  }
  assert.doesNotMatch(JSON.stringify(report),/cg_b|Finchmarker|reporter@example|viewer_id/i);
  assert.deepEqual(await reporter(flag(crypto.randomUUID())),ok);
  assert.equal((await reporter({...flag(id),viewer_id:'cg_c'})).status,400);
});

test('two reporters stay independent after hide, dismissal and restore',async t=>{
  const {author,reporter,bystander,staff,id}=await setup(t);
  await reporter(flag(id,'crisis'));
  await bystander(flag(id,'spam'));
  const original=(await staff()).reports;
  assert.equal(original.length,2);
  assert.equal(new Set(original.map(row=>row.report_id)).size,2);
  assert.deepEqual(await staff(hide(id)),ok);
  for(const item of original) assert.deepEqual(await staff({action:'dismiss',id:item.report_id}),ok);
  const held=await staff();
  assert.deepEqual(held.reports,[]);
  assert.deepEqual(held.hidden,[{id,revision:1}]);
  await staff(restore(id));
  assert.equal(await visible(author,id),true);
  for(const viewer of [reporter,bystander]){
    assert.equal(await visible(viewer,id),false);
    await viewer(flag(id,'other'));
  }
  assert.deepEqual((await staff()).reports,[]);
  assert.doesNotMatch(JSON.stringify(await author()),/cg_b|cg_c|Finchmarker|reporter@example|crisis|spam|report_id/);
});

test('losing a moderator grant blocks an already signed-in admin',async t=>{
  const {raw,login,staff,id,author}=await setup(t);
  raw.exec("INSERT INTO community_wall_moderator(email,enabled) VALUES('other@example.invalid',1)");
  const admin=await login('other@example.invalid',{staff:true});
  await staff(hide(id));
  raw.exec("UPDATE staff_member SET status='deactivated' WHERE email='other@example.invalid'");
  raw.exec("UPDATE staff_member SET status='active' WHERE email='other@example.invalid'");
  assert.equal((await admin(restore(id))).status,403);
  assert.equal((await admin()).status,403);
  assert.equal(await visible(author,id),false);
  assert.deepEqual((await staff()).hidden,[{id,revision:1}]);
});

test('repeated actions at a current version cannot append duplicate decisions',async t=>{
  const {raw,staff,id}=await setup(t);
  for(const cmd of [restore(id,0),hide(id),hide(id,1),restore(id),restore(id,2)]){
    assert.deepEqual(await staff(cmd),ok);
  }
  assert.equal(raw.prepare('SELECT count(*) n FROM community_wall_visibility').get().n,2);
  assert.deepEqual((await staff()).hidden,[]);
});

test('hidden and restored posts do not expose moderation history on later pages',async t=>{
  const {author,bystander,staff,id}=await setup(t);
  const cursor=(await author(post(2))).id;
  const page=()=>bystander(undefined,{path:memberPath+'?before='+cursor});
  const before=await page();
  assert.equal(before.posts[0].id,id);
  await staff(hide(id));
  assert.deepEqual((await page()).posts,[]);
  await staff(restore(id));
  assert.deepEqual(await page(),before);
});

// P48. Storage invariants in a fresh candidate schema, separate from access checks.
test('a visibility history starts with hide and cannot skip or repeat decisions',async t=>{
  const {raw,staff,id,author}=await setup(t);
  const add=raw.prepare('INSERT INTO community_wall_visibility(post_id,revision,action,reason,moderator) VALUES(?,?,?,?,?)');
  assert.throws(()=>add.run(id,1,'restore',null,mod));
  assert.throws(()=>add.run(id,3,'hide','spam',mod));
  await staff(hide(id));
  assert.throws(()=>add.run(id,2,'hide','spam',mod));
  assert.throws(()=>add.run(id,3,'restore',null,mod));
  assert.equal(await visible(author,id),false);
  await staff(restore(id));
  assert.throws(()=>add.run(id,3,'restore',null,mod));
  assert.equal(await visible(author,id),true);
  assert.deepEqual(raw.prepare('SELECT action FROM community_wall_visibility ORDER BY revision').all()
    .map(row=>row.action),['hide','restore']);
});

test('history cannot be rewritten, removed or replaced even without recursive triggers',async t=>{
  const {raw,staff,id,bystander}=await setup(t);
  await staff(hide(id));
  const records=()=>raw.prepare('SELECT * FROM community_wall_visibility').all();
  const before=records();
  for(const recursive of [0,1]){
    raw.exec('PRAGMA recursive_triggers='+recursive);
    for(const statement of [
      "UPDATE community_wall_visibility SET reason='spam'",
      'DELETE FROM community_wall_visibility',
      "INSERT OR REPLACE INTO community_wall_visibility SELECT post_id,revision,action,'spam',moderator,decided_at FROM community_wall_visibility",
      "UPDATE OR REPLACE community_wall_visibility SET revision=2",
    ]){
      assert.throws(()=>raw.exec(statement),/visibility/);
      assert.deepEqual(records(),before);
    }
  }
  assert.equal(await visible(bystander,id),false);
  await staff(restore(id));
  assert.equal(await visible(bystander,id),true);
});

test('Staff can find every hidden post after the cursor post is restored or deleted',async t=>{
  const {raw,staff,id,author}=await setup(t);
  const ids=[id];
  for(let i=1;i<=40;i++){
    const next=crypto.randomUUID();
    raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example','Synthetic')").run(next,'fixture_request_extra_'+i);
    ids.push(next);
  }
  for(const key of ids) await staff(hide(key));
  const page=before=>staff(undefined,{path:staffPath+'?before='+before});
  const first=await staff();
  assert.equal(first.hidden.length,20);
  assert.equal(first.before,first.hidden.at(-1).id);
  await staff(restore(first.before));
  const second=await page(first.before);
  assert.equal(second.hidden.length,20);
  assert.equal(second.before,second.hidden.at(-1).id);
  await author({action:'delete',id:second.before});
  const last=await page(second.before);
  assert.equal(last.before,null);
  assert.deepEqual([...first.hidden,...second.hidden,...last.hidden],
    ids.reverse().map(id=>({id,revision:1})));
  for(const result of [first,second,last]){
    assert.deepEqual(result.reports,[]);
    assert.doesNotMatch(JSON.stringify(result),/cg_a|Synthetic|moderator@|viewer_id|report_id/);
  }
});

test('Staff paging validates the UUID and rechecks current grants on every read',async t=>{
  const {raw,staff,id,state}=await setup(t);
  await staff(hide(id));
  const path=staffPath+'?before='+id;
  for(const bad of ['true','1.5','1',id+'&before='+id,id+'&all=1']){
    assert.equal((await staff(undefined,{path:staffPath+'?before='+bad})).status,400);
  }
  assert.equal((await staff(restore(id),{path})).status,400);
  assert.deepEqual((await staff(undefined,{path:staffPath+'?before='+crypto.randomUUID()})).hidden,[]);
  state.beforeBatch=()=>raw.exec('UPDATE community_wall_moderator SET enabled=0');
  const blocked=await staff(undefined,{path});
  assert.equal(blocked.status,403);
  assert.equal(blocked.hidden,undefined);
  assert.equal(blocked.before,undefined);
});

test('removal rechecks visibility inside the write and returns a neutral conflict', async t => {
  const {raw,state,staff,id} = await setup(t);
  const remove = {action:'remove',id,reason:'spam',revision:0};
  const conflict = {status:409,ok:false,error:'review_required'};
  const record = () => raw.prepare('SELECT * FROM community_wall_post WHERE id=?').get(id);
  const original = record();
  state.beforeBatch = () => {
    state.beforeBatch = null;
    raw.prepare(`INSERT INTO community_wall_visibility(post_id,revision,action,reason,moderator)
      VALUES (?,1,'hide','safety',?)`).run(id, mod);
  };
  assert.deepEqual(await staff(remove), conflict);
  assert.deepEqual(record(), original);
  assert.deepEqual(await staff({...remove,id:crypto.randomUUID()}), conflict);
  assert.deepEqual(await staff({...remove,revision:2}), conflict);
  assert.deepEqual(record(), original);
  assert.deepEqual((await staff()).hidden,[{id,revision:1}]);
});

test('a lost removal receipt cannot replace the original reason on retry', async t => {
  const {raw,state,staff,id} = await setup(t);
  const remove = {action:'remove',id,reason:'safety',revision:0};
  state.loseAck = true;
  assert.equal((await staff(remove)).status,503);
  state.loseAck = false;
  const record = () => raw.prepare('SELECT * FROM community_wall_post WHERE id=?').get(id);
  const removed = record();
  assert.equal(removed.removal, 'safety');
  assert.equal(removed.body, null);
  assert.equal(removed.author_label, null);
  assert.deepEqual(await staff({...remove,reason:'spam'}), {status:409,ok:false,error:'review_required'});
  assert.deepEqual(record(), removed);
});

test('Staff pages tied reports past dismissed and removed boundaries independently of hidden posts', async t => {
  const {raw,staff,author,reporter} = await setup(t);
  const ids = [];
  for (let i=0; i<41; i++) {
    const id = crypto.randomUUID();
    raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example',?)")
      .run(id, 'queue_fixture_request_'+i, 'Practice '+i);
    await reporter(flag(id));
    await staff(hide(id));
    ids.push(id);
  }
  raw.exec('UPDATE community_wall_hide SET reported_at=123456');
  const ordered = raw.prepare('SELECT report_id FROM community_wall_hide ORDER BY report_id').all().map(r=>r.report_id);
  const first = await staff();
  assert.equal(first.reports.length,20);
  assert.equal(first.afterReport,ordered[19]);
  await staff({action:'dismiss',id:first.afterReport});
  const next = await staff(undefined,{path:staffPath+'?afterReport='+first.afterReport});
  assert.deepEqual(next.hidden,first.hidden);
  assert.equal(next.afterReport,ordered[39]);
  await author({action:'delete',id:next.reports.at(-1).id});
  const last = await staff(undefined,{path:staffPath+'?before='+first.before+'&afterReport='+next.afterReport});
  assert.equal(last.afterReport,null);
  assert.deepEqual([...first.reports,...next.reports,...last.reports].map(r=>r.report_id),ordered);
  assert.equal(last.hidden[0].id,ids[20] === next.reports.at(-1).id ? ids[19] : ids[20]);
  assert.doesNotMatch(JSON.stringify(last),/reporter@|viewer_id|cg_b|moderator@/);
});

test('hidden review checks the current moderator and never shows removed or restored content', async t => {
  const {raw,state,id,staff,author} = await setup(t);
  const path = staffPath+'?reviewHidden='+id;
  const review = () => staff(undefined,{path});
  assert.equal((await review()).review,null);
  await staff(hide(id));
  const item=(await review()).review;
  assert.deepEqual(Object.keys(item).sort(),['body','id','revision']);
  assert.equal(item.revision,1);
  assert.equal(item.id,id);
  await staff(restore(id));
  assert.equal((await review()).review,null);
  await staff(hide(id,2));
  await author({action:'delete',id});
  assert.equal((await review()).review,null);
  for(const key of ['reviewHidden','afterReport']){
    const query='?'+key+'='+id;
    assert.equal((await author(undefined,{path:memberPath+query})).status,400);
    for(const bad of [query+'&'+key+'='+id,query+'&all=1','?'+key+'=x',query+'&before='+id]){
      assert.equal((await staff(undefined,{path:staffPath+bad})).status,400);
    }
    assert.equal((await staff(hide(id),{path:staffPath+query})).status,400);
  }
  state.beforeBatch=()=>raw.exec('UPDATE community_wall_moderator SET enabled=0');
  assert.equal((await review()).status,403);
  assert.equal((await staff(undefined,{path:staffPath+'?afterReport='+id})).status,403);
});

test('Staff review pages include dismissed posts, omit hidden and removed posts, and survive boundary removal', async t => {
  const {raw,staff,id,author,reporter,state} = await setup(t);
  await reporter(flag(id));
  await staff({action:'dismiss', id:(await staff()).reports[0].report_id});
  const ids = [id];
  for (let i = 0; i < 42; i++) {
    const key = crypto.randomUUID();
    raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example','Fictional')")
      .run(key, 'review_boundary_'+i);
    ids.push(key);
  }
  await staff(hide(ids.pop()));
  await author({action:'delete', id:ids.pop()});
  const page = before => staff(undefined, {path:staffPath+'?reviewPosts=1'+(before ? '&before='+before : '')});
  const first = await page();
  assert.equal(first.status, 200);
  assert.equal(first.posts.length, 20);
  assert.equal(first.before, first.posts.at(-1).id);
  await author({action:'delete', id:first.before});
  const second = await page(first.before), third = await page(second.before);
  const rows = [...first.posts,...second.posts,...third.posts];
  assert.deepEqual(rows.map(row => row.id), ids.reverse());
  assert.equal(third.before, null);
  for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ['body','created_at','id','revision']);
  assert.equal((await staff()).posts, undefined);
  state.beforeBatch = () => raw.exec('UPDATE community_wall_moderator SET enabled=0');
  const denied = await page();
  assert.equal(denied.status, 403);
  assert.equal(denied.posts, undefined);
});

test('reviewPosts is an explicit Staff-only read with one optional boundary', async t => {
  const {staff,author,id} = await setup(t);
  assert.equal((await author(undefined,{path:memberPath+'?reviewPosts=1'})).status,400);
  assert.equal((await staff(hide(id),{path:staffPath+'?reviewPosts=1'})).status,400);
  for (const query of ['reviewPosts=0','reviewPosts=1&reviewPosts=1','reviewPosts=1&before=bad',
    'reviewPosts=1&reviewHidden='+id,'reviewPosts=1&afterReport='+id]) {
    assert.equal((await staff(undefined,{path:staffPath+'?'+query})).status,400);
  }
});

test('removing unreported and dismissed posts across pages preserves unrelated reports and private content', async t => {
  const {raw,staff,id,author,reporter,bystander} = await setup(t);
  raw.exec("CREATE TABLE private_journal_entry(body TEXT); INSERT INTO private_journal_entry VALUES('Private marker')");
  await reporter(flag(id));
  const [{report_id}] = (await staff()).reports;
  await staff({action:'dismiss',id:report_id});
  assert.deepEqual({...raw.prepare('SELECT dismissed_by, dismissed_at IS NOT NULL AS recorded FROM community_wall_hide WHERE report_id=?').get(report_id)},
    {dismissed_by:mod,recorded:1});
  const {id:open} = await author(post(2));
  await reporter(flag(open,'crisis'));
  const pending = (await staff()).reports;
  assert.equal(pending.length,1);
  for (let i=0;i<19;i++) {
    raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_a',?,'Example','Fictional')")
      .run(crypto.randomUUID(),'disposition_case_'+i);
  }
  const {id:ordinary} = await reporter(post(3));
  await bystander({action:'hide',id:ordinary});
  const page = before => staff(undefined,{path:staffPath+'?reviewPosts=1'+(before ? '&before='+before : '')});
  const first = await page(), next = await page(first.before);
  assert.equal(first.posts[0].id,ordinary);
  assert.deepEqual(next.posts.map(p=>p.id),[open,id]);
  assert.doesNotMatch(JSON.stringify([first,next,pending]),/Private marker|Finchmarker|cg_b/);
  for (const row of [first.posts[0],next.posts[1]]) {
    const remove = {action:'remove',id:row.id,revision:row.revision,reason:'guidelines'};
    assert.equal((await staff(remove)).status,200);
    assert.equal((await staff(remove)).status,409);
    assert.deepEqual((await staff()).reports,pending);
    const fresh = await page();
    assert.equal(fresh.posts.length,20);
    assert.equal(Boolean(fresh.before),row.id===ordinary);
    assert.equal(await visible(author,row.id),false);
  }
  const final = await page();
  assert.equal(final.before,null);
  assert.ok(final.posts.every(p=>p.id!==id && p.id!==ordinary));
});
