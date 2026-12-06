import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { onRequestGet, onRequestPost } from '../functions/api/portal/[[path]].js';
import { onRequestGet as staffGet, onRequestPost as staffPost } from '../functions/api/staff/[[path]].js';
import { setVerifiedAccessStaffActor } from '../functions/_lib/agent-confirmation.mjs';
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

async function serviceSetup(t) {
  const {raw, env} = setup(t);
  const staffName = 'fictional-staff.access';
  const controlName = 'fictional-control.access';
  Object.assign(env, {
    CF_ACCESS_TEAM_DOMAIN: `fictional-${crypto.randomUUID()}.cloudflareaccess.com`,
    PORTAL_RESPITE_QA_SERVICE_DB: 'legacy-respite-qualification-db',
    PORTAL_RESPITE_QA_STAFF_SERVICE_COMMON_NAME: staffName,
    PORTAL_RESPITE_QA_CONTROL_SERVICE_COMMON_NAME: controlName,
  });
  raw.prepare("INSERT INTO staff_member(email,last_seen_at) VALUES(?,datetime('now'))").run(env.PORTAL_RESPITE_TEST_STAFF_EMAIL);
  const keys = await crypto.subtle.generateKey({
    name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, true, ['sign', 'verify']);
  const kid = 'fictional-respite-qa-key';
  const publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, `https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
    return Response.json({keys: [{...publicKey, kid}]});
  });
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const assertion = async claims => {
    const payload = {
      type: 'app', sub: '', aud: [env.CF_ACCESS_AUD], iss: `https://${env.CF_ACCESS_TEAM_DOMAIN}`,
      exp: Math.floor(Date.now() / 1000) + 90, ...claims,
    };
    const input = `${encode({alg: 'RS256', kid})}.${encode(payload)}`;
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, Buffer.from(input));
    return `${input}.${Buffer.from(signature).toString('base64url')}`;
  };
  const send = async (path, token, {origin = RESPITE_QA_ORIGIN, runtime = env, method = 'GET', headers = {}, body} = {}) => {
    const data = {};
    const request = new Request(origin + path, {
      method, headers: {'Cf-Access-Jwt-Assertion': token, ...headers},
      ...(body && {body: JSON.stringify(body)}),
    });
    return onRequest({request, env: runtime, data, next: async () => {
      const context = {request, env: runtime, data};
      if (path.startsWith('/api/staff/')) return method === 'POST' ? staffPost(context) : staffGet(context);
      if (path.startsWith('/api/portal/')) return method === 'POST' ? onRequestPost(context) : onRequestGet(context);
      return new Response('synthetic asset');
    }});
  };
  return {raw, env, assertion, send, staffName, controlName};
}

test('signed QA service assertions get separate Staff and control caregiver capabilities', async t => {
  const {raw, env, assertion, send, staffName, controlName} = await serviceSetup(t);
  const staff = await assertion({common_name: staffName});
  const control = await assertion({common_name: controlName});
  const owner = await assertion({email: env.PORTAL_RESPITE_QA_OWNER_ACCESS_EMAIL, sub: 'fictional-human'});
  const staffPath = '/api/staff/respite';
  const staffSession = await send(staffPath + '/session', staff);
  assert.equal(staffSession.status, 200);
  const session = await staffSession.json();
  assert.equal(session.principal, env.PORTAL_RESPITE_TEST_STAFF_EMAIL);
  const grant = (token, body) => send(staffPath + '/eligibility', token, {
    method: 'POST', body, headers: {...sameOrigin, 'Content-Type': 'application/json', 'X-Respite-Session': session.proof},
  });
  assert.equal((await grant(control, {caregiver_id: 'owner', revision: 0, enabled: true})).status, 403);
  assert.equal((await grant(staff, {caregiver_id: 'foreign', revision: 0, enabled: true})).status, 400);
  assert.equal((await grant(staff, {caregiver_id: 'owner', revision: 0, enabled: true})).status, 200);
  assert.equal((await grant(staff, {caregiver_id: 'owner', revision: 1, enabled: false})).status, 200);
  assert.equal(raw.prepare('SELECT enabled FROM respite_staff_eligibility').get().enabled, 0);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM audit_log WHERE action='respite.eligibility.set'").get().n, 2);
  assert.equal((await send('/api/staff/team', staff)).status, 403);
  assert.equal((await send('/staff', control)).status, 403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH, staff)).status, 403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH, control)).status, 200);
  const login = token => send(RESPITE_QA_SESSION_PATH, token, {method: 'POST', headers: sameOrigin});
  const controlSession = await login(control);
  assert.equal(controlSession.status, 303);
  const Cookie = controlSession.headers.get('Set-Cookie').split(';')[0];
  const profile = '/api/portal/me?profile=1';
  const ownProfile = await send(profile, control, {headers: {Cookie}});
  assert.equal(ownProfile.status, 200);
  assert.equal((await ownProfile.json()).profile.id, 'foreign');
  const ownerSession = await login(owner);
  assert.equal(ownerSession.status, 303);
  assert.equal((await send(profile, control, {headers: {Cookie: ownerSession.headers.get('Set-Cookie').split(';')[0]}})).status, 403);
  assert.equal((await send('/api/portal/profile', control, {method: 'POST', headers: {...sameOrigin, Cookie}})).status, 403);
  raw.prepare("UPDATE staff_member SET status='deactivated' WHERE email=?").run(env.PORTAL_RESPITE_TEST_STAFF_EMAIL);
  assert.equal((await send(staffPath + '/session', staff)).status, 403);
});

test('QA service mapping requires exact Access claims, both configured pins, and the active synthetic fixture', async t => {
  const {raw, env, assertion, send, staffName, controlName} = await serviceSetup(t);
  const staff = await assertion({common_name: staffName});
  const path = '/api/staff/respite/session';
  for (const claims of [
    {common_name: 'unpinned.access'}, {common_name: staffName.toUpperCase()},
    {sub: undefined}, {sub: 'fictional-nonempty-sub'}, {type: 'org'}, {type: undefined},
    {email: env.PORTAL_RESPITE_TEST_STAFF_EMAIL}, {exp: 1}, {aud: ['other-fictional-app']},
    {iss: 'https://other-fictional-team.cloudflareaccess.com'},
  ]) {
    const token = await assertion({common_name: staffName, ...claims});
    assert.equal((await send(path, token)).status, 403, JSON.stringify(claims));
  }
  const parts = staff.split('.');
  parts[2] = 'invalid-fixture-signature';
  assert.equal((await send(path, parts.join('.'))).status, 403);
  for (const overrides of [
    {PORTAL_RESPITE_QA_SERVICE_DB: undefined}, {PORTAL_RESPITE_QA_SERVICE_DB: 'legacy-hub-db-staging'},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_COMMON_NAME: undefined},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_COMMON_NAME: staffName},
    {PORTAL_RESPITE_QA_CONTROL_SERVICE_COMMON_NAME: '*'},
    {PORTAL_RESPITE_QA_STAFF_SERVICE_COMMON_NAME: controlName},
    {LEGACY_DB: {prepare() { throw new Error('synthetic wrong binding schema'); }}},
    {ENVIRONMENT: 'production'}, {PORTAL_RESPITE_QA_ENABLED: '0'}, {PORTAL_RESPITE_TEST_ORIGIN: 'https://other.invalid'},
  ]) {
    assert.equal((await send(path, staff, {runtime: {...env, ...overrides}})).status, 403, JSON.stringify(overrides));
  }
  for (const origin of ['http://qa.legacy-respite-qualification.pages.dev',
    'https://legacy-respite-qualification.pages.dev', 'https://other.legacy-respite-qualification.pages.dev']) {
    assert.equal((await send(path, staff, {origin})).status, 403);
  }
  const production = {...env, ENVIRONMENT: 'production', PORTAL_RESPITE_QA_ENABLED: '0', PORTAL_RESPITE_TEST_ENABLED: '0'};
  assert.equal((await send('/staff', staff, {origin: 'https://caregiversanctuary.org', runtime: production})).status, 403);
  assert.equal((await send('/portal', staff, {origin: 'https://caregiversanctuary.org', runtime: production})).status, 200);
  const human = await assertion({email: env.PORTAL_RESPITE_TEST_STAFF_EMAIL, sub: 'fictional-human'});
  assert.equal((await send('/staff', human, {origin: 'https://caregiversanctuary.org', runtime: production})).status, 200);
  raw.exec("UPDATE caregiver SET segment_tags='[\"qa_test\"]' WHERE id='foreign'");
  assert.equal((await send(path, staff)).status, 403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH, await assertion({common_name: controlName}))).status, 403);
  assert.equal((await send(RESPITE_QA_SESSION_PATH, human)).status, 200);
});
