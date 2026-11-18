// SPDX-License-Identifier: AGPL-3.0-only
import path from 'node:path';
import { readQqCredentials } from '../src/credential-store.js';
import { readServiceKey } from '../src/tunnel-service-auth.js';
import { readPrivateFile, openPrivateDirectory } from '../src/private-files.js';

export function readNativeConfig(env = process.env) {
  for (const key of ['QQ_APP_ID','QQ_CREDENTIALS_FILE','STORAGE_KEY_FILE','BRIDGE_LOCK_DIRECTORY','NATIVE_DATABASE_PATH','DOT_CREDENTIALS_FILE','DOT_SIDECAR_BINARY']) {
    if (!env[key] || (key !== 'QQ_APP_ID' && !path.isAbsolute(env[key]))) throw new Error('Missing or nonabsolute ' + key);
  }
  if (env.DATABASE_PATH && path.resolve(env.NATIVE_DATABASE_PATH) === path.resolve(env.DATABASE_PATH)) throw new Error('Native mode requires a separate database');
  if (env.NATIVE_FORWARD_UNSOLICITED && !['0','1'].includes(env.NATIVE_FORWARD_UNSOLICITED)) throw new Error('Invalid native forwarding setting');
  if (env.NATIVE_RETAIN_MCP && !['0','1'].includes(env.NATIVE_RETAIN_MCP)) throw new Error('Invalid MCP compatibility setting');
  if (env.NATIVE_REPLY_FORMAT && !['plain','markdown'].includes(env.NATIVE_REPLY_FORMAT)) throw new Error('Invalid native QQ reply format');
  const credentials = JSON.parse(readPrivateFile(env.DOT_CREDENTIALS_FILE, { maxBytes: 32768 }).toString('utf8'));
  if (typeof credentials.access_token !== 'string' || credentials.access_token.split('.').length !== 3 || typeof credentials.session_token !== 'string' || !credentials.session_token) throw new Error('ChatGPT web credentials required');
  const qqApiProfile = env.QQ_API_PROFILE || 'tencent-sdk';
  const qq = readQqCredentials(env.QQ_CREDENTIALS_FILE, { expectedAppId: env.QQ_APP_ID, profile: qqApiProfile });
  return {
    config: { ...qq, qqAppId: env.QQ_APP_ID, qqApiProfile, principal: 'native-owner', authMode: 'native', bridgeMode: 'native',
      dbPath: path.resolve(env.NATIVE_DATABASE_PATH), storageKey: Buffer.from(readServiceKey(env.STORAGE_KEY_FILE), 'base64url').toString('base64'),
      qqTransport: 'gateway', gatewayHosts: (env.QQ_GATEWAY_ALLOWED_HOSTS || 'api.sgroup.qq.com').split(',').map(s => s.trim()),
      leaseMs: 60000, replyTtlMs: 240000, queueLimit: 100, inboundPerMinute: 10,
      outboundEnabled: true, forwardUnsolicited: env.NATIVE_FORWARD_UNSOLICITED === '1',
      replyFormat: env.NATIVE_REPLY_FORMAT || 'markdown', stagedBytesLimit: 64 * 1024 * 1024 },
    credentials, binary: env.DOT_SIDECAR_BINARY, lockDirectory: env.BRIDGE_LOCK_DIRECTORY,
    expectedAccount: env.DOT_EXPECTED_ACCOUNT || '', expectedRoom: env.DOT_EXPECTED_ROOM || ''
  };
}
export function prepareDataDirectory(config) { openPrivateDirectory(path.dirname(config.dbPath), { create: true }).close(); }
