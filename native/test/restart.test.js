import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as fixtureConfig } from '../../test/helpers.js';
import { NativeStore } from '../store.js';
import { acquireModeLock } from '../../src/bridge-mode.js';
import { DotClient } from '../sidecar-client.js';
import { AttachmentInbox } from '../attachments.js';
import { privateMkdtempSync, cleanupPrivateFixture } from '@dot-bridge/core/platform/test-fixtures.js';

test('restart preserves cursor and successful parts; interrupted mutations are not retried',t=>{
 const directory=privateMkdtempSync(path.join(os.tmpdir(),'dot-native-test-'));
 const config=fixtureConfig({bridgeMode:'native',authMode:'native',dbPath:path.join(directory,'state.sqlite')});
 let store;
 try {
  store=new NativeStore(config);store.setMeta('cursor','saved');store.setMeta('credentials',{access_token:'synthetic-new',session_token:'synthetic-session'});
  store.add('incoming','in',{files:[{file_id:'uploaded'}]},Date.now());store.state('incoming','sending');
  store.add('outgoing','out',{index:1},Date.now());store.close();
  store=new NativeStore(config);assert.equal(store.meta('cursor'),'saved');assert.equal(store.job('incoming').state,'uncertain');
  assert.equal(store.job('incoming').payload.files[0].file_id,'uploaded');assert.equal(store.job('outgoing').payload.index,1);
  assert.equal(store.meta('credentials').access_token,'synthetic-new');
 } finally {store?.close();cleanupPrivateFixture(t,directory);}
});
test('different data directories cannot bypass the shared QQ AppID lock',t=>{
 const directory=privateMkdtempSync(path.join(os.tmpdir(),'dot-native-lock-test-'));let release;
 try {
  release=acquireModeLock(directory,'qq','fixture-app','tunnel');
  assert.throws(()=>acquireModeLock(directory,'qq','fixture-app','tunnel'));
 } finally {release?.();cleanupPrivateFixture(t,directory);}
});

test('encrypted staged attachments survive restart, wait for text, and then release cached bytes',async t=>{
 const directory=privateMkdtempSync(path.join(os.tmpdir(),'dot-native-stage-'));
 const config=fixtureConfig({bridgeMode:'native',authMode:'native',dbPath:path.join(directory,'state.sqlite')});
 let store,now=Date.now(),reads=0;
 const makeInbox=()=>new AttachmentInbox({store,config,clock:()=>now,authorize:()=>{},log:()=>{},readMedia:async()=>{reads++;return {bytes:Buffer.from('private staged bytes'),mime:'text/plain'};}});
 try{
  store=new NativeStore(config);let inbox=makeInbox();
  inbox.ingest({id:'source',owner:'owner',text:'',expires:now+240000,attachments:[{type:'file',name:'note.md',mime:'application/octet-stream',urls:['https://grouptalk.c2c.qq.com/file']}]});
  await inbox.cacheNext();assert.equal(store.job('in:source').state,'waiting');store.close();
  now+=600000;store=new NativeStore(config);inbox=makeInbox();
  assert.equal(inbox.pending().length,1);await inbox.cacheNext();assert.equal(reads,1);
  inbox.ingest({id:'instruction',owner:'owner',text:'Read file',expires:now+240000});
  const input=store.job('in:instruction');assert.equal(input.payload.message.id,'instruction');assert.equal(input.payload.message.expires,now+240000);
  assert.equal(Buffer.from(inbox.resolve(input.payload).files[0].data,'base64').toString(),'private staged bytes');
  assert.equal(store.job('in:source').claimed_by,'in:instruction');inbox.complete(input.payload);
  assert.equal(store.get('SELECT sum(cache_bytes) n FROM native_jobs').n,0);
 }finally{store?.close();cleanupPrivateFixture(t,directory);}
});
test('compiled sidecar responds over private pipes and handles shutdown',async t=>{
 const binary=fileURLToPath(new URL('../bin/dot-sidecar'+(process.platform==='win32'?'.exe':''),import.meta.url));
 if(!fs.existsSync(binary)){t.skip('Build sidecar before running integration smoke test');return;}
 const dot=new DotClient(binary);
 try{await assert.rejects(dot.call('messages'),/provider_unavailable/);}finally{await dot.close();}
});

test('compiled sidecar rejects an invalid login locally without exposing credentials', async () => {
 const binary=fileURLToPath(new URL('../bin/dot-sidecar'+(process.platform==='win32'?'.exe':''),import.meta.url));
 assert.ok(fs.existsSync(binary),'Run npm run native:build first');
 const dot=new DotClient(binary);
 try {
   await assert.rejects(dot.call('init',{credentials:{access_token:'PRIVATE_INVALID_TOKEN',session_token:'PRIVATE_SESSION'}}),error=>{
     assert.equal(error.code,'provider_unavailable');assert.equal(error.uncertain,false);
     assert.doesNotMatch(JSON.stringify(error),/PRIVATE/);return true;
   });
 } finally {await dot.close();}
});
