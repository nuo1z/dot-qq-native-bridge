import test from 'node:test';
import assert from 'node:assert/strict';
import { PollHealth } from '../poll-health.js';

function fixture() {
  let now=1000000,capacity=true;const data=new Map(),notices=new Map(),logs=[];
  const store={meta:k=>data.get(k),setMeta:(k,v)=>data.set(k,structuredClone(v))};
  const make=()=>new PollHealth({store,clock:()=>now,log:(event,fields)=>logs.push({event,...fields}),
    notify:(id,text)=>{if(!capacity)return false;if(!notices.has(id))notices.set(id,text);return true;}});
  return {make,store,notices,logs,advance:n=>now+=n,capacity:v=>capacity=v};
}
test('readiness requires a fresh successful poll, not just a running process',()=>{
 const f=fixture(),h=f.make();assert.equal(h.status(true).dot_connected,false);
 h.succeeded();assert.equal(h.status(true).dot_connected,true);assert.equal(h.status(false).dot_connected,false);
 f.advance(60001);assert.equal(h.status(true).dot_connected,false);
 h.succeeded();h.failed({code:'provider_unavailable',status:0});assert.equal(h.status(true).dot_connected,false);
 assert.equal(h.status(true).dot_poll_error,'provider_unavailable');
});
test('three-minute outage alerts once across restart and recovery alerts once',()=>{
 const f=fixture();let h=f.make();h.succeeded();h.failed({code:'provider_unavailable'});
 f.advance(179999);h.failed({code:'provider_unavailable'});assert.equal(f.notices.size,0);
 f.advance(1);h=f.make();h.failed({code:'provider_unavailable'});assert.equal(f.notices.size,1);
 h=f.make();f.advance(900000);h.failed({code:'provider_unavailable'});assert.equal(f.notices.size,1);
 h.succeeded();h.succeeded();assert.equal(f.notices.size,2);assert.equal(f.store.meta('poll_outage'),null);
 assert.equal(h.status(true).dot_poll_failures,0);
});
test('short interruption records recovery without notifying owner',()=>{
 const f=fixture(),h=f.make();h.failed(Error('invalid_page'));f.advance(1000);h.succeeded();
 assert.equal(f.notices.size,0);assert.equal(f.logs.at(-1).event,'dot_poll_recovered');
});
test('error diagnostics never expose arbitrary strings or provider bodies',()=>{
 const f=fixture(),h=f.make();h.failed({code:'secret bearer token',message:'private conversation',status:403,body:'secret body'});
 assert.equal(h.status(true).dot_poll_error,'poll_failed');assert.equal(f.logs[0].http_status,403);
 assert.doesNotMatch(JSON.stringify([f.logs,h.status(true)]),/secret|private/);
 f.advance(1000);h.failed({code:'provider_unavailable',status:200});assert.equal(f.logs.length,1);
 f.advance(60000);h.failed({code:'provider_unavailable'});assert.equal(f.logs.length,2);
 assert.equal(f.logs[1].consecutive_failures,3);
});
test('full queue does not lose the pending outage notice',()=>{
 const f=fixture(),h=f.make();h.failed(Error('failure'));f.advance(180000);f.capacity(false);h.failed(Error('failure'));
 assert.equal(f.store.meta('poll_outage').notified,false);f.capacity(true);h.failed(Error('failure'));
 assert.equal(f.notices.size,1);assert.equal(f.store.meta('poll_outage').notified,true);
});

test('recovery waits for queue capacity across a restart and is reported once', () => {
  const f = fixture(); let h = f.make();
  h.failed(Error('failure')); f.advance(180000); h.failed(Error('failure'));
  f.capacity(false); h.succeeded(); h.succeeded();
  assert.equal(h.status(true).dot_connected, true);
  assert.equal(f.notices.size, 1);
  h = f.make(); f.capacity(true); h.succeeded(); h.succeeded();
  assert.deepEqual([...f.notices.keys()], ['offline:1000000', 'recovered:1000000']);
  assert.equal(f.store.meta('poll_outage'), null);
});
