import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acquireModeLock } from '../src/bridge-mode.js';

const childFlag = '--lock-contender';
if (process.argv[2] === childFlag) {
  try {
    const release = acquireModeLock(process.argv[3], 'qq', 'fixture', 'tunnel');
    process.once('message', () => { release(); process.disconnect(); });
    process.send(true);
  } catch { process.send(false, () => process.disconnect()); }
} else {
  test('Linux reboot recovery elects one consumer and preserves current and legacy locks', {skip: process.platform !== 'linux'}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dot-boot-lock-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const file = path.join(dir, createHash('sha256').update('qq:fixture').digest('hex') + '.lock');
    const record = {nonce: randomUUID(), mode:'tunnel', pid:process.pid};
    fs.writeFileSync(file, JSON.stringify(record), {mode:0o600});
    assert.throws(() => acquireModeLock(dir, 'qq', 'fixture', 'sites'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), record);
    fs.writeFileSync(file, JSON.stringify({...record, bootId:randomUUID()}));
    const children = Array.from({length:4}, () => fork(fileURLToPath(import.meta.url), [childFlag, dir], {execArgv:[], stdio:['ignore','ignore','ignore','ipc']}));
    t.after(() => children.forEach(child => { if (child.connected) child.kill(); }));
    const exited = children.map(child => once(child,'exit'));
    const results = await Promise.all(children.map(child => once(child,'message').then(([won]) => won)));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(JSON.parse(fs.readFileSync(file)).bootId, fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim());
    assert.throws(() => acquireModeLock(dir, 'qq', 'fixture', 'sites'));
    children[results.indexOf(true)].send('release');
    await Promise.all(exited);
    assert.equal(fs.existsSync(file), false);
  });
}
