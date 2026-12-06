import { BridgeError, plainText, string, timestamp } from './common.js';
import { incomingMedia, validateQqMedia,prepareQqUpload } from './qq-media.js';
import {OutboundRejection} from '@dot-bridge/core/channels/outbound.js';
import {createHash} from 'node:crypto';
import {qqRoute, qqDestination} from './qq-routing.js';

export function incomingMessage(payload, config, now) {
  if (!config.ownerOpenid || !config.principal || config.authMode === 'deny') throw new BridgeError('Owner binding is not configured', { status: 503 });
  if (payload.op !== 0 || !['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].includes(payload.t)) return null;
  const group = payload.t === 'GROUP_AT_MESSAGE_CREATE';
  if (group && !config.interaction?.groups?.some(rule => rule.enabled)) return null;
  const data = payload.d;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BridgeError('Invalid QQ message');
  const owner = group ? data.author?.member_openid : data.author?.user_openid;
  if (!owner || (!group && owner !== config.ownerOpenid)) throw new BridgeError('QQ identity is not allowlisted', { status: 403 });
  if (group) { string(owner, 256); string(data.group_openid, 256); }
  if (data.author.bot === true || (data.message_type !== undefined && data.message_type !== 0) ||
      data.ark_data || (data.msg_elements !== undefined && (!Array.isArray(data.msg_elements) || data.msg_elements.length)) ||
      (!group && data.group_openid) || data.guild_id || data.channel_id) return null;
  const attachments = incomingMedia(data.attachments);
  if (attachments === null) return null;
  const text = attachments.length && (data.content === undefined || (typeof data.content === 'string' && !data.content.trim())) ? attachments.map(item=>({audio:'[语音]',image:'[图片]',file:'[文件]'}[item.type])).join('') : data.content;
  string(data.id, 256); string(payload.id, 256); plainText(text);
  const occurred = timestamp(data.timestamp);
  if (occurred > now + 30000 || occurred + config.replyTtlMs <= now) throw new BridgeError('QQ message is too old or in the future');
  const message = { id: group ? 'group_' + createHash('sha256').update(JSON.stringify([data.group_openid, data.id])).digest('hex') : data.id,
    sourceEventId: payload.id, owner,
    ...(group ? {groupOpenid: data.group_openid, providerMessageId: data.id, botMentioned: true} : {}),
    text, ...(data.message_reference&&typeof data.message_reference.message_id==='string'&&data.message_reference.message_id.length<=256&&!/[\x00-\x1f\x7f]/u.test(data.message_reference.message_id)?{quoteId:data.message_reference.message_id}:{}), ...(attachments.length ? { attachments } : {}), timestamp: data.timestamp, expires: occurred + config.replyTtlMs };
  if (!qqRoute(config, message)) throw new BridgeError('QQ conversation is not allowlisted', {status: 403});
  return message;
}

// One token cache is shared by passive replies and optional Gateway discovery.
export function createQqClient(config, send, clock = Date.now) {
  const apiOrigin = config.qqApiProfile === 'tencent-sandbox' ? 'https://sandbox.api.sgroup.qq.com' :
    config.qqApiProfile === 'tencent-sdk' ? 'https://api.sgroup.qq.com' : 'https://api.bot.qq.com';
  const tokenOrigin = config.qqApiProfile === 'documented' ? 'https://api.bot.qq.com' : 'https://bots.qq.com';
  let token, expires = 0, pending;
  async function getToken() {
    if (token && expires > clock() + 60000) return token;
    if (!pending) pending = (async () => {
      try {
        const response = await send(`${tokenOrigin}/app/getAppAccessToken`, { purpose: 'provider', hosts: [new URL(tokenOrigin).hostname],
          headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify({ appId: config.qqAppId, clientSecret: config.qqSecret })) });
        const data = JSON.parse(response.body.toString('utf8'));
        if (response.status !== 200 || (data.code !== undefined && data.code !== 0) ||
            typeof data.access_token !== 'string' || !data.access_token || !Number.isFinite(Number(data.expires_in)) || Number(data.expires_in) <= 60) {
          throw new BridgeError('QQ token request rejected', { retryable: response.status === 429 || response.status >= 500 || data.code === 100001 });
        }
        token = data.access_token; expires = clock() + Number(data.expires_in) * 1000;
        return token;
      } catch (error) {
        if (error instanceof BridgeError) throw error;
        throw new BridgeError('QQ token request failed', { retryable: true });
      }
    })().finally(() => { pending = undefined; });
    return pending;
  }
  async function gatewayInfo({ authorize = () => {} } = {}) {
    authorize();
    const accessToken = await getToken();
    authorize();
    let response;
    try {
      response = await send(`${apiOrigin}/gateway/bot`, { method: 'GET', purpose: 'provider', hosts: [new URL(apiOrigin).hostname],
        headers: { Authorization: `QQBot ${accessToken}`, 'X-Bot-Appid': config.qqAppId }, beforeConnect: authorize });
    } catch { throw new BridgeError('QQ Gateway discovery failed', { retryable: true }); }
    if (response.status === 401) { clearToken(); throw new BridgeError('QQ Gateway authentication rejected', { retryable: true }); }
    let data;
    try { data = JSON.parse(response.body.toString('utf8')); } catch { throw new BridgeError('Invalid QQ Gateway discovery response'); }
    if (response.status !== 200 || (data.code !== undefined && data.code !== 0) || typeof data.url !== 'string' || data.url.length > 2048) {
      throw new BridgeError('QQ Gateway discovery rejected', { retryable: response.status === 429 || response.status >= 500 });
    }
    const limit = data.session_start_limit;
    if (!limit || !Number.isSafeInteger(limit.remaining) || limit.remaining < 0 || !Number.isSafeInteger(limit.reset_after) || limit.reset_after < 0) {
      throw new BridgeError('Missing QQ Gateway connection quota');
    }
    return { accessToken, url: data.url, remaining: limit.remaining, resetAfter: limit.reset_after };
  }
  function clearToken() { token = undefined; expires = 0; }
  async function sendBody(message, body, { authorize = () => {}, stream = false, streamId, typing = false } = {}) {
    if (message.groupOpenid && (stream || typing)) throw new BridgeError('QQ group replies use ordinary messages.');
    const destination = qqDestination(config, message);
    if (message.providerMessageId && body.msg_id === message.id) body = {...body, msg_id: message.providerMessageId};
    authorize();
    const accessToken = await getToken();
    // Recheck the passive deadline after token refresh, immediately before the send.
    if (message.expires <= clock()) throw new BridgeError('QQ passive reply window expired');
    authorize();
    let response;
    try {
      response = await send(`${apiOrigin}/v2/${destination}/${stream ? 'stream_messages' : 'messages'}`, {
        purpose: 'provider', hosts: [new URL(apiOrigin).hostname], headers: { 'Authorization': `QQBot ${accessToken}`, 'Content-Type': 'application/json', 'X-Bot-Appid': config.qqAppId },
        body: Buffer.from(JSON.stringify(body)), beforeConnect: authorize
      });
    } catch (error) {
      if (error instanceof BridgeError && error.code === -32012) throw error;
      throw new BridgeError('QQ send acknowledgement unknown', { uncertain: true });
    }
    if (response.status === 401) { clearToken(); throw new BridgeError('QQ authentication rejected', { retryable: true }); }
    if (response.status === 429) throw new BridgeError('QQ rate limited', { retryable: true });
    if (response.status >= 500 || response.status === 408) throw new BridgeError('QQ send acknowledgement unknown', { uncertain: true });
    let data;
    try { data = JSON.parse(response.body.toString('utf8')); } catch { throw new BridgeError('QQ send acknowledgement unknown', { uncertain: true }); }
    if (response.status < 200 || response.status >= 300 || (data.err_code !== undefined && data.err_code !== 0) || (data.code !== undefined && data.code !== 0)) {
      throw new BridgeError('QQ send rejected', { data: { http_status: response.status,
        qq_code: Number.isSafeInteger(data.err_code) ? data.err_code : Number.isSafeInteger(data.code) ? data.code : null } });
    }
    if (typing) return true;
    if (typeof data.id !== 'string' || !data.id || data.id.length > 256 || (streamId && data.id !== streamId)) {
      throw new BridgeError('QQ send acknowledgement unknown', { uncertain: true });
    }
    return data.id;
  }
  async function sendReply(message, text, { msgSeq = 1, format = config.replyFormat || 'plain', authorize = () => {} } = {}) {
    plainText(text);
    if (!Number.isInteger(msgSeq) || msgSeq < 1 || msgSeq > 5 || !['plain', 'markdown'].includes(format)) throw new BridgeError('Invalid QQ reply options');
    return sendBody(message, { ...(format === 'markdown' ? { msg_type: 2, markdown: { content: text } } : { msg_type: 0, content: text }),
      msg_id: message.id, msg_seq: msgSeq }, { authorize });
  }
  function validateOwnerNotification(idempotencyKey, authorize) {
    if (config.outboundEnabled !== true || !/^[a-zA-Z0-9_-]{1,128}$/.test(config.ownerOpenid ?? '') ||
        !/^[a-f0-9]{64}$/.test(idempotencyKey ?? '') || typeof authorize !== 'function') throw new BridgeError('QQ owner notification is disabled or unbound');
  }
  async function sendOwnerMessage({text, idempotencyKey, authorize, format = config.replyFormat || 'plain'}) {
    plainText(text, 2000);
    if (!['plain','markdown'].includes(format)) throw new BridgeError('Invalid QQ notification format');
    return sendOwnerBody(format === 'markdown' ? {msg_type:2,markdown:{content:text}} : {msg_type:0,content:text}, {idempotencyKey,authorize});
  }
  async function sendOwnerBody(body, {idempotencyKey, authorize}) {
    validateOwnerNotification(idempotencyKey, authorize);
    authorize();
    const accessToken = await getToken();
    authorize();
    let response;
    try {
      response = await send(`${apiOrigin}/v2/users/${encodeURIComponent(config.ownerOpenid)}/messages`, {
        purpose:'provider', hosts:[new URL(apiOrigin).hostname],
        headers:{Authorization:`QQBot ${accessToken}`,'Content-Type':'application/json','X-Bot-Appid':config.qqAppId},
        // A real proactive request has no source message, event ID or passive sequence.
        body:Buffer.from(JSON.stringify(body)), beforeConnect:authorize
      });
    } catch { throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true}); }
    if (response.status === 401) { clearToken(); throw new OutboundRejection('provider_permission_denied'); }
    if (response.status === 403) throw new OutboundRejection('provider_permission_denied');
    if (response.status === 429) throw new OutboundRejection('provider_quota_exhausted');
    if (response.status >= 500 || response.status === 408) throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true});
    let data;
    try { data=JSON.parse(response.body.toString('utf8')); } catch { throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true}); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true});
    const codes=[data.err_code,data.code].filter(code=>code!==undefined);
    if (codes.some(code=>!Number.isSafeInteger(code))) throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true});
    if (response.status < 200 || response.status >= 300 || codes.some(code=>code!==0)) {
      throw new OutboundRejection(codes.includes(40034102) ? 'provider_permission_denied' : codes.includes(22009) ? 'provider_quota_exhausted' : 'provider_rejected');
    }
    if (typeof data.id !== 'string' || !data.id || data.id.length > 256) throw new BridgeError('QQ owner notification acknowledgement unknown', {uncertain:true});
    return data.id;
  }
  async function sendTyping(message, { msgSeq, authorize = () => {} } = {}) {
    if (!Number.isInteger(msgSeq) || msgSeq < 1 || msgSeq > 5) throw new BridgeError('Invalid QQ input sequence');
    return sendBody(message, { msg_type: 6, input_notify: { input_type: 1, input_second: 60 }, msg_id: message.id, msg_seq: msgSeq }, { authorize, typing: true });
  }
  async function sendStream(message, text, { msgSeq, index, streamId, done = false, authorize = () => {} } = {}) {
    plainText(text, 30000);
    if (!Number.isInteger(msgSeq) || msgSeq < 1 || msgSeq > 5 || !Number.isInteger(index) || index < 0 || index > 50 ||
        (streamId !== undefined && streamId !== null && (typeof streamId !== 'string' || !streamId || streamId.length > 256))) throw new BridgeError('Invalid QQ stream options');
    return sendBody(message, { input_mode: 'replace', input_state: done ? 10 : 1, content_type: 'markdown', content_raw: text,
      event_id: message.id, msg_id: message.id, msg_seq: msgSeq, index, ...(streamId ? { stream_msg_id: streamId } : {}) }, { authorize, stream: true, streamId });
  }
  async function uploadMedia(message,plan,{authorize=()=>{}}={}) {
    if(!qqRoute(config,message)||typeof message.id!=='string'||!message.id||message.expires<=clock())throw new BridgeError('QQ media reply binding is invalid');
    return uploadFile(plan, {destination:qqDestination(config,message),authorize, deadline:message.expires, validationId:message.id});
  }
  async function uploadOwnerMedia(plan,{authorize,idempotencyKey}={}) {
    validateOwnerNotification(idempotencyKey,authorize);
    // Local byte validation only; this identifier is never a QQ reply context.
    return uploadFile(plan,{destination:'users/'+encodeURIComponent(config.ownerOpenid),authorize,deadline:null,validationId:idempotencyKey});
  }
  async function uploadFile(plan,{destination,authorize,deadline,validationId}) {
    validateQqMedia({message_id:validationId,type:plan?.type,name:plan?.name,mime_type:plan?.mimeType,data:plan?.data});
    plan=await prepareQqUpload(plan,{authorize});
    authorize();const accessToken=await getToken();authorize();
    if(deadline!==null&&deadline<=clock())throw new BridgeError('QQ passive reply window expired');
    const body=Buffer.from(JSON.stringify({file_type:{image:1,audio:3,file:4}[plan.type],file_name:plan.name,file_data:plan.data,srv_send_msg:false}));
    let response;
    try{response=await(send.resourceRequester??send)(`${apiOrigin}/v2/${destination}/files`,{purpose:'provider',hosts:[new URL(apiOrigin).hostname],headers:{Authorization:`QQBot ${accessToken}`,'Content-Type':'application/json','X-Bot-Appid':config.qqAppId},body,beforeConnect:authorize});}
    catch(error){if(error instanceof BridgeError&&error.code===-32012)throw error;throw new BridgeError('QQ media upload acknowledgement unknown',{uncertain:true});}
    finally{body.fill(0);}
    if(response.status===401){clearToken();throw new BridgeError('QQ authentication rejected',{retryable:true});}
    if(response.status===429)throw new BridgeError('QQ rate limited',{retryable:true});
    if(response.status>=500||response.status===408)throw new BridgeError('QQ media upload acknowledgement unknown',{uncertain:true});
    let value;try{value=JSON.parse(response.body.toString('utf8'));}catch{throw new BridgeError('QQ media upload acknowledgement unknown',{uncertain:true});}
    if(response.status!==200||(value.code!==undefined&&value.code!==0)||(value.err_code!==undefined&&value.err_code!==0))throw new BridgeError('QQ media upload rejected',{data:{http_status:response.status,qq_code:Number.isSafeInteger(value.err_code)?value.err_code:Number.isSafeInteger(value.code)?value.code:null}});
    if(typeof value.file_info!=='string'||!value.file_info||value.file_info.length>16384||!Number.isSafeInteger(value.ttl)||value.ttl<0)throw new BridgeError('QQ media upload acknowledgement unknown',{uncertain:true});
    const limit=deadline??clock()+240000;
    return {fileInfo:value.file_info,uploadedExpires:value.ttl===0?limit:Math.min(limit,clock()+value.ttl*1000)};
  }
  async function sendMedia(message,plan,{msgSeq,authorize=()=>{}}={}) {
    if(!qqRoute(config,message)||typeof plan.fileInfo!=='string'||!plan.fileInfo||plan.fileInfo.length>16384||!Number.isSafeInteger(plan.uploadedExpires)||plan.uploadedExpires<=clock()||!Number.isInteger(msgSeq)||msgSeq<1||msgSeq>5)throw new BridgeError('QQ media reply binding or uploaded file expired');
    return sendBody(message,{msg_type:7,media:{file_info:plan.fileInfo},msg_id:message.id,msg_seq:msgSeq},{authorize});
  }
  async function sendOwnerMedia(plan,{idempotencyKey,authorize}={}) {
    validateOwnerNotification(idempotencyKey,authorize);
    const check=()=>{
      if(typeof plan?.fileInfo!=='string'||!plan.fileInfo||plan.fileInfo.length>16384||!Number.isSafeInteger(plan.uploadedExpires)||plan.uploadedExpires<=clock())throw new BridgeError('QQ owner uploaded file expired or invalid');
      authorize();
    };
    check();
    return sendOwnerBody({msg_type:7,content:' ',media:{file_info:plan.fileInfo}},{idempotencyKey,authorize:check});
  }
  return { sendReply, sendOwnerMessage, sendTyping, sendStream, uploadMedia, sendMedia, uploadOwnerMedia, sendOwnerMedia, gatewayInfo, clearToken };
}
export function createQqSender(config, send, clock = Date.now) {
  return createQqClient(config, send, clock).sendReply;
}
