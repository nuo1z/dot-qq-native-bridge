import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { privateMkdtempSync, cleanupPrivateFixture } from '@dot-bridge/core/platform/test-fixtures.js';
import { windowsWritePrivateFile } from '@dot-bridge/core/platform';
import { saveQqCredentials } from '../../src/credential-store.js';
import { readPrivateFile } from '../../src/private-files.js';
import { readServiceKey } from '../../src/tunnel-service-auth.js';
import { configure } from '../setup.js';

test('fresh installation creates private settings, passes CLI preflight, and preserves existing keys', t => {
  const home = privateMkdtempSync(path.join(os.tmpdir(), 'dot qq install '));
  cleanupPrivateFixture(t, home);
  const root = path.join(home, '.dot-qq-bridge'), appId = 'synthetic-install';
  const envFile = configure(appId, root);
  const settings = parseEnv(readPrivateFile(envFile).toString());
  const key = readServiceKey(settings.STORAGE_KEY_FILE);
  assert.equal(key.length, 43);
  assert.equal(settings.NATIVE_RETAIN_MCP, '0');
  assert.equal(settings.NATIVE_FORWARD_UNSOLICITED, '0');
  assert.throws(() => configure(appId, root), /already exists/);
  assert.equal(readServiceKey(settings.STORAGE_KEY_FILE), key);
  saveQqCredentials({appId, appSecret:'synthetic-install-secret', ownerOpenid:'fixture-owner', ownerEvidence:'official-qr-response'},
    {directory:root, expectedAppId:appId, profile:'tencent-sdk'});
  const credentials = Buffer.from(JSON.stringify({access_token:'synthetic.jwt.token', session_token:'synthetic'}));
  if (process.platform === 'win32') windowsWritePrivateFile(settings.DOT_CREDENTIALS_FILE, credentials);
  else fs.writeFileSync(settings.DOT_CREDENTIALS_FILE, credentials, {mode:0o600, flag:'wx'});
  const cli = fileURLToPath(new URL('../run.js', import.meta.url));
  const env = { ...process.env, HOME:home, USERPROFILE:home };
  for (const name of Object.keys(settings)) delete env[name];
  for (const [mode, expected] of [['--check', {configuration_ready:true, network_tested:false}], ['--status', {queue:[], linked:false}]]) {
    const result = spawnSync(process.execPath, [cli, mode], { env, encoding:'utf8', windowsHide:true });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
  fs.unlinkSync(envFile); fs.unlinkSync(settings.STORAGE_KEY_FILE);
  assert.throws(() => configure(appId, root), /original storage key/);
  assert.equal(fs.existsSync(settings.STORAGE_KEY_FILE), false);
});
