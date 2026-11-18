import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { privateMkdtempSync, cleanupPrivateFixture } from '@dot-bridge/core/platform/test-fixtures.js';
import { startLoginImport, isExtensionOrigin } from '../import-login.js';
import { readPrivateFile } from '../../src/private-files.js';

for (const origin of ['chrome-extension://'+'a'.repeat(32), 'moz-extension://01234567-89ab-cdef-0123-456789abcdef']) {
test(`one-time login importer checks origin/token and saves private credentials: ${origin.split(':')[0]}`,async t=>{
 const directory=privateMkdtempSync(path.join(os.tmpdir(),'dot-login-test-'));cleanupPrivateFixture(t,directory);
 const file=path.join(directory,'credentials.json');const importer=await startLoginImport(file);const u=new URL(importer.url);
 try {
  const body=JSON.stringify({access_token:'synthetic.jwt.token',session_token:'synthetic-session'});
  let response=await fetch(u.origin+'/credentials',{method:'POST',headers:{Origin:'https://evil.example','X-Dot-Bridge-Token':u.hash.slice(1)},body});
  assert.equal(response.status,403);assert.equal(fs.existsSync(file),false);
  response=await fetch(u.origin+'/credentials',{method:'POST',headers:{Origin:origin,'X-Dot-Bridge-Token':'wrong'},body});
  assert.equal(response.status,403);assert.equal(fs.existsSync(file),false);
  response=await fetch(u.origin+'/credentials',{method:'POST',headers:{Origin:origin,'X-Dot-Bridge-Token':u.hash.slice(1)},body});
  assert.equal(response.status,200);assert.deepEqual(JSON.parse(readPrivateFile(file)),JSON.parse(body));
 }finally{await importer.close(); await importer.close();}
});
}
test('extension-origin guard rejects null, web, suffix tricks, paths and malformed UUIDs',()=>{
 for(const value of ['', 'null','https://chatgpt.com','moz-extension://bad','moz-extension://01234567-89ab-cdef-0123-456789abcdef.evil.example','moz-extension://01234567-89ab-cdef-0123-456789abcdef/path','chrome-extension://'+'a'.repeat(32)+'.evil.example']) assert.equal(isExtensionOrigin(value),false);
});
