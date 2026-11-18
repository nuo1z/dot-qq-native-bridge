import test from 'node:test';
import assert from 'node:assert/strict';
import {createQqClient} from '../../src/qq.js';
import {config} from '../../test/helpers.js';

test('native configured Markdown uses msg_type 2 for passive and proactive text',async()=>{
  const sent=[],now=Date.now();
  const qq=createQqClient(config({outboundEnabled:true,replyFormat:'markdown'}),async(url,options)=>{
    if(url.includes('getAppAccessToken'))return {status:200,body:Buffer.from('{"access_token":"fixture","expires_in":7200}')};
    sent.push(JSON.parse(options.body));return {status:200,body:Buffer.from('{"id":"sent"}')};
  },()=>now);
  await qq.sendReply({id:'owner-message',owner:'fixture_qq_owner',expires:now+10000},'## Heading\n**bold**',{msgSeq:2});
  assert.deepEqual(sent[0],{msg_type:2,markdown:{content:'## Heading\n**bold**'},msg_id:'owner-message',msg_seq:2});
  await qq.sendOwnerMessage({text:'**notification**',idempotencyKey:'a'.repeat(64),authorize:()=>{}});
  assert.deepEqual(sent[1],{msg_type:2,markdown:{content:'**notification**'}});
  await qq.sendReply({id:'owner-message',owner:'fixture_qq_owner',expires:now+10000},'plain',{format:'plain'});
  assert.equal(sent[2].msg_type,0);assert.equal(sent[2].content,'plain');
});

test('Markdown rejection exposes only numeric diagnostics and does not retry ambiguous sends',async()=>{
  let mutations=0;
  const qq=createQqClient(config({replyFormat:'markdown'}),async(url)=>{
    if(url.includes('getAppAccessToken'))return {status:200,body:Buffer.from('{"access_token":"fixture","expires_in":7200}')};
    mutations++;return {status:400,body:Buffer.from('{"code":123,"message":"private-provider-text"}')};
  });
  await assert.rejects(qq.sendReply({id:'m',owner:'fixture_qq_owner',expires:Date.now()+10000},'**bold**'),e=>{
    assert.deepEqual(e.data,{http_status:400,qq_code:123});assert.ok(!JSON.stringify(e).includes('private-provider-text'));return true;
  });
  assert.equal(mutations,1);
});
