// SPDX-License-Identifier: AGPL-3.0-only
import { constants, closeSync, existsSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { windowsWritePrivateFile } from '@dot-bridge/core/platform';
import { openPrivateDirectory } from '../src/private-files.js';
import { readServiceKey } from '../src/tunnel-service-auth.js';

function writeNew(target, value) {
  const directory = openPrivateDirectory(dirname(target));
  try {
    if (process.platform === 'win32') return windowsWritePrivateFile(target, Buffer.from(value));
    const fd = openSync(join(directory.path, basename(target)), constants.O_WRONLY | constants.O_CREAT |
      constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncSync(directory.fd);
  } finally { directory.close(); }
}

export function configure(appId, directory = join(homedir(), '.dot-qq-bridge')) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(appId || '')) throw Error('Pass your QQ bot AppID as the only argument.');
  const root = resolve(directory);
  const binary = fileURLToPath(new URL('./bin/dot-sidecar' + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
  const db = join(root, 'state', 'native.sqlite');
  const key = join(root, 'storage.key');
  const env = join(root, 'native.env');
  if (existsSync(env)) throw Error('native.env already exists; existing settings were preserved.');
  const values = {
    QQ_APP_ID: appId, QQ_API_PROFILE: 'tencent-sdk', QQ_CREDENTIAL_DIRECTORY: root,
    QQ_CREDENTIALS_FILE: join(root, 'credentials.json'), STORAGE_KEY_FILE: key,
    BRIDGE_LOCK_DIRECTORY: join(root, 'locks'), NATIVE_DATABASE_PATH: db,
    DOT_CREDENTIALS_FILE: join(root, 'chatgpt.json'), DOT_SIDECAR_BINARY: binary,
    NATIVE_REPLY_FORMAT: 'markdown', NATIVE_FORWARD_UNSOLICITED: '0', NATIVE_RETAIN_MCP: '0'
  };
  // Single quotes and backticks both preserve Windows path separators in
  // Node's dotenv parser. The private-file API requires native, canonical paths.
  const lines = Object.entries(values).map(([name, value]) => {
    const quote = value.includes("'") ? '`' : "'";
    if (value.includes(quote) || /[\r\n]/.test(value)) throw Error('Unsupported delimiter or newline in configuration path.');
    return name + '=' + quote + value + quote;
  });
  for (const target of [root, dirname(db), values.BRIDGE_LOCK_DIRECTORY]) openPrivateDirectory(target, { create: true }).close();
  if (!existsSync(key)) {
    if (existsSync(db)) throw Error('Existing database requires its original storage key.');
    writeNew(key, randomBytes(32).toString('base64url'));
  }
  readServiceKey(key);
  writeNew(env, lines.join('\n') + '\n');
  return env;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw Error('Usage: npm run native:setup -- YOUR_QQ_APP_ID');
    console.log('Created private configuration:', configure(process.argv[2]));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
