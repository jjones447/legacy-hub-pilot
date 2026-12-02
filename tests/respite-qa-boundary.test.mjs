import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/_middleware.js';
import { onRequestGet, onRequestPost } from '../functions/api/portal/[[path]].js';
import { readRespiteQaQualification, RESPITE_QA_ORIGIN, RESPITE_QA_SESSION_PATH,
  setRespiteQaActor } from '../functions/_lib/respite-qa-qualification.mjs';
import { respiteFixture } from './helpers/respite-fixture.mjs';

function setup(t) {
  const {raw,db}=respiteFixture();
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
  return {raw,env,actor,send};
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
