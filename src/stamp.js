import { closeSync, fstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';

function stamp(line) {
  if (!line.startsWith('{')) return line;
  const rest = line.slice(1);
  return `{"_ts":${Date.now()}${/^\s*}/.test(rest) ? '' : ','}${rest}`;
}

// EPERM: on macOS a group whose only member is an unreaped zombie answers EPERM. It is not gone until reaped.
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; if (err.code === 'EPERM') return true; throw err; }
}

const [path, pidArg] = process.argv.slice(2);
const pid = Number(pidArg);
const spool = openSync(path, 'r');
const buffer = Buffer.alloc(64 * 1024);
const decoder = new StringDecoder('utf8');
let offset = 0;
let pending = '';
let deadline = Infinity;

try {
  for (;;) {
    const groupGone = !pid || !alive(-pid);
    // Children can outlive the agent and keep writing. Give them a bounded grace period.
    if (!groupGone && deadline === Infinity && !alive(pid)) deadline = Date.now() + 2000;
    const done = groupGone || Date.now() >= deadline;
    const end = fstatSync(spool).size;
    while (offset < end) {
      const read = readSync(spool, buffer, 0, Math.min(buffer.length, end - offset), offset);
      offset += read;
      const lines = decoder.write(buffer.subarray(0, read)).split('\n');
      if (lines.length === 1) {
        pending += lines[0];
      } else {
        lines[0] = pending + lines[0];
        pending = lines.pop();
        writeFileSync(1, lines.map(stamp).join('\n') + '\n');
      }
    }
    if (done) break;
    await delay(25);
  }
  pending += decoder.end();
  if (pending) writeFileSync(1, stamp(pending));
} finally {
  closeSync(spool);
  unlinkSync(path);
}
