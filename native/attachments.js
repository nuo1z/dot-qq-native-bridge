// SPDX-License-Identifier: AGPL-3.0-only
import {sourceReplyName} from '../src/qq-media.js';
import {requestId} from './store.js';

// Bytes stay encrypted on this server until an owner text message claims them.
// No dot API is called by this class. A later text supplies fresh QQ reply context.
export class AttachmentInbox {
  constructor({store,config,readMedia,authorize,clock,log}) {
    Object.assign(this,{store,config,readMedia,authorize,clock,log});
  }
  pending() {
    return this.store.all("SELECT id FROM native_jobs WHERE direction='stage' AND claimed_by IS NULL AND state IN ('pending','waiting') ORDER BY created,rowid")
      .map(r=>this.store.job(r.id));
  }
  notice(key,context,text) {
    this.store.add('notice:'+key,'out',{message:{content:{text}},context,index:0},this.clock());
  }
  clear(id,state) {
    const job=this.store.job(id);if(!job)return;
    job.payload.cache=[];this.store.save(job);
    this.store.run('UPDATE native_jobs SET state=?,cache_bytes=0 WHERE id=?',state,id);
  }
  control(message,text,state='sent') {
    const id='in:'+message.id;
    this.store.add(id,'control',{message,files:[]},this.clock());this.store.state(id,state);
    this.notice(id,message,text);return 'control';
  }
  ingest(message) {
    const waiting=this.pending(),id='in:'+message.id;
    if (['取消附件','/cancel_attachments'].includes(message.text.trim()) && !message.attachments?.length) {
      for(const j of waiting)this.clear(j.id,'cancelled');
      return this.control(message,waiting.length?'已清空暂存附件，没有发送给 dot。':'当前没有等待发送的附件。');
    }
    const held=waiting.flatMap(j=>j.payload.message.attachments||[]),current=message.attachments||[];
    if(held.length+current.length>10) return this.control(message,'一次最多合并 10 个附件。请先发送文字说明处理已暂存的附件，或发送“取消附件”后重新选择。','failed');
    const attachmentOnly=current.length>0 && !message.text.trim() && current.every(a=>['image','file'].includes(a.type));
    if(attachmentOnly) {
      this.store.add(id,'stage',{message,cache:[],files:[]},this.clock());
      this.log('attachments_waiting',{attachment_count:held.length+current.length});
      return 'stage';
    }
    // A voice-only message keeps its existing behavior and does not claim files.
    const claim=message.text.trim()?waiting:[];
    const combined=claim.flatMap(j=>j.payload.message.attachments||[]).concat(current);
    this.store.add(id,'in',{message:{...message,...(combined.length?{attachments:combined}:{})},
      request:requestId(message.id),files:[],stagedIds:claim.map(j=>j.id)},this.clock());
    for(const j of claim)this.store.run('UPDATE native_jobs SET claimed_by=? WHERE id=? AND claimed_by IS NULL',id,j.id);
    return 'in';
  }
  async cacheNext() {
    const job=this.store.next('stage',this.clock());if(!job)return;
    const p=job.payload;
    try {
      for(let i=p.cache.length;i<p.message.attachments.length;i++) {
        const file=await this.readMedia(p.message,i,this.authorize);
        try {
          if(this.store.job(job.id)?.state!=='pending')return; // Cancel during download.
          if(!file.bytes.length||file.bytes.length>5*1024*1024)throw new Error('attachment_size');
          p.cache.push({name:sourceReplyName(p.message.attachments[i],file.mime),mime:file.mime,data:file.bytes.toString('base64'),size:file.bytes.length});
          this.store.tx(()=>{
            const used=this.store.get('SELECT COALESCE(sum(cache_bytes),0) n FROM native_jobs WHERE id<>?',job.id).n;
            const bytes=p.cache.reduce((n,f)=>n+f.size,0);
            if(used+bytes>(this.config.stagedBytesLimit??64*1024*1024))throw new Error('attachment_cache_full');
            this.store.save(job);this.store.run('UPDATE native_jobs SET cache_bytes=? WHERE id=?',bytes,job.id);
          });
        }finally{file.bytes.fill(0);}
      }
      this.store.state(job.id,'waiting');
      const claimed=this.store.job(job.id).claimed_by;
      if(claimed)this.store.run('UPDATE native_jobs SET next_at=0 WHERE id=?',claimed);
      this.log('attachments_cached',{attachment_count:p.cache.length});
    }catch {
      const current=this.store.job(job.id);if(current?.state!=='pending')return;
      if(job.attempts>=3){
        this.clear(job.id,'failed');
        if(!current.claimed_by)this.notice('cache-failed:'+job.id,p.message,'附件暂存失败，没有发送给 dot。请重新上传附件。');
      }else this.store.run("UPDATE native_jobs SET attempts=attempts+1,next_at=?,error='cache_retry' WHERE id=?",this.clock()+1000*2**job.attempts,job.id);
      this.log('attachment_cache_failed',{retrying:job.attempts<3});
    }
  }
  resolve(payload) {
    const jobs=(payload.stagedIds||[]).map(id=>this.store.job(id));
    if(jobs.some(j=>!j||['failed','cancelled','expired'].includes(j.state)))return {failed:true};
    if(jobs.some(j=>j.state!=='waiting'))return {waiting:true};
    return {files:jobs.flatMap(j=>j.payload.cache)};
  }
  complete(payload) {for(const id of payload.stagedIds||[])this.clear(id,'consumed');}
}
