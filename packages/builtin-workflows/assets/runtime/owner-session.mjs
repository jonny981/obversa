import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const [path, token, executable, ...args] = process.argv.slice(2);
const current = () => JSON.parse(readFileSync(path, 'utf8'));
function save(state, details = {}) {
  if (current().token !== token) return false;
  const temporary = path + '.' + token;
  writeFileSync(temporary, JSON.stringify({ token, state, at: Date.now(), ...details }) + '\n', { mode: 0o600 });
  renameSync(temporary, path);
  return true;
}

function ghostty() {
  let pid = process.ppid;
  while (pid > 1) {
    const row = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,command='], { encoding: 'utf8' }).stdout?.trim();
    const result = /^(\d+)\s+(.+)$/.exec(row ?? '');
    if (!result) break;
    if (result[2].includes('/Ghostty.app/Contents/MacOS/ghostty')) return pid;
    pid = Number(result[1]);
  }
}

if (save('open', { pid: process.pid, terminal: ghostty(), pane: process.env.OBVERSA_REVIEW_SURFACE })) {
  const child = spawn(executable, args, { stdio: 'inherit' });
  let closed = false;
  const ending = (state, details) => { if (!closed) { closed = true; save(state, details); } };
  process.once('SIGHUP', () => {
    ending('unfinished');
    child.kill('SIGTERM');
  });
  child.once('error', error => ending('launch-failed', { message: error.message }));
  child.once('close', (code, signal) => {
    ending(code === 0 || code === 75 || signal === 'SIGHUP' ? 'unfinished' : 'crashed',
      code === 0 || code === 75 || signal === 'SIGHUP' ? {} : { message: 'The session ended before your answer was saved.' });
    process.exitCode = code ?? (closed ? 0 : 1);
  });
}
