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
  const check = () => run('disposable-check')[0];
  const insert = overrides => run('disposable-seed',overrides).length;
  // Only the in-memory test clock advances. Hosted SQL uses the database clock.
  const elapse = () => f.raw.exec('UPDATE community_wall_post SET created_at=unixepoch()-3601');
  return {...f,run,check,insert,elapse};
}

test('fixed batches wait for quota, including removed posts, with no partial refill', t=>{
  for (const mode of ['disposable-check','disposable-seed']) {
    assert.equal(execFileSync(process.execPath,['scripts/wall-practice.mjs',mode],{encoding:'utf8'}).trim(),practiceSQL(mode));
  }
  const {raw,run,insert,check,elapse}=trial(t);
  assert.equal(insert(),0);
  assert.equal(run('seed').length,3);
  assert.equal(insert(),0);
  assert.ok(check().wait_seconds>0);
  elapse();
  assert.equal(check().wait_seconds,0);
  for(const args of [{'?3':'cg_a'},{'?2':'wrong@example.invalid'},{'?3':'cg_c'}]) assert.equal(insert(args),0);
  const tombstone=raw.prepare(`INSERT INTO community_wall_post(id,request_id,owner_id,removed_at,removal)
    VALUES(?,?,'cg_b',unixepoch(),'owner')`);
  for(const key of ['a','b','c']) tombstone.run(key,key);
  assert.equal(insert(),0);
  assert.ok(check().wait_seconds>0);
  raw.exec("UPDATE community_wall_post SET created_at=unixepoch()-3601 WHERE id='a'");
  assert.equal(insert(),3);
  assert.equal(check().visible_disposable_posts,3);
  elapse();
  assert.equal(insert(),0);
  raw.exec("DELETE FROM community_wall_post WHERE request_id='wall_check_174_hide'");
  assert.equal(insert(),0);
  assert.equal(check().disposable_posts,2);
});

test('a reserved hide or a conflicting key stops the disposable batch', t=>{
  const {raw,run,insert,elapse}=trial(t);
  run('seed');
  elapse();
  raw.exec(`INSERT INTO community_wall_hide(viewer_id,post_id)
    SELECT 'cg_a',id FROM community_wall_post LIMIT 1`);
  assert.equal(insert(),0);
  raw.exec(`DELETE FROM community_wall_hide;
    INSERT INTO community_wall_post(id,request_id,owner_id,removed_at,removal)
    VALUES('other','wall_check_174_hide','cg_a',unixepoch(),'owner')`);
  assert.equal(insert(),0);
});

test('solo practice exercises non-owner controls and Staff cleanup without using reserved posts',async t=>{
  const {run,insert,check,elapse,login}=trial(t);
  run('seed');
  elapse();
  assert.equal(insert(),3);
  const reader=await login('cg_a'), staff=await login(mod,{staff:true});
  const initial=(await reader()).posts;
  const reserved=initial.filter(p=>p.body.startsWith('Practice post:'));
  assert.equal(reserved.length,3);
  assert.equal(initial.length,6);
  assert.ok(initial.every(p=>!p.own));
  const samples=['Hide for me','Other','Crisis concern'].map(label=>initial.find(p=>p.body.includes(label)).id);
  assert.equal((await reader({action:'hide',id:samples[0]})).status,200);
  assert.equal(check().open_sample_reports,0);
  for(const [i,reason] of ['other','crisis'].entries()) {
    assert.equal((await reader({action:'report',id:samples[i+1],reason})).status,200);
  }
  const reports=(await staff()).reports;
  assert.deepEqual(reports.map(r=>r.reason).sort(),['crisis','other']);
  assert.equal(check().open_sample_reports,2);
  for(const r of reports) {
    assert.equal((await staff({action:'dismiss',id:r.report_id})).status,200);
    if(r===reports[0]) assert.deepEqual((await staff()).reports,[reports[1]]);
  }
  for(const id of samples) {
    for(const cmd of [{action:'hide',reason:'safety',revision:0},{action:'restore',revision:1},
      {action:'remove',reason:'spam',revision:2}]) assert.equal((await staff({...cmd,id})).status,200);
  }
  elapse();
  assert.equal(insert(),0);
  assert.deepEqual((await reader()).posts,reserved);
  assert.deepEqual({...check()},{eligible_pairs:1,reserved_posts:3,visible_practice_posts:3,
    disposable_posts:3,visible_disposable_posts:0,removed_disposable_posts:3,open_sample_reports:0,wait_seconds:0});
});
