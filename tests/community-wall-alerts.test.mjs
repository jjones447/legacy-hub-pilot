// #174 offline qualification only. Never mount this fixture or use real mail.
// Exercise actual Wall handlers and the existing email serializer. The roster,
// provider, outcomes and attempt ledger are fictional and local to each test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, mod, post} from './helpers/community-wall-fixture.mjs';
import {sendEmail} from '../functions/_lib/email.js';

const lead = 'lead@example.invalid';
const other = 'other@example.invalid';
const roster = [lead, mod, other];
const fixed = {
  subject: 'Community Wall review',
  text: 'Sign in to check the review queue. https://example.invalid/staff/reports',
};

async function simulation(t) {
  const f = fixture(t);
  f.raw.prepare("INSERT INTO staff_member(email,role) VALUES (?,'staff')").run(lead);
  const create = await f.login(), report = await f.login('cg_b');
  const review = await f.login(mod, {staff:true});
  const {id} = await create(post());
  const flag = (reason='crisis') => report({action:'report', id, reason});
  const active = email => f.raw.prepare(
    "SELECT 1 FROM staff_member WHERE email=? AND status='active'").get(email);
  const attempts = [], ledger = new Map();
  // A separately confirmed roster is essential. Login records alone do not
  // identify everyone on staff. A notification is never a moderator grant.
  function plan(reportId, confirmed) {
    assert.ok(Array.isArray(confirmed) && confirmed.length, 'roster missing');
    const recipients = new Set([lead, ...confirmed]);
    for (const email of recipients) {
      assert.ok(/^[a-z]+@example[.]invalid$/.test(email) && active(email), 'unverified recipient');
    }
    for (const email of recipients) {
      const pair = reportId + ':' + email;
      if (!ledger.has(pair)) ledger.set(pair, {
        reportId, email, key:crypto.randomUUID(), state:'ready', tries:0,
      });
    }
  }
  async function attempt(item, outcome=202) {
    if (!['ready','retry'].includes(item.state)) return;
    const open = f.raw.prepare(`SELECT 1 FROM community_wall_hide h
      JOIN community_wall_post p ON h.post_id=p.id
      WHERE h.report_id=? AND h.dismissed_at IS NULL AND p.removed_at IS NULL`).get(item.reportId);
    if (!open || !active(item.email)) { item.state='held'; return; }
    item.state='pending';
    item.tries++;
    // Noncredential test marker. The transport is always a local function.
    const result = await sendEmail({ENVIRONMENT:'preview', PORTAL_PREVIEW_MAIL_ENABLED:'1',
      EMAIL_API_KEY:'invalid-fixture'}, {...fixed,to:item.email,idempotencyKey:item.key},
      async (_url, options) => {
        const {from, reply_to, ...message} = JSON.parse(options.body);
        attempts.push({...message, key:options.headers['Idempotency-Key']});
        if (outcome === 'timeout') throw new Error('synthetic uncertain result');
        return {ok:outcome===202,status:outcome};
      });
    item.state = result.ok ? 'accepted'
      : result.status===429 ? (item.tries<2 ? 'retry' : 'held')
      : 'unknown';
  }
  const run = async outcome => { for (const item of ledger.values()) await attempt(item,outcome); };
  return {f, flag, review, plan, run, attempts, ledger, create, id};
}

for (const reason of ['crisis','privacy','spam','harassment','other']) {
  test(reason+' report reaches every simulated recipient once without exposing details', async t => {
    const s = await simulation(t);
    await s.flag(reason);
    await s.flag(reason);
    const {reports} = await s.review();
    assert.equal(reports.length,1);
    for (let i=0;i<2;i++) {
      s.plan(reports[0].report_id, [...roster, mod]);
      await s.run();
    }
    assert.deepEqual(s.attempts.map(a=>a.to),roster.map(email=>[email]));
    assert.equal(new Set(s.attempts.map(a=>a.key)).size,3);
    for (const {key,to,...message} of s.attempts) {
      assert.deepEqual(message,fixed);
      assert.match(key,/^[0-9a-f-]{36}$/);
    }
    assert.ok([...s.ledger.values()].every(item=>item.state==='accepted'));
    assert.equal((await s.review()).reports.length,1);
    const unprivileged = await s.f.session(lead, {staff:true});
    assert.equal((await unprivileged.call()).status,403);
  });
}

test('missing or unverified roster holds the entire plan',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  for (const list of [null,[],[mod,'missing@example.invalid'],[mod,'invalid']]) {
    assert.throws(()=>s.plan(id,list),/roster|recipient/);
    assert.equal(s.ledger.size,0);
  }
  s.plan(id,[mod,other]);
  assert.equal(s.ledger.size,3);
});

test('unknown result survives repeated planning without blind retry or losing report',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run('timeout');
  s.plan(id,roster);
  await s.run();
  assert.equal(s.attempts.length,3);
  assert.ok([...s.ledger.values()].every(item=>item.state==='unknown'));
  assert.equal((await s.review()).reports.length,1);
});

test('a confirmed retryable refusal can recover without duplicating accepted attempts',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run(429);
  await s.run(202);
  await s.run(202);
  assert.equal(s.attempts.length,6);
  assert.deepEqual(s.attempts.slice(3),s.attempts.slice(0,3));
  assert.ok([...s.ledger.values()].every(item=>item.state==='accepted'));
  assert.equal((await s.review()).reports.length,1);
});

test('ordinary preview has no mail opt-in and never calls the transport', async ()=>{
  let calls=0;
  const result=await sendEmail({ENVIRONMENT:'preview',EMAIL_API_KEY:'invalid-fixture'},
    {...fixed,to:lead}, async ()=>{ calls++; return {ok:true,status:202}; });
  assert.deepEqual(result,{ok:false,status:0});
  assert.equal(calls,0);
});

test('bounded retry keeps the same per-recipient key and checks current status',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run(429);
  s.f.raw.prepare("UPDATE staff_member SET status='deactivated' WHERE email=?").run(other);
  await s.run(429);
  await s.run();
  assert.equal(s.attempts.length,5);
  assert.deepEqual(s.attempts.slice(3),s.attempts.slice(0,2));
  assert.ok([...s.ledger.values()].every(item=>item.state==='held'));
  assert.equal((await s.review()).reports.length,1);
});

for (const action of ['dismiss','delete']) test(action+' before retry stops pending notifications',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run(429);
  if (action==='dismiss') await s.review({action,id});
  else await s.create({action,id:s.id});
  await s.run();
  assert.equal(s.attempts.length,3);
  assert.ok([...s.ledger.values()].every(item=>item.state==='held'));
});

// Offline model only. Keep append-only history intact and use a separately
// seeded in-memory fixture to represent the next run, never a hosted reset.
test('interrupted reset preserves moderation decisions and does not repeat accepted practice alerts',async t=>{
  const s=await simulation(t);
  const db=s.f.raw;
  await s.flag('privacy');
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run();
  assert.equal(s.attempts.length,3);
  assert.equal((await s.review({action:'hide',id:s.id,reason:'safety',revision:0})).status,200);
  const before=await s.review();
  assert.deepEqual(before.hidden,[{id:s.id,revision:1}]);
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM community_wall_hide');
    assert.equal(db.prepare('SELECT count(*) n FROM community_wall_hide').get().n,0);
    assert.throws(()=>db.exec('DELETE FROM community_wall_visibility'),/append only/);
  } finally { db.exec('ROLLBACK'); }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(await s.review(),before);
  s.plan(id,roster);
  await s.run();
  assert.equal(s.attempts.length,3);
  assert.equal((await s.review({action:'restore',id:s.id,revision:1})).status,200);
  assert.equal((await s.review()).reports[0].report_id,id);
  assert.equal((await s.create()).posts[0].id,s.id);
});
test('clean isolated fixture refuses earlier login and starts empty before a new exercise',async t=>{
  const s=await simulation(t);
  await s.flag();
  const [{report_id:id}]=(await s.review()).reports;
  s.plan(id,roster);
  await s.run(429);
  const earlier=await s.f.session('cg_c',{expiry:Date.now()+180000});
  assert.equal((await earlier.call()).status,200);
  const f=fixture(t);
  const stale=await f.session('cg_c',{cookie:earlier.headers.get('Cookie')});
  assert.equal((await stale.call()).status,403);
  const review=await f.login(mod,{staff:true});
  assert.deepEqual((await review()).reports,[]);
  assert.deepEqual((await review()).hidden,[]);
  const author=await f.login();
  assert.deepEqual((await author()).posts,[]);
  const created=await author(post());
  assert.equal(created.status,201);
  assert.notEqual(created.id,s.id);
  assert.equal((await author()).posts.length,1);
  assert.equal(s.attempts.length,3);
});
