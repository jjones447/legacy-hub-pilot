import test from 'node:test';
import assert from 'node:assert/strict';
import {onRequestPost as generic} from '../functions/api/followups.js';
for (const status of ['open','done','dismissed']) {
 test(`generic followup cannot replace dedicated Support status with ${status}`,async()=>{
  let writes=0;
  const env={LEGACY_DB:{prepare(){return {bind(){return {first:async()=>({status:'open',source:'portal_owner_support_request'}),run:async()=>{writes++;}};}};},batch:async()=>{writes++;}}};
  const response=await generic({env,request:new Request('https://test.invalid/api/followups',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:1,status})})});
  assert.equal(response.status,409);assert.equal((await response.json()).error,'use_support_status');assert.equal(writes,0);
 });
}
