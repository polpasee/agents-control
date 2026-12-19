import { execFile } from 'node:child_process';

// While Drain is on the Mac stays awake with the lid closed. Only `pmset disablesleep` does that, and it needs root:
// the owner adds a sudoers rule for exactly these two commands, e.g. in /etc/sudoers.d/ct-agents
//   your_username ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1
// Without the rule `sudo -n` fails at once (no prompt), this warns, and Drain works as before.
export const keepAwake = (on, run = execFile) =>
  run('sudo', ['-n', '/usr/bin/pmset', '-a', 'disablesleep', on ? '1' : '0'], (err) => {
    if (err) console.warn(`keep-awake: could not set disablesleep ${on ? 1 : 0} (${err.message.trim()})`);
  });
