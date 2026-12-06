import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function linuxBootId() {
  const id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!uuid.test(id)) throw new Error('Linux boot ID unavailable');
  return id;
}

// Called only after exclusive creation failed. The directory flock serializes
// competing recoveries. Newly created locks are always checked again under it.
export function recoverPreviousBoot(parent, file, bootId, assertPrivateFile) {
  const guard = fs.openSync(parent.path + '/.', fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    const held = spawnSync('/usr/bin/flock', ['--exclusive', '--timeout', '3', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', guard], timeout: 5000,
    });
    if (held.status !== 0) throw new Error('Unable to serialize lock recovery');
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      assertPrivateFile(stat, { maxBytes: 1024 });
      const lock = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (!uuid.test(lock.nonce) || !Number.isSafeInteger(lock.pid) || lock.pid < 1 ||
          !['tunnel', 'sites'].includes(lock.mode)) throw new Error('Invalid lock record');
      if (Object.hasOwn(lock, 'bootId')) {
        if (!uuid.test(lock.bootId) || lock.bootId === bootId) throw new Error('Lock belongs to current or unknown boot');
      } else {
        // Old releases recorded no boot ID. Require both inode timestamps to
        // predate the kernel boot; backdating the file alone cannot qualify it.
        const match = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
        if (!match || Math.max(stat.mtimeMs, stat.ctimeMs) >= Number(match[1]) * 1000) throw new Error('Unproven previous boot');
      }
      const current = fs.lstatSync(file);
      if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Lock changed during recovery');
      fs.unlinkSync(file);
      fs.fsyncSync(parent.fd);
    } finally { fs.closeSync(fd); }
  } finally { fs.closeSync(guard); }
}
