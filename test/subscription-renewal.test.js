import test from 'node:test';
import assert from 'node:assert/strict';
import {harness,subscriptionParams} from './helpers.js';
import {qqAdapter,projectToolResult} from '../src/tunnel-adapter.js';
const renew=f=>f.postMcp('tools/call',{name:'renew_qq_subscription',arguments:{}});

test('renewal repeats signed verification and preserves subscription identity, secret and generation',async t=>{
 let challenges=0;
 const f=await harness({sendOverride:(url,options)=>{if(options.purpose==='callback'&&JSON.parse(options.body).type==='verification')challenges++;}});t.after(f.close);
 assert.equal((await f.subscribe()).status,200);const old=f.app.bridge.store.activeSubscription(f.now());
 f.advance(1000);const result=await renew(f);assert.equal(result.status,200);
 const value=result.body.result.structuredContent,current=f.app.bridge.store.activeSubscription(f.now());
 assert.equal(value.renewed,true);assert.equal(challenges,2);
 assert.equal(current.id,old.id);assert.equal(current.generation,old.generation);assert.equal(current.secret,old.secret);assert.equal(current.url,old.url);
 assert.ok(current.expires>old.expires);assert.equal(f.app.bridge.store.get('SELECT count(*) AS n FROM subscriptions').n,1);
 assert.equal(projectToolResult({name:'renew_qq_subscription',arguments:{}},result.body.result,true).same_subscription,true);
});

test('failed renewal challenge leaves the previous live lease unchanged',async t=>{
 let reject=false;const f=await harness({sendOverride:(url,options)=>reject&&options.purpose==='callback'?{status:403,body:Buffer.from('{}')}:undefined});t.after(f.close);
 await f.subscribe();const old=f.app.bridge.store.activeSubscription(f.now());f.advance(1000);reject=true;
 assert.notEqual((await renew(f)).status,200);assert.equal(f.app.bridge.store.activeSubscription(f.now()).expires,old.expires);
});

test('renewal cannot create, revive, rebind or extend a revoked subscription',async t=>{
 for(const mode of ['missing','expired','revoked']){
  const f=await harness();t.after(f.close);
  if(mode!=='missing'){await f.subscribe(subscriptionParams({ttlMs:1000}));const old=f.app.bridge.store.activeSubscription(f.now());if(mode==='revoked')f.app.bridge.store.unsubscribe(old.id);else f.advance(1001);}
  const before=f.requests.length;assert.notEqual((await renew(f)).status,200);assert.equal(f.requests.length,before);
 }
 assert.throws(()=>qqAdapter.validateToolArguments('renew_qq_subscription',{callback_url:'https://other.example.com/'},true));
 assert.throws(()=>qqAdapter.validateToolArguments('renew_qq_subscription',{},false));
});

test('revocation during renewal challenge prevents committing a new lease',async t=>{
 let invalidate=false,f;
 f=await harness({sendOverride:(url,options)=>{if(invalidate&&options.purpose==='callback'){f.app.bridge.store.unsubscribe(f.app.bridge.store.activeSubscription(f.now()).id);options.beforeConnect();}}});t.after(f.close);
 await f.subscribe();const old=f.app.bridge.store.activeSubscription(f.now());f.advance(1000);invalidate=true;
 assert.notEqual((await renew(f)).status,200);assert.equal(f.app.bridge.store.subscription(old.id).active,0);assert.equal(f.app.bridge.store.subscription(old.id).expires,old.expires);
});

test('expiry during renewal challenge cannot revive a subscription generation',async t=>{
 let expire=false,f;
 f=await harness({sendOverride:(url,options)=>{if(expire&&options.purpose==='callback'){f.advance(1500);options.beforeConnect();}}});t.after(f.close);
 await f.subscribe(subscriptionParams({ttlMs:2000}));const old=f.app.bridge.store.activeSubscription(f.now());f.advance(1000);expire=true;
 assert.notEqual((await renew(f)).status,200);const after=f.app.bridge.store.subscription(old.id);assert.equal(after.expires,old.expires);assert.equal(after.generation,old.generation);
});
