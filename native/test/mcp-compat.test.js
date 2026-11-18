import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../../test/helpers.js';
import { startMcpCompatibility } from '../mcp-compat.js';

test('compatibility listener uses original port/store and never creates a second gateway',async()=>{
 const cfg=config({qqTransport:'gateway'});let attached,listened=0,closed=0;
 const gateway={status:()=>({connected:true})};
 const runtime=await startMcpCompatibility(cfg,{gateway,send:async()=>{},appFactory:(actual,options)=>{
  assert.equal(actual,cfg);assert.equal(options.worker,true);assert.equal(options.approvedLive,true);
  return {bridge:{store:{get:()=>({n:0})}},attachGateway:g=>attached=g,listen:async()=>listened++,close:async()=>closed++};
 }});
 assert.equal(attached,gateway);assert.equal(listened,1);await runtime.close();assert.equal(closed,1);
});
test('compatibility refuses a live old event backlog and closes without listening',async()=>{
 let closed=0;
 await assert.rejects(startMcpCompatibility(config({qqTransport:'gateway'}),{send:async()=>{},appFactory:()=>({
  bridge:{store:{get:()=>({n:1})}},listen:()=>assert.fail('must not listen'),close:async()=>closed++
 })}),/must_drain/);assert.equal(closed,1);
});
test('real authenticated MCP app remains available with a native gateway attached',async()=>{
 const cfg=config({qqTransport:'gateway',port:0});
 const gateway={status:()=>({connected:true}),stop:async()=>{}};
 const runtime=await startMcpCompatibility(cfg,{gateway,send:async()=>{throw Error('no external requests expected');}});
 try{
  assert.equal(runtime.app.bridge.config,cfg);
  assert.equal(runtime.app.bridge.gatewayConnected(),true);
  assert.ok(runtime.app.server.address().port>0);
  assert.equal(runtime.app.bridge.store.get('SELECT count(*) n FROM jobs').n,0);
 }finally{await runtime.close();}
});

test('native readiness follows real dot polling independently of the retired event subscription',async()=>{
 const cfg=config({qqTransport:'gateway',port:0});let healthy=false;
 const runtime=await startMcpCompatibility(cfg,{gateway:{status:()=>({connected:true}),stop:async()=>{}},
   send:async()=>{throw Error('unexpected network');},nativeStatus:()=>({dot_connected:healthy,dot_last_poll_at:null,dot_poll_failures:healthy?0:3,dot_poll_error:healthy?null:'provider_unavailable'})});
 try {
  const url=`http://127.0.0.1:${runtime.app.server.address().port}/readyz`;
  let response=await fetch(url);assert.equal(response.status,503);let body=await response.json();
  assert.equal(body.gateway_connected,true);assert.equal(body.dot_connected,false);
  healthy=true;response=await fetch(url);assert.equal(response.status,200);body=await response.json();
  assert.equal(body.mcp_subscription_active,false);assert.equal(body.dot_connected,true);
 } finally {await runtime.close();}
});
