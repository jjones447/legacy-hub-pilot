// #174 L30 — real Wall request handlers against isolated synthetic SQLite.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readSupportRequestBody} from '../functions/_lib/portal-support-request-http.mjs';
import {fixture, memberPath, mod, post} from './helpers/community-wall-fixture.mjs';

const wrongTypes = [true, false, 0, 1, 1.5, null, [], {}, ['text']];
const invalid = {status:400, ok:false, error:'invalid_request'};
const changes = f => f.raw.prepare('SELECT total_changes() AS n').get().n;

test('Wall IDs, report IDs and cursors never coerce JSON scalars or arrays', async t=>{
  const f=fixture(t);
  const author=await f.login(), viewer=await f.login('cg_b'), staff=await f.login(mod,{staff:true});
  const {id}=await author(post());
  const before=changes(f);
  for(const bad of [...wrongTypes, '1','true','1.5',[id],id+' ']){
    assert.deepEqual(await viewer({action:'report',id:bad,reason:'privacy'}),invalid);
    assert.deepEqual(await author({action:'delete',id:bad}),invalid);
    assert.deepEqual(await staff({action:'dismiss',id:bad}),invalid);
    assert.deepEqual(await staff({action:'remove',id:bad,reason:'spam',revision:0}),invalid);
  }
  for(const cursor of ['true','1','1.0','1.5','null','%20'+id]){
    assert.equal((await viewer(undefined,{path:memberPath+'?before='+cursor})).status,400);
  }
  assert.equal(changes(f),before);
});

test('Wall post fields and acceptance require exact JSON types',async t=>{
  const f=fixture(t), send=await f.login(), before=changes(f);
  for(const bad of [...wrongTypes,[post().request_id]]){
    assert.deepEqual(await send({...post(),request_id:bad}),invalid);
    assert.deepEqual(await send({...post(),body:bad}),invalid);
  }
  for(const accepted of [1,0,1.5,'true','1',[true],{},false,null]){
    assert.deepEqual(await send({...post(),guidelines_accepted:accepted}),invalid);
  }
  assert.equal(changes(f),before);
});

test('Wall moderation rejects boolean, decimal, rounded and noncanonical revision tokens',async t=>{
  const f=fixture(t), author=await f.login(), staff=await f.login(mod,{staff:true});
  const {id}=await author(post());
  const cmd={action:'hide',id,reason:'spam',revision:0};
  const before=changes(f);
  for(const token of ['true','false','null','"0"','[0]','{}','-1','0.5','9007199254740992',
    '0.0','1.0','0e0','1.00000000000000001','-0','1e-400']){
    const raw=JSON.stringify(cmd).replace(/"revision":0/,'"revision":'+token);
    assert.deepEqual(await staff(cmd,{raw}),invalid,token);
    const removal = {...cmd,action:'remove'};
    assert.deepEqual(await staff(removal,{raw:raw.replace('"hide"','"remove"')}),invalid,token);
  }
  assert.equal(changes(f),before);
  assert.deepEqual(await staff({action:'remove',id,reason:'spam'}),invalid);
  assert.equal(changes(f),before);
  assert.equal((await staff(cmd)).status,200);
  assert.deepEqual((await staff()).hidden,[{id,revision:1}]);
  assert.equal((await staff({action:'restore',id,revision:1})).status,200);
  assert.deepEqual((await staff()).hidden,[]);
});

test('Wall rejects whitespace and formatting-only posts while preserving meaningful Unicode',async t=>{
  const f=fixture(t), send=await f.login(), before=changes(f);
  for(const body of ['', ' \t\r\n', '\u00a0\u3000','\u0085','\u200b', '\u2060\u200d \ufeff']){
    assert.deepEqual(await send({...post(),body}),invalid);
  }
  assert.equal(changes(f),before);
  const body='Café 👩‍👧';
  assert.equal((await send({...post(),body})).status,201);
  assert.equal((await send()).posts[0].body,body);
});

test('Wall enforces 2,000 code points and 8,192 wire bytes independently',async t=>{
  const f=fixture(t), send=await f.login(), before=changes(f);
  const body='🙂'.repeat(2000);
  const cmd={...post(),body};
  const json=JSON.stringify(cmd);
  const limit=json+' '.repeat(8192-Buffer.byteLength(json));
  assert.equal(Buffer.byteLength(limit),8192);
  assert.deepEqual(await send({...cmd,body:body+'a'}),invalid);
  assert.deepEqual(await send(cmd,{raw:limit+' ',headers:{'Content-Length':'1'}}),invalid);
  assert.equal(changes(f),before);
  assert.equal((await send(cmd,{raw:limit})).status,201);
  assert.equal((await send()).posts[0].body,body);
});

test('Wall refuses oversized or malformed declared lengths and encoded bodies',async t=>{
  const f=fixture(t), send=await f.login(), before=changes(f);
  for(const headers of [{'Content-Length':'8193'},{'Content-Length':'1.5'},
    {'Content-Length':'true'},{'Content-Encoding':'gzip'}]){
    assert.deepEqual(await send(post(),{headers}),invalid);
  }
  assert.equal(changes(f),before);
});

test('shared decoder keeps ordinary numeric payloads and cancels oversized split streams',async()=>{
  const wire=new TextEncoder().encode('{"revision":1.5,"other":true}');
  let cancelled=false;
  const stream=()=>({body:new ReadableStream({
    start(c){ c.enqueue(wire.subarray(0,5)); c.enqueue(wire.subarray(5)); c.enqueue(new Uint8Array(1)); },
    cancel(){cancelled=true;},
  })});
  assert.equal(await readSupportRequestBody(stream(),wire.length),null);
  assert.equal(cancelled,true);
  const ordinary={body:new ReadableStream({start(c){
    c.enqueue(wire.subarray(0,4)); c.enqueue(wire.subarray(4)); c.close();
  }})};
  assert.deepEqual(await readSupportRequestBody(ordinary,wire.length),{revision:1.5,other:true});
});
