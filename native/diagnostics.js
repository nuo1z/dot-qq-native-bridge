// Only these values may cross from private RPC errors into service logs.
const LABELS = {
  operation: new Set(['local','api','session_refresh','primary_lookup','profile_lookup','stream_endpoint','messages','send','upload','file_metadata','room_verify','stream','stream_connect']),
  stage: new Set(['local','auth_wait','connection_acquire','dns','tcp_connect','connection_setup','tls_handshake','request_write','response_headers','response_status','response_body','stream_read','stream_write','stream_subscribe']),
  kind: new Set(['deadline_exceeded','canceled','connection_reset','connection_refused','broken_pipe','dns_failure','tls_certificate','tls_protocol','timeout','unexpected_eof','eof','connection_closed','http_challenge','http_status','response_schema','stream_disconnected','other']),
  protocol: new Set(['unknown','HTTP/1.0','HTTP/1.1','HTTP/2.0','websocket']),
  context_state: new Set(['none','deadline_exceeded','canceled'])
};
const TIMINGS = ['elapsed_ms','stage_elapsed_ms','auth_wait_ms','connection_idle_ms'];
const FLAGS = ['connection_observed','connection_reused','connection_pool_rotated','stream_ping_failed','stream_subscribed'];

export function safeDiagnostic(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [key, allowed] of Object.entries(LABELS)) if (allowed.has(value[key])) out[key] = value[key];
  for (const key of TIMINGS) if (Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 604800000) out[key] = value[key];
  for (const key of FLAGS) if (typeof value[key] === 'boolean') out[key] = value[key];
  if (Number.isSafeInteger(value.http_status) && value.http_status >= 100 && value.http_status <= 599) out.http_status = value.http_status;
  if (Number.isSafeInteger(value.stream_close_code) && (value.stream_close_code === -1 || (value.stream_close_code >= 1000 && value.stream_close_code <= 4999))) out.stream_close_code = value.stream_close_code;
  return out.operation && out.stage && out.kind ? out : null;
}

export function makeStreamDiagnosticLogger(log, clock = Date.now) {
  let last = null;
  return value => {
    const diagnostic = safeDiagnostic(value), now = clock();
    if (!diagnostic || (last !== null && now - last < 60000)) return;
    last = now;
    log({event:'dot_stream_failed',timestamp:new Date(now).toISOString(),diagnostic});
  };
}
