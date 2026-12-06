import test from 'node:test';
import assert from 'node:assert/strict';
import { safeDiagnostic, makeStreamDiagnosticLogger } from '../diagnostics.js';
import { PollHealth } from '../poll-health.js';

const valid = {operation:'messages',stage:'response_headers',kind:'deadline_exceeded',elapsed_ms:30000,auth_wait_ms:17000,connection_observed:true,connection_reused:true,connection_idle_ms:3,protocol:'HTTP/2.0',context_state:'none'};

test('whitelist preserves useful timings and discards arbitrary provider details',()=>{
  const value={...valid,url:'https://secret.example/token',headers:{authorization:'secret'},body:'private chat',error:'private stack'};
  assert.deepEqual(safeDiagnostic(value),valid);
  assert.equal(safeDiagnostic({...value,kind:'secret bearer'}),null);
  const clean=safeDiagnostic({...value,elapsed_ms:Infinity,auth_wait_ms:-1,connection_reused:'true',http_status:999,stream_close_code:999});
  for(const key of ['elapsed_ms','auth_wait_ms','connection_reused','http_status','stream_close_code'])assert.equal(key in clean,false);
  assert.doesNotMatch(JSON.stringify(clean),/secret|private/);
});

test('poll failure logs safe detail without changing outage timing or repeating alerts',()=>{
  let now=100000;const values=new Map(),logs=[],notices=[];
  const health=new PollHealth({store:{meta:k=>values.get(k),setMeta:(k,v)=>values.set(k,v)},clock:()=>now,log:(e,f)=>logs.push({event:e,...f}),notify:(...args)=>{notices.push(args);return true;}});
  const error={code:'provider_unavailable',diagnostic:{...valid,body:'private chat'}};
  health.failed(error);assert.deepEqual(logs[0].diagnostic,valid);
  now+=1000;health.failed(error);assert.equal(logs.length,1);
  now+=180000;health.failed(error);health.failed(error);assert.equal(notices.length,1);
  health.succeeded();assert.equal(notices.length,2);assert.equal(health.status(true).dot_connected,true);
  assert.doesNotMatch(JSON.stringify(logs),/private chat/);
});

test('connection rotation is logged even inside the normal failure log interval',()=>{
  const logs=[];
  const health=new PollHealth({store:{meta:()=>null,setMeta:()=>{}},clock:()=>1000,
    log:(event,fields)=>logs.push({event,...fields}),notify:()=>true});
  health.failed({diagnostic:valid});
  health.failed({diagnostic:{...valid,connection_pool_rotated:true}});
  assert.equal(logs.length,2);
  assert.equal(logs[1].diagnostic.connection_pool_rotated,true);
  assert.equal(logs[1].consecutive_failures,2);
});

test('stream diagnostics are sanitized and rate limited independently of polling',()=>{
  let now=100000;const logs=[];const log=makeStreamDiagnosticLogger(v=>logs.push(v),()=>now);
  log({...valid,operation:'stream_endpoint',body:'private'});log(valid);
  now+=59999;log(valid);assert.equal(logs.length,1);
  now+=1;log({...valid,operation:'secret'});assert.equal(logs.length,1);
  log(valid);assert.equal(logs.length,2);assert.equal(logs[0].event,'dot_stream_failed');
  assert.doesNotMatch(JSON.stringify(logs),/private|secret/);
});
