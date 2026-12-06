// SPDX-License-Identifier: AGPL-3.0-only
import { incomingMessage } from '../src/qq.js';
import { QqGateway } from '../src/gateway.js';
import { BridgeError, hash } from '../src/common.js';
import { sourceReplyName } from '../src/qq-media.js';
import { AttachmentInbox } from './attachments.js';
import { requestId } from './store.js';
import { PollHealth } from './poll-health.js';
import { safeDiagnostic } from './diagnostics.js';
import { OutboundRejection } from '@dot-bridge/core/channels/outbound.js';

function definitiveFormatRejection(error) {
  const status=error?.data?.http_status;
  return !error?.uncertain&&!error?.retryable&&error?.message==='QQ send rejected'&&
    ([400,403,422].includes(status)||(status===200&&Number.isSafeInteger(error.data.qq_code)&&error.data.qq_code!==0));
}

export class NativeGateway extends QqGateway {
  // Keep the upstream gateway's owner binding, lease, resume and network checks.
  // Only the MCP-subscription readiness predicate is replaced.
  allowed() { return this.bridge.connected === true; }
}
export class NativeBridge {
  constructor({ config, store, dot, qq, readMedia, clock = Date.now, report = () => {} }) {
    Object.assign(this, { config, store, dot, qq, readMedia, clock, report });
    this.connected = false; this.busy = false;
    this.attachments = new AttachmentInbox({store,config,readMedia,clock,authorize:()=>this.authorize(),log:(event,fields)=>this.log(event,fields)});
    this.pollHealth = new PollHealth({store,clock,log:(event,fields)=>this.log(event,fields),notify:(id,text)=>{
      if(!config.outboundEnabled||!store.capacity())return false;
      store.add('health:'+id,'out',{message:{content:{text}},context:null,index:0},clock());return true;
    }});
  }
  log(event, fields = {}) {
    try { this.report({ event, timestamp: new Date(this.clock()).toISOString(), ...fields }); } catch { /* Logging must never change delivery. */ }
  }
  authorize() { if (!this.connected) throw new Error('dot_disconnected'); }
  pollStatus() { return this.pollHealth.status(this.connected); }
  logAttachmentSources(payload, message) {
    if (payload?.op !== 0 || payload.t !== 'C2C_MESSAGE_CREATE' || payload.d?.author?.user_openid !== this.config.ownerOpenid ||
        !Array.isArray(payload.d.attachments)) return;
    for (const [i, item] of payload.d.attachments.slice(0,10).entries()) {
      let protocol = null, host = null;
      try { const u = new URL(item.url); protocol = u.protocol; host = u.hostname; } catch { /* Metadata only. */ }
      const rawType = typeof item?.content_type === 'string' && /^[a-zA-Z0-9.+/ -]{1,128}$/.test(item.content_type) ? item.content_type : 'unknown';
      this.log('qq_attachment_source', { message: hash(String(payload.d.id || '')), index: i,
        accepted: !!message, type: message?.attachments?.[i]?.type ?? null, content_type: rawType,
        approved_urls: message?.attachments?.[i]?.urls?.length ?? 0, protocol, host,
        bytes: Number.isSafeInteger(item?.size) ? item.size : null });
    }
  }
  acceptQq(payload, replay, checkpoint) {
    const now = this.clock();
    if (payload?.t === 'GROUP_AT_MESSAGE_CREATE') {
      // The configured MCP handler owns group routing, authorization and replies.
      // Keep every group outside the private web conversation and attachment inbox.
      const result = this.groupEvents?.acceptQq(payload, replay);
      if (checkpoint) this.store.saveGatewayCheckpoint(checkpoint, now);
      return result;
    }
    let message;
    try { message = incomingMessage(payload, this.config, now); }
    finally { this.logAttachmentSources(payload, message); }
    // The legacy MCP parser uses a text marker for attachment-only messages.
    // Native messaging carries the actual attachment, so keep the real caption
    // (including an explicitly typed marker) and remove only synthetic text.
    if (message?.attachments?.length && (payload.d.content === undefined ||
        (typeof payload.d.content === 'string' && !payload.d.content.trim()))) message.text = '';
    return this.store.tx(() => {
      if (message && !this.store.job('in:' + message.id)) {
        if (!this.store.capacity()) throw new BridgeError('Native queue full', { status: 503 });
        const recent = this.store.get("SELECT count(*) n FROM native_jobs WHERE direction IN ('in','stage','control') AND created>?", now - 60000).n;
        if (recent >= this.config.inboundPerMinute) throw new BridgeError('Native rate limited', { status: 429 });
        if (!message.groupOpenid && !message.attachments?.length && /^\/dot(?:\s|$)/i.test(message.text)) {
          const match = /^\/dot ([a-f0-9]{16}) ([1-9]\d?)$/i.exec(message.text.trim());
          const target = match && this.store.meta('card:' + match[1].toLowerCase());
          const cardJob = target && this.store.job('out:' + target);
          const card = cardJob?.payload?.message?.qq_card;
          const number = Number(match?.[2]);
          if (cardJob?.state === 'sent' && card && number <= card.labels.length && !this.store.meta('decision:' + target)) {
            this.store.setMeta('decision:' + target, message.id);
            this.store.add('in:'+message.id,'in',{message, decision:{target,definition:card.definition,number}},now);
          } else {
            this.store.add('in:'+message.id,'control',{message},now);
            this.store.state('in:'+message.id,'consumed');
            this.attachments.notice('invalid:'+message.id,message,'这张确认卡不可用，或选项已经提交。请核对卡片编号和选项。');
          }
          if(checkpoint)this.store.saveGatewayCheckpoint(checkpoint,now);
          return true;
        }
        const direction = this.attachments.ingest(message);
        this.log('qq_accepted', { message: hash(message.id), attachment_count: message.attachments?.length ?? 0, direction });
      }
      if (checkpoint) this.store.saveGatewayCheckpoint(checkpoint, now);
      return !!message;
    });
  }
  async tick({poll = true} = {}) {
    if (this.busy || !this.connected) return;
    this.busy = true;
    try {
      await this.attachments.cacheNext();
      // Text is submitted immediately; attachment-only inputs await real text.
      const incoming = this.store.next('in', this.clock());
      if (incoming) await this.deliverIn(incoming);
      if (poll || incoming) try { await this.poll(); this.pollHealth.succeeded(); } catch(error) { this.pollHealth.failed(error); }
      const outgoing = this.store.next('out', this.clock());
      if (outgoing) await this.deliverOut(outgoing);
    } finally { this.busy = false; }
  }
  failure(job, error, operation = null) {
    // The sidecar verifies room membership before submitting the message POST.
    const verifyTimedOut = operation === 'send' && job.direction === 'in' &&
      error?.code === 'provider_unavailable' && error.diagnostic?.operation === 'room_verify' &&
      ['deadline_exceeded', 'timeout'].includes(error.diagnostic.kind);
    const outgoing = job.direction === 'out';
    const rejected = outgoing && !error?.uncertain && (error instanceof OutboundRejection ||
      ['QQ send rejected', 'QQ media upload rejected'].includes(error?.message));
    // The QQ adapter marks token acquisition, explicit rate limits and similar
    // pre-delivery failures as retryable. It flags lost send ACKs separately.
    const safeRetry = outgoing && !error?.uncertain && (error?.retryable ||
      ['QQ passive reply window expired', 'QQ media reply binding or uploaded file expired'].includes(error?.message));
    const sending = this.store.job(job.id)?.state === 'sending';
    const uncertain = sending && !rejected && !safeRetry && !verifyTimedOut;
    if (uncertain) this.store.state(job.id, 'uncertain', 'delivery_unknown');
    else if (rejected) this.store.state(job.id, 'failed', 'qq_rejected');
    else if (job.attempts >= 4) this.store.state(job.id, 'failed', 'delivery_failed');
    else this.store.run("UPDATE native_jobs SET state='pending',attempts=attempts+1,next_at=?,error=? WHERE id=?",
      this.clock() + 1000 * 2 ** job.attempts, verifyTimedOut ? 'room_verify_timeout' : 'retry_wait', job.id);
    if (job.direction==='in' && job.payload.stagedIds?.length && this.store.job(job.id)?.state==='failed') {
      this.attachments.complete(job.payload);
      this.attachments.notice('send-failed:'+job.id,job.payload.message,'附件和说明未能发送给 dot，请重新上传附件并发送说明。');
    }
    this.log('delivery_failed', { job: hash(job.id), uncertain: !!uncertain, diagnostic:safeDiagnostic(error?.diagnostic) });
  }
  async deliverIn(job) {
    const started = this.clock();
    try {
      const p = job.payload;
      if(p.decision) {
        this.store.state(job.id,'sending');
        try {
          await this.dot.call('decision',{...p.decision,request_id:requestId(p.message.id)});
          this.store.state(job.id,'sent'); this.attachments.notice('decision:'+job.id,p.message,'选择已提交给 dot。');
        } catch(error) {
          this.store.state(job.id,error.code==='decision_closed'?'failed':'uncertain');
          this.attachments.notice('decision:'+job.id,p.message,'这次选择未能确认，请到原 dot 查看状态。');
        } return;
      }
      const staged = this.attachments.resolve(p);
      if (staged.waiting) {this.store.run('UPDATE native_jobs SET next_at=? WHERE id=?',this.clock()+1000,job.id);return;}
      if (staged.failed) {
        this.store.state(job.id,'failed','attachment_cache_failed');
        this.attachments.notice('batch-failed:'+job.id,p.message,'附件未能准备完成，这条说明没有发送给 dot。请重新上传附件并发送说明。');
        this.attachments.complete(p);return;
      }
      // expires belongs to QQ passive replies. The owner input was already
      // admitted, deduplicated and queued; it retains its original request ID.
      for (let i = p.files.length; i < (p.message.attachments?.length ?? 0); i++) {
        const cached = staged.files[i];
        const file = cached ? {bytes:Buffer.from(cached.data,'base64'),mime:cached.mime} : await this.readMedia(p.message, i, () => this.authorize());
        try {
          this.store.state(job.id, 'sending');
          const upload = await this.dot.call('upload', { filename: sourceReplyName(p.message.attachments[i], file.mime), mime: file.mime, data: file.bytes.toString('base64') });
          p.files.push({ type: 'file', file_id: upload.file_id }); this.store.save(job); this.store.state(job.id, 'pending');
        } finally { file.bytes.fill(0); }
      }
      this.store.state(job.id, 'sending');
      let sent;
      try {
        sent = await this.dot.call('send', { text: p.message.text, request_id: p.request, attachments: p.files });
      } catch (error) {
        return this.failure(job, error, 'send');
      }
      this.store.state(job.id, 'sent', null, sent.id);
      this.attachments.complete(p);
      this.log('dot_sent', { message: hash(p.message.id), elapsed_ms: this.clock() - started });
    } catch (error) { this.failure(job, error); }
  }
  async poll() {
    const identity = this.store.meta('identity');
    for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
      const after = this.store.meta('cursor') ?? '';
      const page = await this.dot.call('messages', { after });
      if (!Array.isArray(page.items)) throw new Error('invalid_page');
      const items = [...page.items].sort((a,b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      for (const m of items) if (!m.id || !Number.isFinite(Date.parse(m.created_at))) throw new Error('invalid_message');
      const next = page.next_cursor || items.at(-1)?.id || after;
      const more = items.length >= 32 || !!page.next_cursor;
      if (more && next === after) throw new Error('pagination_stalled');
      this.store.tx(() => {
        for (const m of items) {
          if (m.id === identity.baseline || Date.parse(m.created_at) < Date.parse(this.store.meta('linked')) || this.store.get('SELECT id FROM native_seen WHERE id=?', m.id)) continue;
          if (m.account_user_id === identity.owner || m.account_user_id === identity.account_user) {
            const matching = this.store.all("SELECT id FROM native_jobs WHERE direction='in'").map(row => this.store.job(row.id)).find(j => j.payload.request === m.request_id);
            this.store.setMeta('context', matching?.payload.message ?? null);
            if (matching) {
              this.store.state(matching.id, 'sent', null, m.id); // Reconcile without another POST.
              this.attachments.complete(matching.payload);
            }
          } else if (m.account_user_id === identity.dot_member && !m.deleted_at) {
            if (!this.store.capacity()) throw new Error('native_queue_full');
            let context = this.store.meta('context');
            const parent = m.reply_to?.message_id || m.reply_root_message_id;
            if (parent) {
              const row = this.store.get("SELECT id FROM native_jobs WHERE direction='in' AND remote_id=?", parent);
              if (row) context = this.store.job(row.id).payload.message;
              else context = null; // Never attach an unrelated web conversation to a QQ reply.
            }
            if (m.qq_card && (context || this.config.forwardUnsolicited)) this.store.setMeta('card:'+hash(m.id+':'+m.qq_card.definition).slice(0,16), m.id);
            if (context || this.config.forwardUnsolicited) this.store.add('out:' + m.id, 'out', { message: m, context, index: 0 }, this.clock());
          }
          this.store.run('INSERT INTO native_seen VALUES (?)', m.id);
        }
        this.store.setMeta('cursor', next);
      });
      if (!more) break;
    }
  }
  parts(message) {
    const result = [];
    const attachments = message.content?.attachments ?? [];
    const fileName = attachments.length === 1 && attachments[0].type === 'file' && attachments[0].file_id
      ? attachments[0].file?.name : null;
    const duplicateFileName = typeof fileName === 'string' && fileName.length > 0 &&
      [fileName, '`' + fileName + '`'].includes(message.content?.text?.trim());
    // Native file messages often use the filename as their entire caption.
    // QQ's attachment card already displays it; preserve actual explanatory text.
    if (message.content?.text && !duplicateFileName) {
      // A native answer remains one logical part. Splitting raw Markdown can
      // bisect links, emphasis or code; choose the transport at delivery time.
      result.push({ text: message.content.text });
    }
    for (const attachment of attachments) {
      if (attachment.type === 'file' && attachment.file_id) result.push({ file: attachment.file_id });
      else result.push({ text: '[dot 发来了任务卡片或暂不支持的附件，请在 ChatGPT 查看。]' });
    }
    if(message.qq_card) {
      const c=message.qq_card;
      const ref=hash(message.id+':'+c.definition).slice(0,16);
      const lines=c.labels.map((label,i)=>(i+1)+'. '+label);
      result.push({text:[c.summary,...lines,'回复 /dot '+ref+' 序号 来选择。'].filter(Boolean).join('\n')});
    } else if (message.content?.elicitation) result.push({ text: '[dot 需要你的确认，请打开原 ChatGPT 对话处理。]' });
    return result;
  }
  async sendText(context,text,seq,job,index) {
    if(text.length>2000) {
      if(context&&text.length<=30000) {
        try {
          this.store.state(job.id, 'sending');
          const result=await this.qq.sendStream(context,text,{msgSeq:seq,index:0,done:true,authorize:()=>this.authorize()});
          this.log('qq_long_text_sent',{job:hash(job.id),characters:text.length,transport:'single_done'});
          return result;
        } catch(error) {
          // Only an explicit rejection permits another delivery format. A lost
          // ACK might mean the whole answer is visible already: never resend it.
          if(!definitiveFormatRejection(error))throw error;
          this.store.state(job.id, 'pending');
          this.log('qq_long_text_file_fallback',{http_status:error.data.http_status,qq_code:error.data.qq_code});
        }
      }
      return this.sendTextFile(context,text,seq,job,index);
    }
    const send = format => context ? this.qq.sendReply(context,text,{msgSeq:seq,format,authorize:()=>this.authorize()}) :
      this.qq.sendOwnerMessage({text,format,idempotencyKey:hash(job.id+':'+index),authorize:()=>this.authorize()});
    const format=this.config.replyFormat||'markdown';
    this.store.state(job.id, 'sending');
    try{return await send(format);}
    catch(error){
      const status=error?.data?.http_status;
      // A definitive Markdown rejection may fall back using the SAME sequence.
      // Never retry a timeout, lost acknowledgement, auth refresh or rate limit.
      if(format!=='markdown'||!definitiveFormatRejection(error))throw error;
      this.log('markdown_fallback',{http_status:status,qq_code:error.data.qq_code});
      return send('plain');
    }
  }
  async sendTextFile(context,text,seq,job,index) {
    const data=Buffer.from(text,'utf8');
    try {
      const plan={type:'file',name:'完整回答.md',mimeType:'text/markdown',data:data.toString('base64')};
      const options={idempotencyKey:hash(job.id+':'+index),authorize:()=>this.authorize()};
      // Use a real proactive upload if the original reply deadline has passed.
      context=context?.expires>this.clock()?context:null;
      const media=context?await this.qq.uploadMedia(context,plan,options):await this.qq.uploadOwnerMedia(plan,options);
      this.store.state(job.id, 'sending');
      const result=context?await this.qq.sendMedia(context,media,{msgSeq:seq,authorize:options.authorize}):await this.qq.sendOwnerMedia(media,options);
      this.log('qq_long_text_sent',{job:hash(job.id),characters:text.length,transport:'markdown_file',proactive:!context});
      return result;
    } finally {data.fill(0);}
  }
  async deliverOut(job) {
    const started = this.clock();
    try {
      const p = job.payload; const parts = this.parts(p.message);
      for (; p.index < parts.length; p.index++) {
        const part = parts[p.index];
        let plan;
        if (part.file) {
          const file = await this.dot.call('download', { file_id: part.file });
          const name = sourceReplyName({ name: file.name }, file.mime);
          const type = ['image/png','image/jpeg'].includes(file.mime) ? 'image' : 'file';
          plan = { type, name, mimeType: file.mime, data: file.data };
        }
        const seq = p.context?.expires > this.clock() ? this.store.reserveSequence(job) : null;
        const context = seq === null ? null : p.context;
        if (plan) {
          // Uploads use srv_send_msg=false. Only the subsequent send can leave
          // a visible QQ message with an unknown acknowledgement.
          const media = context ? await this.qq.uploadMedia(context, plan, { authorize: () => this.authorize() }) :
            await this.qq.uploadOwnerMedia(plan, { idempotencyKey:hash(job.id+':'+p.index), authorize: () => this.authorize() });
          this.store.state(job.id, 'sending');
          if(context) await this.qq.sendMedia(context, media, { msgSeq: seq, authorize: () => this.authorize() });
          else await this.qq.sendOwnerMedia(media, { idempotencyKey:hash(job.id+':'+p.index), authorize: () => this.authorize() });
        } else {
          await this.sendText(context,part.text,seq,job,p.index);
        }
        // Checkpoint each part before processing the next one.
        this.store.tx(() => {
          delete p.replySeq;
          this.store.save({ ...job, payload: { ...p, index: p.index + 1 } });
          this.store.state(job.id, 'pending');
          this.store.run('UPDATE native_jobs SET attempts=0 WHERE id=?', job.id);
        });
        job.attempts = 0;
      }
      this.store.state(job.id, 'sent');
      this.log('qq_sent', { job: hash(job.id), elapsed_ms: this.clock() - started });
    } catch (error) { this.failure(job, error); }
  }
}
