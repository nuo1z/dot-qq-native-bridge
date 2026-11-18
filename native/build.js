// SPDX-License-Identifier: AGPL-3.0-only
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sidecar = fileURLToPath(new URL('./sidecar/', import.meta.url));
mkdirSync(new URL('./bin/', import.meta.url), { recursive: true });
const name = (process.env.GOOS || process.platform) === 'windows' ||
  (!process.env.GOOS && process.platform === 'win32') ? 'dot-sidecar.exe' : 'dot-sidecar';
const result = spawnSync('go', ['build', '-trimpath', '-buildvcs=false', '-o', '../bin/' + name, '.'],
  { cwd: sidecar, stdio: 'inherit', windowsHide: true });
if (result.error) console.error('Go could not be started. Install the Go version specified in native/sidecar/go.mod.');
process.exitCode = result.status ?? 1;
