// SPDX-License-Identifier: AGPL-3.0-only
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { readPrivateFile } from '../src/private-files.js';

try {
  const file = join(homedir(), '.dot-qq-bridge', 'native.env');
  const settings = parseEnv(readPrivateFile(file, { maxBytes: 32768 }).toString('utf8'));
  for (const [key, value] of Object.entries(settings)) process.env[key] ??= value;
  await import('./main.js');
} catch {
  console.error('Cannot read the private native.env. Run npm run native:setup or check its ownership and permissions.');
  process.exitCode = 1;
}
