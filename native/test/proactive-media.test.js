import test from 'node:test';
import assert from 'node:assert/strict';
import {createQqClient} from '../../src/qq.js';
import {config} from '../../test/helpers.js';

const key='c'.repeat(64),plan={type:'file',name:'morning.md',mimeType:'text/markdown',data:Buffer.from('# morning report').toString('base64')};
function fixture({enabled=true,reject,tokenDelay=0}={}) {
  let now=Date.now();const requests=[];
  const qq=createQqClient(config({outboundEnabled:enabled}),async(url,options)=>{
    options.beforeConnect?.();
    if(url.includes('getAppAccessToken')){now+=tokenDelay;return {status:200,body:Buffer.from('{"access_token":"fixture","expires_in":7200}')};}
    requests.push({url,body:JSON.parse(options.body)});
    if(url.endsWith('/files'))return {status:200,body:Buffer.from('{"file_info":"uploaded-file-info","ttl":3600}')};
    if(reject==='lost')throw new Error('socket closed');
    return reject||{status:200,body:Buffer.from('{"id":"proactive-file-sent"}')};
  },()=>now);
  return {qq,requests,now:()=>now};
}
test('owner file upload and send use actual file API without an invented source message',async()=>{
  const h=fixture(),options={idempotencyKey:key,authorize:()=>{}};
  const uploaded=await h.qq.uploadOwnerMedia(plan,options);
  assert.equal(await h.qq.sendOwnerMedia(uploaded,options),'proactive-file-sent');
  assert.ok(h.requests.every(r=>new URL(r.url).pathname.startsWith('/v2/users/fixture_qq_owner/')));
  assert.deepEqual(h.requests[0].body,{file_type:4,file_name:'morning.md',file_data:plan.data,srv_send_msg:false});
  assert.deepEqual(h.requests[1].body,{msg_type:7,content:' ',media:{file_info:'uploaded-file-info'}});
  for(const r of h.requests)for(const field of ['msg_id','msg_seq','event_id'])assert.equal(r.body[field],undefined);
});
test('owner media stays bound and disabled or revoked operations cannot upload or send',async()=>{
  const h=fixture({enabled:false});
  await assert.rejects(h.qq.uploadOwnerMedia(plan,{idempotencyKey:key,authorize:()=>{}}),/disabled/);
  await assert.rejects(h.qq.sendOwnerMedia({fileInfo:'x',uploadedExpires:h.now()+1000},{idempotencyKey:key,authorize:()=>{}}),/disabled/);
  assert.equal(h.requests.length,0);
  const active=fixture();
  await assert.rejects(active.qq.uploadOwnerMedia(plan,{idempotencyKey:key,authorize:()=>{throw Error('revoked');}}),/revoked/);
  assert.equal(active.requests.length,0);
});
test('uploaded file expiry is rechecked after token acquisition before proactive send',async()=>{
  const h=fixture({tokenDelay:2000});
  await assert.rejects(h.qq.sendOwnerMedia({fileInfo:'x',uploadedExpires:h.now()+1000},{idempotencyKey:key,authorize:()=>{}}),/expired/);
  assert.equal(h.requests.length,0);
});
test('proactive media permission errors and unknown acknowledgements are not automatically retried',async()=>{
  for(const reject of [{status:403,body:Buffer.from('{}')},'lost',{status:200,body:Buffer.from('{}')}]) {
    const h=fixture({reject});
    await assert.rejects(h.qq.sendOwnerMedia({fileInfo:'x',uploadedExpires:h.now()+10000},{idempotencyKey:key,authorize:()=>{}}),e=>reject?.status===403?e.reason==='provider_permission_denied':e.uncertain===true);
    assert.equal(h.requests.length,1);
  }
});
