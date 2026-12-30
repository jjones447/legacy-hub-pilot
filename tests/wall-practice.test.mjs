import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fixture,mod} from './helpers/community-wall-fixture.mjs';
import {practiceSQL} from '../scripts/wall-practice.mjs';

function trial(t) {
  const f = fixture(t);
  f.raw.exec(`UPDATE caregiver SET segment_tags='["qa_test","exclude_reporting"]',
    email=id||'@example.invalid' WHERE id IN ('cg_a','cg_b')`);
  const run = (mode, override={}) => f.raw.prepare(practiceSQL(mode))
    .all({'?1':'cg_a','?2':'cg_a@example.invalid','?3':'cg_b',...override});
  return {...f, run, check:()=>({...run('check')[0]})};
}

test('practice commands emit parameterized SQL only, seed once and respect personal and Staff decisions',async t=>{
  for (const mode of ['check','seed']) {
    assert.equal(execFileSync(process.execPath,['scripts/wall-practice.mjs',mode],{encoding:'utf8'}).trim(),practiceSQL(mode));
  }
  assert.throws(()=>practiceSQL('deploy'));
  const {run,check,login} = trial(t);
  assert.deepEqual(check(),{eligible_pairs:1,reserved_posts:0,visible_practice_posts:0});
  assert.equal(run('seed').length,3);
  assert.equal(run('seed').length,0);
  assert.deepEqual(check(),{eligible_pairs:1,reserved_posts:3,visible_practice_posts:3});
  const reader = await login('cg_a'), writer = await login('cg_b'), staff = await login(mod,{staff:true});
  const posts = (await reader()).posts;
  assert.equal(posts.length,3);
  assert.ok(posts.every(p=>!p.own && p.author_label==='Finch E.' && p.body.startsWith('Practice post:')));
  assert.equal((await reader({action:'hide',id:posts[0].id})).status,200);
  assert.equal((await reader({action:'report',id:posts[1].id,reason:'other'})).status,200);
  assert.equal((await staff()).reports.length,1);
  assert.equal(check().visible_practice_posts,1);
  assert.equal((await staff({action:'hide',id:posts[2].id,reason:'safety',revision:0})).status,200);
  assert.equal(check().visible_practice_posts,0);
  assert.equal((await writer({action:'delete',id:posts[0].id})).status,200);
  assert.equal(run('seed').length,0);
  assert.equal(check().visible_practice_posts,0);
});

test('invalid or ambiguous test identity, missing permission, quota and partial seeds fail closed',t=>{
  const {run,raw,check} = trial(t);
  for (const override of [{'?3':'cg_a'},{'?1':'cg_c'},{'?2':'other@example.invalid'},{'?3':'missing'}]) {
    assert.equal(run('check',override)[0].eligible_pairs,0);
    assert.equal(run('seed',override).length,0);
  }
  for (const change of ["status='inactive'","source='site_form'","sanctuary_member=0",
    "segment_tags='[]'","segment_tags='bad'"]) {
    for (const id of ['cg_a','cg_b']) {
      raw.exec('BEGIN');
      raw.prepare('UPDATE caregiver SET '+change+' WHERE id=?').run(id);
      assert.equal(check().eligible_pairs,0);
      assert.equal(run('seed').length,0);
      raw.exec('ROLLBACK');
    }
  }
  raw.exec("UPDATE caregiver SET email='CG_A@example.invalid' WHERE id='cg_c'");
  assert.equal(run('seed').length,0);
  raw.exec("UPDATE caregiver SET email=NULL WHERE id='cg_c'");
  const extra = raw.prepare("INSERT INTO community_wall_post(id,owner_id,request_id,author_label,body) VALUES(?,'cg_b',?,'Finch E.','Fictional')");
  for (let i=0;i<3;i++) extra.run(crypto.randomUUID(),'unrelated_'+i);
  assert.equal(run('seed').length,0);
  raw.exec('UPDATE community_wall_post SET created_at=1');
  extra.run(crypto.randomUUID(),'wall_trial_174_one');
  assert.equal(run('seed').length,0);
  assert.equal(check().reserved_posts,1);
  assert.equal(check().visible_practice_posts,0);
});

test('matching stored values cannot bypass the controlled inbox format checks', t => {
  const {raw, run} = trial(t);
  const email = 'reader@example.invalid';
  const set = raw.prepare("UPDATE caregiver SET id=?, email=? WHERE id='cg_a'");
  for (const [id, address] of [
    ['bad:id', email], ['x'.repeat(129), email], ['cg_a','a@b'], ['cg_a','a@@b.c'],
    ['cg_a','a@.bc'], ['cg_a','a@bc.'], ['cg_a',' a@b.c'], ['cg_a','a@b.c '],
    ['cg_a','a,@b.c'], ['cg_a','a;@b.c'], ['cg_a','a@b.>'], ['cg_a','a<@b.c'],
    ['cg_a','a\tb@b.c'], ['cg_a','a\u00a0b@b.c'], ['cg_a','x'.repeat(251)+'@b.c'],
  ]) {
    raw.exec('BEGIN');
    set.run(id,address);
    const inputs = {'?1':id,'?2':address};
    assert.equal(run('check',inputs)[0].eligible_pairs,0);
    assert.equal(run('seed',inputs).length,0);
    raw.exec('ROLLBACK');
  }
  const id = 'a_B-'.repeat(32), address = 'X'.repeat(250)+'@b.c';
  set.run(id,address);
  const inputs = {'?1':id,'?2':address.toLowerCase()};
  assert.equal(run('check',inputs)[0].eligible_pairs,1);
  assert.equal(run('seed',inputs).length,3);
});
