// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';

export class DotClient extends EventEmitter {
  constructor(binary) {
    super(); this.pending = new Map(); this.sequence = 0;
    this.child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    // Provider diagnostics never flow into user-visible logs.
    this.child.stderr.resume(); this.child.stdin.on('error', () => this.fail());
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.event === 'wake') { this.emit('wake'); return; }
        if (message.event === 'credentials') { this.emit('credentials', message.credentials); return; }
        if (message.event === 'diagnostic') { this.emit('diagnostic', message.diagnostic); return; }
        const pending = this.pending.get(message.id); if (!pending) return;
        this.pending.delete(message.id); clearTimeout(pending.timer);
        if (message.error) pending.reject(Object.assign(new Error(message.error.code), message.error));
        else pending.resolve(message.result);
      } catch { this.fail(); this.child.kill(); }
    });
    this.child.on('error', () => this.fail()); this.child.on('exit', () => { this.fail(); this.emit('stopped'); });
  }
  fail() {
    this.dead = true;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(Object.assign(new Error('dot_sidecar_unavailable'), { uncertain: true })); }
    this.pending.clear();
  }
  call(op, args = {}) {
    if (this.dead) return Promise.reject(new Error('dot_sidecar_unavailable'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.fail(); this.child.kill(); }, 55000);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ ...args, op, id }) + '\n');
    });
  }
  async close() {
    if (this.dead) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => this.child.kill(), 2000);
      this.child.once('exit', () => { clearTimeout(timer); resolve(); });
      this.child.stdin.end();
    });
  }
}
