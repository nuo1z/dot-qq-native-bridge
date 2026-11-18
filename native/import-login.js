// SPDX-License-Identifier: AGPL-3.0-only
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openPrivateDirectory } from '../src/private-files.js';
import { windowsWritePrivateFile } from '@dot-bridge/core/platform';

export function isExtensionOrigin(origin) {
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin) || /^moz-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(origin);
}

export async function startLoginImport(destination, { ttlMs = 600000 } = {}) {
  if (!path.isAbsolute(destination)) throw new Error('absolute_private_destination_required');
  if (fs.existsSync(destination)) throw new Error('credential_destination_already_exists');
  const parent = openPrivateDirectory(path.dirname(destination), { create: true });
  const token = randomBytes(32).toString('base64url');
  let used = false, timer, closing;
  function close() {
    clearTimeout(timer);
    closing ??= new Promise(resolve => server.close(resolve));
    return closing;
  }
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    const permittedOrigin = isExtensionOrigin(origin);
    if (permittedOrigin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Cache-Control', 'no-store');
    if (!permittedOrigin || req.url !== '/credentials' || req.headers.host !== `127.0.0.1:${server.address().port}`) { res.writeHead(403).end(); return; }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Dot-Bridge-Token');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.writeHead(204).end(); return;
    }
    const candidate = Buffer.from(req.headers['x-dot-bridge-token'] || '');
    if (used || req.method !== 'POST' || candidate.length !== token.length || !timingSafeEqual(candidate, Buffer.from(token))) { res.writeHead(403).end(); return; }
    used = true; // Reserve before reading; a failed import requires a fresh pairing.
    try {
      let size = 0; const chunks = [];
      for await (const chunk of req) { size += chunk.length; if (size > 32768) throw Error(); chunks.push(chunk); }
      const raw = Buffer.concat(chunks); let saved;
      try { saved = JSON.parse(raw.toString()); } finally { raw.fill(0); chunks.forEach(b => b.fill(0)); }
      if (typeof saved.access_token !== 'string' || saved.access_token.split('.').length !== 3 || typeof saved.session_token !== 'string' || !saved.session_token || Object.keys(saved).length !== 2) throw Error();
      const bytes = Buffer.from(JSON.stringify(saved));
      try {
        if (process.platform === 'win32') windowsWritePrivateFile(destination, bytes);
        else {
          const fd = fs.openSync(`${parent.path}/${path.basename(destination)}`, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
          try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.fsyncSync(parent.fd);
        }
      } finally { bytes.fill(0); }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"saved":true}');
    } catch { res.writeHead(400).end('{"saved":false}'); }
    finally { close(); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.timeout = 15000;
  try {
    await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  } catch (error) { parent.close(); throw error; }
  server.once('close', () => parent.close());
  timer = setTimeout(close, ttlMs);
  return { url: `http://127.0.0.1:${server.address().port}/#${token}`, close };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const importer = await startLoginImport(path.resolve(process.argv[2] || 'runtime/native-login/chatgpt.json'));
    process.stdout.write('在本机 Firefox 或 Chrome 加载 native/login-extension，点击扩展并粘贴下方配对地址（十分钟有效）：\n' + importer.url + '\n');
    process.once('SIGINT', importer.close); process.once('SIGTERM', importer.close);
  } catch { process.stderr.write('无法准备私有凭据文件。请检查目录权限或选择尚不存在的目标文件。\n'); process.exitCode = 1; }
}
