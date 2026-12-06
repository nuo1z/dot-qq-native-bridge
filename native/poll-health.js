// SPDX-License-Identifier: AGPL-3.0-only
import { safeDiagnostic } from './diagnostics.js';
const ERROR_CODES = new Set(['provider_unavailable','login_required','dot_sidecar_unavailable',
  'pagination_stalled','invalid_page','invalid_message','native_queue_full']);

export class PollHealth {
  constructor({store,clock,log,notify}) {
    Object.assign(this,{store,clock,log,notify});
    this.outage=store.meta('poll_outage');this.lastSuccess=null;
    this.failures=0;this.reason=null;this.lastLog=null;
  }
  status(connected) {
    const age=this.lastSuccess===null?null:Math.max(0,this.clock()-this.lastSuccess);
    return {dot_connected:connected===true&&age!==null&&age<=60000&&this.failures===0,
      dot_last_poll_at:this.lastSuccess===null?null:new Date(this.lastSuccess).toISOString(),
      dot_poll_failures:this.failures,dot_poll_error:this.reason};
  }
  failed(error) {
    const now=this.clock();this.failures++;
    const candidate=error?.code||error?.message;
    this.reason=ERROR_CODES.has(candidate)?candidate:'poll_failed';
    if(!this.outage) {
      this.outage={since:now,notified:false};this.store.setMeta('poll_outage',this.outage);
    }
    const diagnostic=safeDiagnostic(error?.diagnostic);
    if(diagnostic?.connection_pool_rotated===true||this.lastLog===null||now-this.lastLog>=60000) {
      this.log('dot_poll_failed',{reason:this.reason,
        http_status:Number.isSafeInteger(error?.status)&&error.status>=100&&error.status<=599?error.status:null,
        diagnostic,
        consecutive_failures:this.failures,outage_ms:Math.max(0,now-this.outage.since)});
      this.lastLog=now;
    }
    if(!this.outage.notified&&now-this.outage.since>=180000) {
      if(this.notify('offline:'+this.outage.since,'dot 的消息同步已连续中断超过 3 分钟，早报和新回复暂时无法同步。QQ 连接仍可用；连接恢复后会继续检查并补收遗漏消息。')) {
        this.outage.notified=true;this.store.setMeta('poll_outage',this.outage);
      }
    }
  }
  succeeded() {
    const firstSuccess = this.lastSuccess === null;
    const now=this.clock();this.lastSuccess=now;
    if(this.outage) {
      if(this.failures || firstSuccess) this.log('dot_poll_recovered',{outage_ms:Math.max(0,now-this.outage.since),failures_since_start:this.failures});
      const queued = !this.outage.notified || this.notify('recovered:'+this.outage.since,'dot 的消息读取已恢复，正在处理遗漏消息。此提示表示连接恢复，具体消息和附件是否送达以实际收到为准。');
      if (queued) {
        this.outage=null;this.store.setMeta('poll_outage',null);
      }
    }
    this.failures=0;this.reason=null;this.lastLog=null;
  }
}
