import test from 'node:test';
import assert from 'node:assert/strict';
import {config,qqPayload} from '../../test/helpers.js';
import {incomingMessage} from '../../src/qq.js';
import {createMediaReader} from '../../src/qq-media.js';
import {providerUrl,QQ_MEDIA_HOSTS} from '../../src/provider-network.js';

test('real QQ .com.cn attachment origin survives ingestion and bounded media reader',async()=>{
  const now=Date.now();const url='https://multimedia.nt.qq.com.cn/download?key=synthetic';
  const message=incomingMessage(qqPayload(now,{attachments:[{content_type:'image/jpeg',url}]}),config(),now);
  assert.deepEqual(message.attachments[0].urls,[url]);
  let reads=0,authorizations=0;
  const reader=createMediaReader(async(actual,options)=>{
    assert.equal(actual,url);assert.equal(options.method,'GET');assert.equal(options.purpose,'provider');
    assert.equal(providerUrl(actual,options.hosts).hostname,'multimedia.nt.qq.com.cn');
    reads++;return {status:200,body:Buffer.from([255,216,255,224,0,0])};
  });
  const result=await reader(message,0,()=>authorizations++);
  assert.equal(reads,1);assert.equal(result.mime,'image/jpeg');assert.equal(authorizations,2);
  result.bytes.fill(0);
});

test('new QQ origin does not permit HTTP, suffix lookalikes, credentials or redirects',async()=>{
  for(const url of ['http://multimedia.nt.qq.com.cn/file','https://multimedia.nt.qq.com.cn.evil.test/file','https://user@multimedia.nt.qq.com.cn/file','https://127.0.0.1/file']){
    assert.throws(()=>providerUrl(url,QQ_MEDIA_HOSTS));
  }
  const now=Date.now();const message=incomingMessage(qqPayload(now,{attachments:[{content_type:'image/jpeg',url:'https://multimedia.nt.qq.com.cn/file'}]}),config(),now);
  let reads=0;
  const reader=createMediaReader(async()=>{reads++;return {status:302,headers:{location:'https://evil.test/'},body:Buffer.from('redirect')};});
  await assert.rejects(reader(message,0,()=>{}),/unavailable/);assert.equal(reads,1);
});

test('short file kind preserves Markdown filename and uses the real QQ file CDN',async()=>{
  const now=Date.now(), url='https://grouptalk.c2c.qq.com/qqdownload?key=synthetic';
  for(const content_type of ['file',' File ','text/markdown']){
    const message=incomingMessage(qqPayload(now,{content:'',attachments:[{content_type,filename:'notes.md',url}]}),config(),now);
    assert.equal(message.attachments[0].type,'file');assert.equal(message.attachments[0].name,'notes.md');
    const reader=createMediaReader(async(actual,options)=>{
      assert.equal(actual,url);assert.equal(providerUrl(actual,options.hosts).hostname,'grouptalk.c2c.qq.com');
      return {status:200,body:Buffer.from('# Markdown\nactual bytes')};
    });
    const result=await reader(message,0,()=>{});assert.match(result.bytes.toString(),/actual bytes/);result.bytes.fill(0);
  }
  for(const u of ['http://grouptalk.c2c.qq.com/x','https://grouptalk.c2c.qq.com.evil.test/x','https://user@grouptalk.c2c.qq.com/x'])assert.throws(()=>providerUrl(u,QQ_MEDIA_HOSTS));
});

test('short image kind uses actual bytes; unsupported video and malformed MIME remain rejected',async()=>{
  const now=Date.now(), url='https://multimedia.nt.qq.com.cn/file';
  const message=incomingMessage(qqPayload(now,{attachments:[{content_type:'image',url}]}),config(),now);
  const result=await createMediaReader(async()=>({status:200,body:Buffer.from([255,216,255,224])}))(message,0,()=>{});
  assert.equal(result.mime,'image/jpeg');result.bytes.fill(0);
  for(const content_type of ['video','video/mp4','garbage','file\r\nInjected: x'])assert.equal(incomingMessage(qqPayload(now,{attachments:[{content_type,url}]}),config(),now),null);
});
