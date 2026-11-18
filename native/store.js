// SPDX-License-Identifier: AGPL-3.0-only
import { Store } from '../src/store.js';
import { createHash } from 'node:crypto';

export function requestId(id) {
  const h = createHash('sha256').update('dot-qq-native/v1/' + id).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;
}
export class NativeStore extends Store {
  constructor(config) {
    super(config);
    this.db.exec(`CREATE TABLE IF NOT EXISTS native_jobs (
      id TEXT PRIMARY KEY, direction TEXT NOT NULL, state TEXT NOT NULL,
      payload TEXT NOT NULL, created INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0, error TEXT, remote_id TEXT);
      CREATE TABLE IF NOT EXISTS native_seen (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS native_sequences (id TEXT PRIMARY KEY, seq INTEGER NOT NULL);`);
    const columns = this.all('PRAGMA table_info(native_jobs)').map(c => c.name);
    if (!columns.includes('claimed_by')) this.db.exec('ALTER TABLE native_jobs ADD COLUMN claimed_by TEXT');
    if (!columns.includes('cache_bytes')) this.db.exec('ALTER TABLE native_jobs ADD COLUMN cache_bytes INTEGER NOT NULL DEFAULT 0');
    this.run("UPDATE native_jobs SET state='uncertain',error='interrupted_mutation' WHERE state='sending'");
  }
  meta(key) {
    const row = this.get('SELECT value FROM metadata WHERE key=?', 'native:' + key);
    return row ? this.vault.open(row.value, 'native:' + key) : null;
  }
  setMeta(key, value) {
    this.run('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'native:' + key, this.vault.seal(value, 'native:' + key));
  }
  bind(identity) {
    const previous = this.meta('identity');
    if (previous && ['account','room','dot','dot_member','owner','account_user'].some(k => previous[k] !== identity[k])) throw new Error('native_identity_changed');
    if (!previous) this.tx(() => { this.setMeta('identity', identity); this.setMeta('cursor', identity.baseline); this.setMeta('linked', identity.linked_at); });
  }
  capacity() {
    return this.get("SELECT count(*) n FROM native_jobs WHERE state IN ('pending','waiting','sending','uncertain')").n < this.config.queueLimit;
  }
  add(id, direction, payload, now) {
    this.run('INSERT OR IGNORE INTO native_jobs(id,direction,state,payload,created) VALUES (?,?,?,?,?)', id, direction, 'pending', this.vault.seal(payload, 'native-job:' + id), now);
  }
  job(id) {
    const row = this.get('SELECT * FROM native_jobs WHERE id=?', id);
    return row && { ...row, payload: this.vault.open(row.payload, 'native-job:' + id) };
  }
  save(job) { this.run('UPDATE native_jobs SET payload=? WHERE id=?', this.vault.seal(job.payload, 'native-job:' + job.id), job.id); }
  state(id, state, error = null, remoteId = null) { this.run('UPDATE native_jobs SET state=?,error=?,remote_id=COALESCE(?,remote_id) WHERE id=?', state, error, remoteId, id); }
  next(direction, now) { const row = this.get("SELECT id FROM native_jobs WHERE direction=? AND state='pending' AND next_at<=? ORDER BY created,rowid LIMIT 1", direction, now); return row && this.job(row.id); }
  reserveSequence(job) {
    // The global budget belongs to the source QQ message. A safe retry of the
    // same output part keeps its slot, even after a service restart.
    if (job.payload.replySeq != null) return job.payload.replySeq;
    const id = job.payload.context.id;
    return this.tx(() => {
      const seq = (this.get('SELECT seq FROM native_sequences WHERE id=?', id)?.seq ?? 0) + 1;
      if (seq > 5) return null;
      this.run('INSERT INTO native_sequences VALUES (?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq', id, seq);
      job.payload.replySeq = seq;
      this.save(job);
      return seq;
    });
  }
  counts() { return this.all('SELECT direction,state,count(*) count FROM native_jobs GROUP BY direction,state'); }
}
