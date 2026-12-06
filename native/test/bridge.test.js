import test from 'node:test';
import assert from 'node:assert/strict';
import { config as fixtureConfig, qqPayload } from '../../test/helpers.js';
import { NativeStore, requestId } from '../store.js';
import { NativeBridge, NativeGateway } from '../bridge.js';

function harness(t, options = {}) {
  let now = Date.parse('2026-11-11T12:00:00Z');
  const config = fixtureConfig({ bridgeMode: 'native', authMode: 'native', queueLimit: 100, ...options });
  const store = new NativeStore(config); t.after(() => store.close());
  const identity = { account:'account',room:'room',dot:'dot',owner:'human',account_user:'human2',dot_member:'robot',baseline:'baseline',linked_at:new Date(now-1000).toISOString() };
  store.bind(identity);
  const calls = [], replies = [], messages = [], logs = [];
  const dot = { async call(op, args) {
    calls.push({ op, args });
    if (op === 'send') {
      const m = { id: 'remote-' + calls.length, request_id: args.request_id, account_user_id:'human', created_at:new Date(now).toISOString(), content:{text:args.text} };
      messages.push(m); return m;
    }
    if (op === 'messages') return {items:messages};
    if (op === 'upload') return {file_id:'uploaded-file'};
    if (op === 'download') return {name:'report.pdf',mime:'application/pdf',data:Buffer.from('%PDF-1.7 fixture').toString('base64')};
    throw new Error('unexpected operation');
  }};
  const qq = {
    async sendReply(message,text,opts) { replies.push({kind:'text',message,text,...opts});return 'qq-sent'; },
    async sendStream(message,text,opts) {replies.push({kind:'stream',message,text,...opts});return 'qq-stream';},
    async sendOwnerMessage(args) {replies.push({kind:'proactive',...args});return 'qq-proactive';},
    async uploadOwnerMedia(plan,opts) {replies.push({kind:'owner-upload',plan,...opts});return {fileInfo:'qq-owner-file',uploadedExpires:now+60000};},
    async sendOwnerMedia(plan,opts) {replies.push({kind:'owner-media',plan,...opts});return 'qq-owner-media';},
    async uploadMedia(message,plan) {replies.push({kind:'upload',plan});return {fileInfo:'qq-file',uploadedExpires:now+60000};},
    async sendMedia(message,plan,opts) {replies.push({kind:'media',message,plan,...opts});return 'qq-media';}
  };
  const bridge = new NativeBridge({config,store,dot,qq,clock:()=>now,report:e=>logs.push(e),readMedia:async()=>({bytes:Buffer.from('%PDF fixture'),mime:'application/pdf'})});
  bridge.connected = true;
  return {bridge,store,dot,qq,calls,replies,messages,logs,identity,now:()=>now,advance:n=>now+=n,
    receive:(overrides={})=>bridge.acceptQq(qqPayload(now,overrides)),
    answer:(content={text:'answer'},extra={})=>messages.push({id:'answer-'+messages.length,account_user_id:'robot',created_at:new Date(now+1).toISOString(),content,...extra})};
}
test('owner-only text roundtrip bypasses subscription and deduplicates both legs',async t=>{
  const h=harness(t);h.receive();h.receive();await h.bridge.tick();
  h.answer();await h.bridge.tick();await h.bridge.tick();
  assert.equal(h.calls.filter(x=>x.op==='send').length,1);assert.equal(h.replies.length,1);assert.equal(h.replies[0].text,'answer');
  assert.equal(h.store.get('SELECT count(*) n FROM subscriptions').n,0);
  assert.throws(()=>h.receive({id:'stranger',author:{user_openid:'stranger'}}),/allowlisted/);
  assert.ok(!JSON.stringify(h.logs).includes('2 + 2'));
});
test('QQ attachment uploads before message; dot attachment downloads and replies as file',async t=>{
  const h=harness(t);h.receive({content:'Read PDF',attachments:[{content_type:'application/pdf',filename:'x.pdf',url:'https://multimedia.nt.qq.com.cn/file'}]});
  await h.bridge.tick();assert.deepEqual(h.calls.slice(0,2).map(c=>c.op),['upload','send']);
  assert.deepEqual(h.calls[1].args.attachments,[{type:'file',file_id:'uploaded-file'}]);
  h.answer({text:'done',attachments:[{type:'file',file_id:'file-output'}]});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['text','upload','media']);
  assert.equal(h.replies[2].msgSeq,2);assert.equal(h.replies[1].plan.type,'file');
});

test('attachment-only native messages omit synthetic markers but preserve real captions',async t=>{
  for (const [i,content] of [undefined,'','   ','Please describe it','[图片]'].entries()) {
    const h=harness(t);
    h.receive({id:'caption-'+i,content,attachments:[{content_type:'image/jpeg',url:'https://multimedia.nt.qq.com.cn/file'}]});
    await h.bridge.tick();
    const sent=h.calls.find(c=>c.op==='send')?.args;
    if(content?.trim()) {
      assert.equal(sent.text,content);assert.deepEqual(sent.attachments,[{type:'file',file_id:'uploaded-file'}]);
    }else{
      assert.equal(sent,undefined);assert.equal(h.store.job('in:caption-'+i).payload.message.text,'');
      assert.equal(h.store.job('in:caption-'+i).state,'waiting');
    }
  }
});
test('send preflight timeout retries the admitted QQ message with its original request ID after passive expiry', async t => {
  const h=harness(t), original=h.dot.call, requests=[];
  h.dot.call=async(op,args)=>{
    if(op==='send'){
      requests.push(args.request_id);
      if(requests.length===1)throw Object.assign(Error('provider_unavailable'),{
        code:'provider_unavailable',uncertain:true,diagnostic:{operation:'room_verify',kind:'deadline_exceeded'}
      });
    }
    return original(op,args);
  };
  h.receive();await h.bridge.tick();
  assert.equal(h.store.job('in:fixture-message-1').state,'pending');
  h.advance(3600000);await h.bridge.tick();
  assert.equal(h.store.job('in:fixture-message-1').state,'sent');
  assert.deepEqual(requests,[requestId('fixture-message-1'),requestId('fixture-message-1')]);
  assert.equal(h.messages.filter(m=>m.account_user_id==='human').length,1);
});
test('timeout awaiting the message POST acknowledgement stays uncertain',async t=>{
  const h=harness(t),original=h.dot.call;let posts=0;
  h.dot.call=async(op,args)=>{
    if(op!=='send')return original(op,args);
    posts++;
    throw Object.assign(Error('provider_unavailable'),{code:'provider_unavailable',uncertain:true,
      diagnostic:{operation:'send',kind:'deadline_exceeded'}});
  };
  h.receive();await h.bridge.tick();h.advance(3600000);await h.bridge.tick();
  assert.equal(h.store.job('in:fixture-message-1').state,'uncertain');assert.equal(posts,1);
});
test('send acknowledgement loss is reconciled from native request ID without resending',async t=>{
  const h=harness(t);const original=h.dot.call;
  h.dot.call=async(op,args)=>{const result=await original(op,args);if(op==='send')throw Object.assign(new Error('lost'),{uncertain:true});return result;};
  h.receive();await h.bridge.tick();assert.equal(h.store.job('in:fixture-message-1').state,'sent');
  await h.bridge.tick();assert.equal(h.calls.filter(x=>x.op==='send').length,1);
});
test('QQ ambiguous sends are retained without automatic duplicate retry',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();
  let count=0;h.qq.sendReply=async()=>{count++;throw Object.assign(new Error('unknown'),{uncertain:true});};
  h.answer();await h.bridge.tick();await h.bridge.tick();assert.equal(count,1);
  assert.equal(h.store.counts().find(r=>r.direction==='out').state,'uncertain');
});
test('completed parts are not resent after a later download fails',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();let failed=false;const original=h.dot.call;
  h.dot.call=async(op,args)=>{if(op==='download'&&!failed){failed=true;throw new Error('temporary');}return original(op,args);};
  h.answer({text:'caption',attachments:[{type:'file',file_id:'pdf'}]});await h.bridge.tick();
  h.advance(2000);await h.bridge.tick();assert.equal(h.replies.filter(r=>r.kind==='text').length,1);assert.equal(h.replies.filter(r=>r.kind==='media').length,1);
});
test('web-origin conversation does not steal a QQ passive reply',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();
  h.messages.push({id:'web',account_user_id:'human',created_at:new Date(h.now()+1).toISOString(),content:{text:'private web message'}});
  h.answer({text:'web answer'},{created_at:new Date(h.now()+2).toISOString()});await h.bridge.tick();assert.equal(h.replies.length,0);
});
test('opt-in unsolicited text and media use real proactive sends without passive context',async t=>{
  const h=harness(t,{forwardUnsolicited:true});h.answer();await h.bridge.tick();assert.equal(h.replies[0].kind,'proactive');
  h.answer({attachments:[{type:'file',file_id:'p'}]});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['proactive','owner-upload','owner-media']);
  assert.equal(h.replies[2].message,undefined);assert.equal(h.replies[2].msgSeq,undefined);
  assert.equal(h.store.get('SELECT count(*) n FROM native_sequences').n,0);
  assert.equal(h.store.counts().find(r=>r.direction==='out'&&r.state==='sent').count,2);
});

test('morning report resumes only its missing attachment after the old reply context expired',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();h.advance(8*60*60*1000);
  const context=h.store.job('in:fixture-message-1').payload.message;
  h.store.add('out:morning','out',{context,index:1,message:{content:{text:'Already delivered',attachments:[{type:'file',file_id:'morning-md'}]}}},h.now());
  await h.bridge.tick();await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['owner-upload','owner-media']);
  assert.equal(h.store.job('out:morning').state,'sent');assert.equal(h.store.job('out:morning').payload.index,2);
});

test('proactive file acknowledgement loss keeps the part uncertain without automatic resend',async t=>{
  const h=harness(t,{forwardUnsolicited:true});let sends=0;
  h.qq.sendOwnerMedia=async()=>{sends++;throw Object.assign(new Error('lost acknowledgement'),{uncertain:true});};
  h.answer({attachments:[{type:'file',file_id:'report'}]});await h.bridge.tick();await h.bridge.tick();
  assert.equal(sends,1);assert.equal(h.store.get("SELECT count(*) n FROM native_jobs WHERE direction='out' AND state='uncertain'").n,1);
});

test('a reply context expiring during dot download switches to proactive media',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();const original=h.dot.call;
  h.dot.call=async(op,args)=>{if(op==='download')h.advance(300000);return original(op,args);};
  h.answer({attachments:[{type:'file',file_id:'slow-file'}]});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['owner-upload','owner-media']);
});
test('backlog pagination drains more than 32 messages without fixed reply settling',async t=>{
  const h=harness(t,{forwardUnsolicited:true});let calls=0;
  h.dot.call=async(op,args)=>{assert.equal(op,'messages');calls++;return calls===1?{items:Array.from({length:32},(_,i)=>({id:'b'+i,account_user_id:'robot',created_at:new Date(h.now()+i).toISOString(),content:{text:'v'+i}})),next_cursor:'next'}:{items:[{id:'last',account_user_id:'robot',created_at:new Date(h.now()+40).toISOString(),content:{text:'end'}}]};};
  await h.bridge.tick();assert.equal(calls,2);assert.equal(h.store.get("SELECT count(*) n FROM native_jobs WHERE direction='out'").n,33);assert.equal(h.replies.length,1);
});
test('queue and checkpoint changes roll back together on capacity failure',t=>{
  const h=harness(t,{queueLimit:1});h.receive();
  const token='lease';h.store.acquireGatewayLease(token,h.now());
  assert.throws(()=>h.bridge.acceptQq(qqPayload(h.now(),{id:'second'}),'replay',{sessionId:'session',lastSeq:2,leaseToken:token}),/queue full/);
  assert.equal(h.store.gatewaySession(),null);
});
test('identity pins reject another account or dot',t=>{const h=harness(t);assert.throws(()=>h.store.bind({...h.identity,room:'other'}),/identity_changed/);});
test('payloads and signed media URLs are encrypted at rest',t=>{
  const h=harness(t);h.receive({content:'private marker',attachments:[{content_type:'application/pdf',url:'https://multimedia.nt.qq.com.cn/private-signed'}]});
  const raw=h.store.get('SELECT payload FROM native_jobs').payload;assert.ok(!raw.includes('private'));assert.equal(h.store.job('in:fixture-message-1').payload.message.text,'private marker');
});

test('attachment diagnostics disclose only origin metadata, never signed URLs or filenames',t=>{
  const h=harness(t);
  h.receive({attachments:[{content_type:'image/jpeg',filename:'private-name.jpg',url:'http://gchat.qpic.cn/private-path?key=secret-marker'}]});
  const event=h.logs.find(e=>e.event==='qq_attachment_source');
  assert.equal(event.host,'gchat.qpic.cn');assert.equal(event.protocol,'http:');
  assert.equal(event.approved_urls,0);
  assert.ok(!JSON.stringify(h.logs).includes('secret-marker'));assert.ok(!JSON.stringify(h.logs).includes('private-'));
});
test('native readiness replaces only the gateway subscription gate',t=>{
  const h=harness(t);const gateway=new NativeGateway({...h.bridge,config:{...h.bridge.config,qqTransport:'gateway'}});
  assert.equal(gateway.allowed(),true);gateway.bridge.connected=false;assert.equal(gateway.allowed(),false);
});
test('stable request IDs are UUID shaped and distinct per QQ message',()=>{
  assert.equal(requestId('x'),requestId('x'));assert.notEqual(requestId('x'),requestId('y'));assert.match(requestId('x'),/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('native filename-only caption becomes one QQ attachment without dropping explanations',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();
  const attachment={type:'file',file_id:'file-output',file:{name:'report.pdf'}};
  h.answer({text:'report.pdf',attachments:[attachment]});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['upload','media']);assert.equal(h.replies[1].msgSeq,1);
  assert.deepEqual(h.bridge.parts({content:{text:'`report.pdf`',attachments:[attachment]}}),[{file:'file-output'}]);
  for(const text of ['Report: report.pdf','different.pdf','report.pdf\nPlease review it.']) {
    assert.equal(h.bridge.parts({content:{text,attachments:[attachment]}})[0].text,text);
  }
  assert.equal(h.bridge.parts({content:{text:'report.pdf',attachments:[{type:'file',file_id:'file-output'}]}})[0].text,'report.pdf');
});

test('multiple attachment messages wait, then merge with text under its fresh QQ reply context',async t=>{
  const h=harness(t);let downloads=0;
  h.bridge.attachments.readMedia=async()=>{downloads++;return {bytes:Buffer.from('private file bytes'),mime:'text/plain'};};
  const attachment={content_type:'file',filename:'notes.md',url:'https://grouptalk.c2c.qq.com/signed'};
  h.receive({id:'f1',content:'',attachments:[attachment]});h.receive({id:'f1',content:'',attachments:[attachment]});
  await h.bridge.tick();assert.equal(h.calls.some(c=>c.op==='upload'||c.op==='send'),false);
  h.advance(1000);h.receive({id:'f2',content:'',attachments:[attachment]});await h.bridge.tick();
  assert.equal(h.calls.some(c=>c.op==='upload'||c.op==='send'),false);assert.equal(downloads,2);
  h.advance(10*60*1000);h.receive({id:'instruction',content:'Compare these files'});await h.bridge.tick();
  const sent=h.calls.filter(c=>c.op==='send');assert.equal(sent.length,1);assert.equal(sent[0].args.text,'Compare these files');
  assert.equal(sent[0].args.attachments.length,2);assert.equal(downloads,2);
  assert.equal(h.store.get('SELECT sum(cache_bytes) n FROM native_jobs').n,0);
  assert.equal(h.store.job('in:f1').state,'consumed');assert.equal(h.store.job('in:f2').state,'consumed');
  h.answer();await h.bridge.tick();assert.equal(h.replies.at(-1).message.id,'instruction');
  await h.bridge.tick();assert.equal(h.calls.filter(c=>c.op==='send').length,1);
});

test('instruction arriving while a file downloads claims it without premature or duplicate dot delivery',async t=>{
  const h=harness(t);let release;
  h.bridge.attachments.readMedia=()=>new Promise(resolve=>{release=()=>resolve({bytes:Buffer.from('data'),mime:'text/plain'});});
  h.receive({id:'file',content:'',attachments:[{content_type:'file',filename:'x.md',url:'https://grouptalk.c2c.qq.com/file'}]});
  const tick=h.bridge.tick();h.receive({id:'instruction',content:'Read it'});
  assert.equal(h.calls.some(c=>c.op==='send'),false);release();await tick;
  assert.equal(h.calls.filter(c=>c.op==='send').length,1);assert.equal(h.store.job('in:file').claimed_by,'in:instruction');
});

test('cancel during caching discards bytes and does not call dot upload or send',async t=>{
  const h=harness(t);let release;
  h.bridge.attachments.readMedia=()=>new Promise(resolve=>{release=()=>resolve({bytes:Buffer.from('private data'),mime:'text/plain'});});
  h.receive({id:'file',content:'',attachments:[{content_type:'file',url:'https://grouptalk.c2c.qq.com/file'}]});
  const tick=h.bridge.tick();h.receive({id:'cancel',content:'取消附件'});release();await tick;await h.bridge.tick();
  assert.equal(h.store.job('in:file').state,'cancelled');assert.equal(h.store.get('SELECT sum(cache_bytes) n FROM native_jobs').n,0);
  assert.equal(h.calls.some(c=>['upload','send'].includes(c.op)),false);
  h.receive({id:'new-text',content:'Hello'});await h.bridge.tick();assert.deepEqual(h.calls.find(c=>c.op==='send').args.attachments,[]);
});

test('failed cached attachment does not silently send the instruction without its file',async t=>{
  const h=harness(t);h.bridge.attachments.readMedia=async()=>{throw Error('download failure');};
  h.receive({id:'file',content:'',attachments:[{content_type:'file',url:'https://grouptalk.c2c.qq.com/file'}]});
  h.receive({id:'instruction',content:'Read the file'});
  for(let i=0;i<5;i++){await h.bridge.tick();h.advance(10000);}
  assert.equal(h.calls.some(c=>['upload','send'].includes(c.op)),false);
  assert.equal(h.store.job('in:instruction').state,'failed');
  assert.equal(h.replies.filter(r=>r.text?.includes('这条说明没有发送')).length,1);
});

test('attachment cache is encrypted, bounded, and preserves a full batch when the next exceeds ten files',async t=>{
  const h=harness(t,{stagedBytesLimit:3});
  h.bridge.attachments.readMedia=async()=>({bytes:Buffer.from('secret bytes'),mime:'text/plain'});
  h.receive({id:'large',content:'',attachments:[{content_type:'file',url:'https://grouptalk.c2c.qq.com/file'}]});
  for(let i=0;i<5;i++){await h.bridge.tick();h.advance(10000);}
  assert.equal(h.store.job('in:large').state,'failed');assert.equal(h.store.get('SELECT sum(cache_bytes) n FROM native_jobs').n,0);
  const h2=harness(t);const a={content_type:'file',url:'https://grouptalk.c2c.qq.com/file'};
  h2.receive({id:'ten',content:'',attachments:Array(10).fill(a)});await h2.bridge.tick();
  const raw=h2.store.get('SELECT payload FROM native_jobs WHERE id=?','in:ten').payload;
  assert.ok(!raw.includes(Buffer.from('%PDF fixture').toString('base64')));
  h2.receive({id:'extra',content:'',attachments:[a]});assert.equal(h2.store.job('in:extra').state,'failed');
  assert.equal(h2.bridge.attachments.pending().length,1);assert.equal(h2.store.job('in:ten').payload.cache.length,10);
});

test('definitive Markdown rejection falls back on the same sequence; unknown delivery never falls back',async t=>{
  const h=harness(t),formats=[];h.receive();await h.bridge.tick();
  h.qq.sendReply=async(message,text,options)=>{formats.push(options);if(options.format==='markdown')throw Object.assign(new Error('QQ send rejected'),{data:{http_status:403,qq_code:123}});};
  h.answer({text:'**bold**'});await h.bridge.tick();assert.deepEqual(formats.map(o=>o.format),['markdown','plain']);
  assert.equal(formats[0].msgSeq,formats[1].msgSeq);
  const h2=harness(t);h2.receive();await h2.bridge.tick();let attempts=0;
  h2.qq.sendReply=async()=>{attempts++;throw Object.assign(new Error('unknown'),{uncertain:true});};
  h2.answer();await h2.bridge.tick();assert.equal(attempts,1);
});

test('queued instruction still submits cached files after its QQ passive reply expires',async t=>{
  const h=harness(t);h.receive({id:'file',content:'',attachments:[{content_type:'file',url:'https://grouptalk.c2c.qq.com/file'}]});
  await h.bridge.tick();h.receive({id:'instruction',content:'Read it'});h.advance(300000);await h.bridge.tick();
  assert.equal(h.store.job('in:instruction').state,'sent');assert.equal(h.store.get('SELECT sum(cache_bytes) n FROM native_jobs').n,0);
  assert.deepEqual(h.calls.filter(c=>['upload','send'].includes(c.op)).map(c=>c.op),['upload','send']);
});

test('accepted text delayed 241 seconds reaches dot once and gets a proactive reply', async t => {
  const h = harness(t, { outboundEnabled: true });
  h.receive(); h.advance(241000);
  await h.bridge.tick(); h.answer(); await h.bridge.tick(); await h.bridge.tick();
  assert.equal(h.calls.filter(c => c.op === 'send').length, 1);
  assert.deepEqual(h.replies.map(r => r.kind), ['proactive']);
  assert.equal(h.store.get('SELECT count(*) n FROM native_sequences').n, 0);
});

test('caption plus five files exhausts the shared passive budget and delivers each remaining part once', async t => {
  const h = harness(t, { outboundEnabled: true });
  h.receive(); await h.bridge.tick();
  const attachments = Array.from({ length: 5 }, (_, i) => ({ type: 'file', file_id: 'file-' + i }));
  h.answer({ text: 'caption', attachments }); await h.bridge.tick();
  h.answer({ text: 'follow-up' }); await h.bridge.tick(); await h.bridge.tick();
  assert.deepEqual(h.replies.map(r => r.kind), ['text', 'upload', 'media', 'upload', 'media',
    'upload', 'media', 'upload', 'media', 'owner-upload', 'owner-media', 'proactive']);
  assert.deepEqual(h.replies.filter(r => r.msgSeq).map(r => r.msgSeq), [1, 2, 3, 4, 5]);
  assert.equal(h.store.get("SELECT count(*) n FROM native_jobs WHERE direction='out' AND state='sent'").n, 2);
});

test('two definitive format rejections free the queue without resending the part', async t => {
  const h = harness(t, { queueLimit: 1 }), formats = [];
  h.receive(); await h.bridge.tick();
  h.qq.sendReply = async (_message, _text, { format }) => {
    formats.push(format);
    throw Object.assign(Error('QQ send rejected'), { data: { http_status: 400, qq_code: 123 } });
  };
  h.answer(); await h.bridge.tick(); await h.bridge.tick();
  assert.deepEqual(formats, ['markdown', 'plain']);
  assert.equal(h.store.get("SELECT state FROM native_jobs WHERE direction='out'").state, 'failed');
  assert.equal(h.store.capacity(), true);
});

test('a retryable QQ rate limit reuses the reserved sequence and resumes only the unfinished part', async t => {
  const h = harness(t), sequences = [];
  h.receive(); await h.bridge.tick();
  const original = h.qq.sendMedia;
  h.qq.sendMedia = async (...args) => {
    sequences.push(args[2].msgSeq);
    if (sequences.length === 1) throw Object.assign(Error('QQ rate limited'), { retryable: true });
    return original(...args);
  };
  h.answer({text:'caption', attachments:[{type:'file', file_id:'file'}]});
  await h.bridge.tick(); h.advance(2000); await h.bridge.tick();
  assert.deepEqual(sequences, [2, 2]);
  assert.equal(h.replies.filter(r => r.kind === 'text').length, 1);
  assert.equal(h.store.get("SELECT state FROM native_jobs WHERE direction='out'").state, 'sent');
});

test('a 2020-character answer with a link crossing the old 1800 boundary is one intact DONE message',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();
  const url='https://community.openai.com/t/as-chatgpt-becomes-more-agentic-please-preserve-creative-collaboration/1412902';
  const prefix='说明。'.repeat(580)+'\n[讨论原帖]('+url+')\n';
  const text=prefix+'结'.repeat(2020-prefix.length);
  assert.ok(text.indexOf(url)<1800&&text.indexOf(url)+url.length>1800);
  h.answer({text});await h.bridge.tick();await h.bridge.tick();
  assert.equal(h.replies.length,1);assert.equal(h.replies[0].kind,'stream');
  assert.equal(h.replies[0].text,text);assert.equal(h.replies[0].done,true);assert.equal(h.replies[0].index,0);
  assert.equal(h.store.get('SELECT seq FROM native_sequences').seq,1);
  assert.equal(h.store.get("SELECT count(*) n FROM native_jobs WHERE direction='out' AND state='sent'").n,1);
});

test('ordinary replies through 2000 UTF-16 units are not split at the obsolete 1800 limit',async t=>{
  for(const length of [1801,1999,2000]) {
    const h=harness(t);h.receive();await h.bridge.tick();const text='文'.repeat(length);
    h.answer({text});await h.bridge.tick();assert.equal(h.replies.length,1);assert.equal(h.replies[0].kind,'text');assert.equal(h.replies[0].text,text);
  }
});

test('long answers preserve code fences, emoji, and attachment order without artificial message parts',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();
  const text='# Code\n```js\n'+('const value = "🙂";\n'.repeat(120))+'```\n**完成**';
  h.answer({text,attachments:[{type:'file',file_id:'report'}]});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['stream','upload','media']);assert.equal(h.replies[0].text,text);
  assert.equal(h.replies[2].msgSeq,2);
});

test('native DONE boundaries keep 30000 units intact and send larger or proactive text as one complete file',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();h.answer({text:'文'.repeat(30000)});await h.bridge.tick();
  assert.equal(h.replies.length,1);assert.equal(h.replies[0].kind,'stream');
  for(const active of [false,true]) {
    const f=harness(t,{forwardUnsolicited:true});if(active){f.receive();await f.bridge.tick();}
    const text='文'.repeat(active?30001:2020);f.answer({text});await f.bridge.tick();await f.bridge.tick();
    assert.deepEqual(f.replies.map(r=>r.kind),active?['upload','media']:['owner-upload','owner-media']);
    assert.equal(Buffer.from(f.replies[0].plan.data,'base64').toString('utf8'),text);
    assert.equal(f.replies[0].plan.name,'完整回答.md');
  }
});

test('explicit DONE format rejection can deliver a complete file using the same sequence',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();let attemptedSequence;
  h.qq.sendStream=async(_message,_text,options)=>{attemptedSequence=options.msgSeq;throw Object.assign(Error('QQ send rejected'),{data:{http_status:403,qq_code:123}});};
  const text='回答'.repeat(1100);h.answer({text});await h.bridge.tick();
  assert.deepEqual(h.replies.map(r=>r.kind),['upload','media']);assert.equal(h.replies[1].msgSeq,attemptedSequence);
  assert.equal(Buffer.from(h.replies[0].plan.data,'base64').toString('utf8'),text);
});

test('unknown DONE acknowledgement never triggers file fallback, splitting or another send',async t=>{
  const h=harness(t);h.receive();await h.bridge.tick();let attempts=0;
  h.qq.sendStream=async()=>{attempts++;throw Object.assign(Error('lost'),{uncertain:true});};
  h.answer({text:'文'.repeat(2020)});await h.bridge.tick();await h.bridge.tick();
  assert.equal(attempts,1);assert.equal(h.replies.length,0);
  assert.equal(h.store.get("SELECT count(*) n FROM native_jobs WHERE direction='out' AND state='uncertain'").n,1);
});

test('prolonged poll outage notifies owner once and then resumes preserved cursor without duplicate answers',async t=>{
 const h=harness(t,{forwardUnsolicited:true,outboundEnabled:true}),original=h.dot.call;
 await h.bridge.tick();const cursor=h.store.meta('cursor');
 h.dot.call=async(op,args)=>{if(op==='messages')throw Object.assign(Error('private details'),{code:'provider_unavailable',status:0});return original(op,args);};
 await h.bridge.tick();h.advance(180001);await h.bridge.tick();await h.bridge.tick();
 assert.equal(h.store.meta('cursor'),cursor);assert.equal(h.replies.length,1);assert.equal(h.replies[0].kind,'proactive');
 assert.equal(h.bridge.pollStatus().dot_connected,false);assert.ok(!JSON.stringify(h.logs).includes('private details'));
 h.answer({text:'missed morning report'});h.dot.call=original;
 await h.bridge.tick();await h.bridge.tick();await h.bridge.tick();
 assert.equal(h.replies.filter(r=>r.text==='missed morning report').length,1);
 assert.equal(h.replies.length,3);assert.equal(h.bridge.pollStatus().dot_connected,true);
});

test('owner explicitly selects a delivered card once; a duplicate decision never becomes chat text', async t => {
  const h=harness(t,{forwardUnsolicited:true});
  const definition='f'.repeat(64);
  h.answer({text:'Choose a color'},{qq_card:{definition,labels:['red','blue']}});
  await h.bridge.tick();
  const ref=h.replies.find(r=>r.text?.includes('/dot ')).text.match(/\/dot ([a-f0-9]{16})/)[1];
  const calls=[];
  const old=h.dot.call;
  h.dot.call=async(op,args)=>{if(op==='decision'){calls.push(args);return true;}return old(op,args);};
  h.receive({id:'one',content:'/dot '+ref+' 2'});h.receive({id:'two',content:'/dot '+ref+' 1'});
  await h.bridge.tick();await h.bridge.tick();
  assert.equal(calls.length,1);assert.equal(calls[0].number,2);assert.equal(calls[0].definition,definition);
  assert.equal(h.calls.filter(c=>c.op==='send').length,0);
});
test('configured group events go exclusively to the MCP handler and never claim private attachments', t => {
  const h=harness(t);
  const payload={op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id:'group-test',content:'test'}};
  const count=()=>h.store.get('SELECT count(*) n FROM native_jobs').n;
  assert.equal(h.bridge.acceptQq(payload,'event'),undefined);
  let seen=0;
  h.bridge.groupEvents={acceptQq(event,replay){assert.equal(event,payload);assert.equal(replay,'event');seen++;return 'queued';}};
  assert.equal(h.bridge.acceptQq(payload,'event'),'queued');
  assert.equal(seen,1);assert.equal(count(),0);assert.equal(h.calls.length,0);
});
