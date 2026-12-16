import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { onRequestGet, onRequestPost } from '../functions/api/portal/[[path]].js';
import { onRequestGet as staffGet, onRequestPost as staffPost } from '../functions/api/staff/[[path]].js';
import { confirmationActor, setVerifiedAccessStaffActor } from '../functions/_lib/agent-confirmation.mjs';
import { readRespiteQaQualification, RESPITE_QA_ORIGIN, RESPITE_QA_SESSION_PATH,
  setRespiteQaActor } from '../functions/_lib/respite-qa-qualification.mjs';
import { insertFixturePending, respiteFixture } from './helpers/respite-fixture.mjs';

function setup(t) {
  const {raw,db,state}=respiteFixture();
  t.after(() => raw.close());
  raw.exec(`UPDATE caregiver SET segment_tags='["qa_test","exclude_reporting"]'`);
  const env = {
    ENVIRONMENT:'preview', LEGACY_DB:db, PORTAL_PROFILE_ENABLED:'1',
    PORTAL_RESPITE_QA_ENABLED:'1', PORTAL_RESPITE_TEST_ENABLED:'1', PORTAL_RESPITE_TEST_ORIGIN:RESPITE_QA_ORIGIN,
    PORTAL_RESPITE_TEST_CAREGIVER_ID:'owner', PORTAL_RESPITE_QA_CONTROL_CAREGIVER_ID:'foreign',
    PORTAL_RESPITE_QA_OWNER_ACCESS_EMAIL:'qa-a@example.invalid', PORTAL_RESPITE_QA_CONTROL_ACCESS_EMAIL:'qa-b@example.invalid',
    PORTAL_RESPITE_TEST_STAFF_EMAIL:'qa-a@example.invalid', PORTAL_TOKEN_SECRET:'synthetic-only-session-key',
    CF_ACCESS_TEAM_DOMAIN:'synthetic-qa.cloudflareaccess.com', CF_ACCESS_AUD:'synthetic-qa-app',
  };
  const actor = (email = 'qa-a@example.invalid', overrides={}) => {
    const data={};
    const payload={email,exp:Math.floor(Date.now()/1000)+90,...overrides};
    setRespiteQaActor(data,payload,readRespiteQaQualification(new URL(RESPITE_QA_ORIGIN),env));
    return data;
  };
  const send = (path, {data,method='GET',from=RESPITE_QA_ORIGIN,headers={}} = {}) => {
    const request=new Request(from+path,{method,headers});
    return (method==='POST' ? onRequestPost : onRequestGet)({request,env,data});
  };
  return {raw,env,actor,send,state};
}

const sameOrigin = {Origin:RESPITE_QA_ORIGIN,'Sec-Fetch-Site':'same-origin'};

test('dedicated session is issued only for a verified QA identity and follows the normal Profile session',async t=>{
  const {send,actor}=setup(t);
  const owner=actor();
  assert.equal((await send(RESPITE_QA_SESSION_PATH)).status,403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{data:{caregiverId:'owner',expiresAtMs:Date.now()+60000}})).status,403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{data:actor('other@example.invalid')})).status,403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{data:actor(undefined,{common_name:'service'})})).status,403);
  const form=await send(RESPITE_QA_SESSION_PATH,{data:owner});
  assert.equal(form.status,200);
  assert.match(await form.text(),/Open the caregiver portal/);
  assert.equal(form.headers.get('set-cookie'),null);
  assert.equal(form.headers.get('referrer-policy'),'strict-origin');
  const start=await send(RESPITE_QA_SESSION_PATH,{data:owner,method:'POST',headers:sameOrigin});
  assert.equal(start.status,303);
  assert.equal(start.headers.get('location'),'/portal');
  assert.match(start.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=Strict/);
  const Cookie=start.headers.get('set-cookie').split(';')[0];
  const profile=await send('/api/portal/me?profile=1',{data:owner,headers:{Cookie}});
  assert.equal(profile.status,200);
  assert.equal((await profile.json()).profile.id,'owner');
  assert.equal((await send('/api/portal/me?profile=1',{data:actor('qa-b@example.invalid'),headers:{Cookie}})).status,403);
  assert.equal((await send('/api/portal/me?profile=1',{data:owner})).status,401);
});

test('origin and fixture fences close before login, mail or cross-owner data access',async t=>{
  const {raw,env,actor,send}=setup(t);
  const owner=actor();
  const calls=[
    {method:'POST',data:owner,headers:{...sameOrigin,Origin:'https://other.example.invalid'}},
    {method:'POST',data:owner,headers:{...sameOrigin,Origin:'null'}},
    {method:'POST',data:owner,headers:{'Sec-Fetch-Site':'same-origin'}},
    {method:'POST',data:owner,headers:{Origin:RESPITE_QA_ORIGIN}},
    {method:'POST',data:owner,headers:sameOrigin,from:'https://legacy-respite-qualification.pages.dev'},
    {method:'POST',data:owner,headers:sameOrigin,from:'https://testhash.legacy-respite-qualification.pages.dev'},
    {method:'POST',data:owner,headers:sameOrigin,from:'https://customer-test.legacy-hub-5qo.pages.dev'},
  ];
  for(const call of calls) assert.equal((await send(RESPITE_QA_SESSION_PATH,call)).status,403);
  assert.equal((await send('/api/portal/login',{method:'POST',data:owner,headers:sameOrigin})).status,403);
  assert.equal((await send('/api/portal/verify',{method:'POST',data:owner,headers:sameOrigin})).status,403);
  raw.exec(`UPDATE caregiver SET segment_tags='["qa_test"]' WHERE id='owner'`);
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{method:'POST',data:owner,headers:sameOrigin})).status,403);
  raw.exec(`UPDATE caregiver SET segment_tags='["qa_test","exclude_reporting"]', email='real@example.com' WHERE id='owner'`);
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{method:'POST',data:owner,headers:sameOrigin})).status,403);
  env.PORTAL_PREVIEW_MAIL_ENABLED='1';
  assert.equal((await send(RESPITE_QA_SESSION_PATH,{method:'POST',data:owner,headers:sameOrigin})).status,403);
});

test('dedicated Staff refuses a fixture whose address changes before reading or during a grant mutation',async t=>{
  const {raw,env,state}=setup(t);
  const staffEmail=env.PORTAL_RESPITE_TEST_STAFF_EMAIL;
  raw.prepare('INSERT INTO staff_member(email) VALUES(?)').run(staffEmail);
  insertFixturePending(raw);
  const data={};
  setVerifiedAccessStaffActor(data,staffEmail,Date.now()+60000);
  const route='/api/staff/respite';
  const staffHeaders={...sameOrigin,'Cf-Access-Jwt-Assertion':'synthetic-staff-proof','Content-Type':'application/json'};
  const initial=await staffGet({request:new Request(RESPITE_QA_ORIGIN+route+'/session',{headers:staffHeaders}),data,env});
  assert.equal(initial.status,200);
  const proof=(await initial.json()).proof;
  const send=(suffix,body)=>{
    const request=new Request(RESPITE_QA_ORIGIN+route+suffix,{
      headers:{...staffHeaders,'X-Respite-Session':proof},
      ...(body ? {method:'POST',body:JSON.stringify(body)} : {}),
    });
    return (body ? staffPost : staffGet)({request,env,data});
  };
  const counts=()=>['respite_staff_eligibility','audit_log'].map(table=>raw.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const changeAddress=email=>raw.prepare("UPDATE caregiver SET email=? WHERE id='owner'").run(email);
  const command={caregiver_id:'owner',revision:0,enabled:true};
  const visible=await send('');
  assert.equal(visible.status,200);
  assert.equal((await visible.json()).requests.length,1);
  const before=counts();
  changeAddress('non-fixture@example.com');
  assert.equal((await send('')).status,403);
  assert.equal((await send('/eligibility')).status,403);
  assert.equal((await send('/eligibility',command)).status,403);
  assert.deepEqual(counts(),before);

  changeAddress('owner@example.invalid');
  state.beforeBatch=()=>changeAddress('non-fixture@example.com');
  assert.equal((await send('/eligibility',command)).status,503);
  assert.deepEqual(counts(),before);
  state.beforeBatch=null;
  changeAddress('owner@example.invalid');
  assert.equal((await send('/eligibility',command)).status,200);
  const afterGrant=counts();
  state.beforeBatch=()=>changeAddress('non-fixture@example.com');
  assert.equal((await send('/eligibility',{...command,revision:1,enabled:false})).status,503);
  assert.deepEqual(counts(),afterGrant);
  assert.equal(raw.prepare('SELECT enabled FROM respite_staff_eligibility').get().enabled,1);
});

test('dedicated middleware fails closed even when Access credentials or opt-in are absent',async t=>{
  const {env}=setup(t);
  const targets=[RESPITE_QA_ORIGIN,
    'https://legacy-respite-qualification.pages.dev','https://testhash.legacy-respite-qualification.pages.dev',
    'https://customer-test.legacy-hub-5qo.pages.dev'];
  for(const origin of targets) {
    const res=await onRequest({request:new Request(origin+'/portal'),env,next:()=>{
      throw new Error('dedicated surface was reached without verified Access');
    }});
    assert.equal(res.status,403);
  }
  env.PORTAL_RESPITE_QA_ENABLED='0';
  const disabled=await onRequest({request:new Request(RESPITE_QA_ORIGIN+'/portal'),env,next:()=>{
    throw new Error('dedicated surface was reached without opt-in');
  }});
  assert.equal(disabled.status,403);
});

// #412: nonprod QA-only pinned Access service tokens for TEST-Staff and TEST-Caregiver-Control.
const STAFF_TOKEN = 'qa-staff-synthetic.access';
const CONTROL_TOKEN = 'qa-control-synthetic.access';
const SERVICE_TEAM = 'synthetic-qa-service.cloudflareaccess.com';
let serviceKeys;
function b64url(bytes) {
  let bin = '';
  for (const x of new Uint8Array(bytes)) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function serviceJwt(claims) {
  serviceKeys ||= await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5', modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]), hash:'SHA-256'}, true, ['sign','verify']);
  const enc = new TextEncoder();
  const h = b64url(enc.encode(JSON.stringify({alg:'RS256', kid:'qa-service-k1', typ:'JWT'})));
  const p = b64url(enc.encode(JSON.stringify({aud:'synthetic-qa-app', iss:`https://${SERVICE_TEAM}`,
    exp:Math.floor(Date.now()/1000)+90, sub:'', ...claims})));
  const s = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', serviceKeys.privateKey, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(s)}`;
}
function serviceSetup(t) {
  const base = setup(t);
  Object.assign(base.env, {CF_ACCESS_TEAM_DOMAIN:SERVICE_TEAM, PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED:'1',
    PORTAL_RESPITE_QA_STAFF_SERVICE_TOKEN_COMMON_NAME:STAFF_TOKEN,
    PORTAL_RESPITE_QA_CONTROL_SERVICE_TOKEN_COMMON_NAME:CONTROL_TOKEN});
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    assert.match(String(url), new RegExp(`^https://${SERVICE_TEAM}/cdn-cgi/access/certs`));
    const jwk = await crypto.subtle.exportKey('jwk', serviceKeys.publicKey);
    return {ok:true, json:async () => ({keys:[{...jwk, kid:'qa-service-k1'}]})};
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const enter = async (path, claims, {origin=RESPITE_QA_ORIGIN, method='GET'} = {}) => {
    const data = {};
    let reached = false;
    const request = new Request(origin+path, {method, headers:{'Cf-Access-Jwt-Assertion':await serviceJwt(claims)}});
    const res = await onRequest({request, env:base.env, data, next:async () => { reached = true; return new Response('ok'); }});
    return {status:res.status, reached, data};
  };
  return {...base, enter};
}
const qualify = env => readRespiteQaQualification(new URL(RESPITE_QA_ORIGIN), env);
const exp = () => Math.floor(Date.now()/1000)+90;

test('pinned QA service tokens map only to TEST-Staff and TEST-Caregiver-Control', async t => {
  const {env} = serviceSetup(t);
  const map = claims => setRespiteQaActor({}, {exp:exp(), ...claims}, qualify(env));
  assert.deepEqual({...map({common_name:STAFF_TOKEN, sub:''}), expiresAtMs:0},
    {email:'qa-a@example.invalid', caregiverId:'owner', expiresAtMs:0, serviceRole:'staff'});
  assert.deepEqual({...map({common_name:CONTROL_TOKEN, sub:''}), expiresAtMs:0},
    {email:'qa-b@example.invalid', caregiverId:'foreign', expiresAtMs:0, serviceRole:'control'});
  assert.deepEqual(Object.keys(map({email:'qa-a@example.invalid'})).sort(), ['caregiverId', 'email', 'expiresAtMs']);
  for (const claims of [{common_name:'unpinned.access', sub:''}, {common_name:STAFF_TOKEN.toUpperCase(), sub:''},
    {common_name:STAFF_TOKEN, sub:'other'}, {common_name:STAFF_TOKEN, sub:7},
    {common_name:STAFF_TOKEN}, {common_name:STAFF_TOKEN, sub:null}, {common_name:CONTROL_TOKEN, sub:undefined},
    {common_name:STAFF_TOKEN, sub:'', email:'qa-a@example.invalid'}, {common_name:STAFF_TOKEN, sub:'', email:''},
    {common_name:CONTROL_TOKEN, sub:'', email:null}, {common_name:STAFF_TOKEN, sub:'', email:undefined},
    {common_name:CONTROL_TOKEN, sub:'', exp:1}, {common_name:STAFF_TOKEN, sub:'', exp:undefined}])
    assert.equal(map(claims), null, JSON.stringify(claims) + ('email' in claims ? ' +email' : ''));
  env.PORTAL_RESPITE_QA_STAFF_SERVICE_TOKEN_SUB = 'staff-sub-1';
  assert.equal(map({common_name:STAFF_TOKEN, sub:''}), null);
  assert.equal(map({common_name:STAFF_TOKEN, sub:'staff-sub-1'}).caregiverId, 'owner');
  assert.equal(map({common_name:CONTROL_TOKEN, sub:'staff-sub-1'}), null);
});

test('service-token mapping is inert unless explicitly enabled and refuses incomplete pins', async t => {
  const {env} = serviceSetup(t);
  const payload = {common_name:STAFF_TOKEN, sub:'', exp:exp()};
  delete env.PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED;
  assert.equal(qualify(env).serviceTokens, null);
  assert.equal(setRespiteQaActor({}, payload, qualify(env)), null);
  assert.equal(setRespiteQaActor({}, {email:'qa-a@example.invalid', exp:exp()}, qualify(env)).caregiverId, 'owner');
  for (const change of [
    {PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED:'0'}, {PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED:'true'},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_TOKEN_COMMON_NAME:undefined},
    {PORTAL_RESPITE_QA_STAFF_SERVICE_TOKEN_COMMON_NAME:''},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_TOKEN_COMMON_NAME:STAFF_TOKEN},
    {PORTAL_RESPITE_QA_STAFF_SERVICE_TOKEN_COMMON_NAME:'bad name'},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_TOKEN_SUB:'bad sub'},
    {LEGACY_PUBLISHER_CLIENT_ID:CONTROL_TOKEN},
    {PORTAL_RESPITE_TEST_STAFF_EMAIL:'qa-b@example.invalid'},
    {ENVIRONMENT:'production'},
  ]) {
    const next = {...env, PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED:'1', ...change};
    for (const [key, value] of Object.entries(change)) if (value === undefined) delete next[key];
    assert.equal(qualify(next), null, JSON.stringify(change));
  }
});

test('middleware admits a pinned staff service token to dedicated Staff and the control token only as caregiver', async t => {
  const {raw, env, enter, send} = serviceSetup(t);
  raw.prepare('INSERT INTO staff_member(email) VALUES(?)').run(env.PORTAL_RESPITE_TEST_STAFF_EMAIL);
  const staff = await enter('/api/staff/respite', {common_name:STAFF_TOKEN});
  assert.deepEqual([staff.status, staff.reached], [200, true]);
  assert.equal(confirmationActor(staff.data), 'qa-a@example.invalid');
  const control = await enter('/api/staff/respite', {common_name:CONTROL_TOKEN});
  assert.deepEqual([control.status, control.reached], [403, false]);
  const session = await enter(RESPITE_QA_SESSION_PATH, {common_name:CONTROL_TOKEN});
  assert.deepEqual([session.status, session.reached], [200, true]);
  const start = await send(RESPITE_QA_SESSION_PATH, {data:session.data, method:'POST', headers:sameOrigin});
  assert.equal(start.status, 303);
  const Cookie = start.headers.get('set-cookie').split(';')[0];
  const me = await send('/api/portal/me?profile=1', {data:session.data, headers:{Cookie}});
  assert.equal((await me.json()).profile.id, 'foreign');
  for (const path of [RESPITE_QA_SESSION_PATH, '/api/portal/me', '/api/portal/respite']) {
    const caregiver = await enter(path, {common_name:STAFF_TOKEN});
    assert.deepEqual([caregiver.status, caregiver.reached], [403, false], path);
  }
  const staffActor = {};
  setRespiteQaActor(staffActor, {common_name:STAFF_TOKEN, sub:'', exp:exp()}, qualify(env));
  assert.equal((await send(RESPITE_QA_SESSION_PATH, {data:staffActor})).status, 403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH, {data:staffActor, method:'POST', headers:sameOrigin})).status, 403);
  for (const claims of [{common_name:'unpinned.access'}, {common_name:STAFF_TOKEN, sub:'x'},
    {common_name:STAFF_TOKEN, sub:undefined}, {common_name:STAFF_TOKEN, sub:null}, {common_name:STAFF_TOKEN, email:''}]) {
    const refused = await enter('/api/staff/respite', claims);
    assert.deepEqual([refused.status, refused.reached], [403, false], JSON.stringify(claims));
  }
  raw.exec(`UPDATE staff_member SET status='deactivated'`);
  const inactive = await enter('/api/staff/respite', {common_name:STAFF_TOKEN});
  assert.deepEqual([inactive.status, inactive.reached], [403, false]);
  delete env.PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED;
  raw.exec(`UPDATE staff_member SET status='active'`);
  const disabled = await enter('/api/staff/respite', {common_name:STAFF_TOKEN});
  assert.deepEqual([disabled.status, disabled.reached], [403, false]);
  env.PORTAL_RESPITE_QA_SERVICE_TOKENS_ENABLED = '1';
  env.ENVIRONMENT = 'production';
  const production = await enter('/api/staff/respite', {common_name:STAFF_TOKEN});
  assert.deepEqual([production.status, production.reached], [403, false]);
});

test('control service token keeps its session to reads, bootstrap and sign-out; Profile save is refused', async t => {
  const {raw, env, send} = serviceSetup(t);
  assert.equal(env.PORTAL_PROFILE_ENABLED, '1');
  const profileRows = () => JSON.stringify(raw.prepare('SELECT * FROM caregiver_profile ORDER BY caregiver_id').all());
  const open = async claims => {
    const data = {};
    setRespiteQaActor(data, {exp:exp(), ...claims}, qualify(env));
    const start = await send(RESPITE_QA_SESSION_PATH, {data, method:'POST', headers:sameOrigin});
    assert.equal(start.status, 303);
    const Cookie = start.headers.get('set-cookie').split(';')[0];
    const me = await send('/api/portal/me?profile=1', {data, headers:{Cookie}});
    assert.equal(me.status, 200);
    const proof = (await me.json()).profile_session;
    const save = () => onRequestPost({env, data, request:new Request(RESPITE_QA_ORIGIN+'/api/portal/profile', {
      method:'POST', headers:{...sameOrigin, Cookie, 'X-Profile-Session':proof, 'Content-Type':'application/json'},
      body:JSON.stringify({revision:0, fields:{contact_requested:'Yes'}})})});
    return {data, Cookie, save};
  };
  const control = await open({common_name:CONTROL_TOKEN, sub:''});
  const before = profileRows();
  const refused = await control.save();
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error, 'forbidden');
  assert.equal(profileRows(), before);
  const logout = await send('/api/portal/logout', {data:control.data, method:'POST', headers:{...sameOrigin, Cookie:control.Cookie}});
  assert.notEqual(logout.status, 403);
  const human = await open({email:'qa-b@example.invalid'});
  const saved = await human.save();
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.notEqual(profileRows(), before);
});
