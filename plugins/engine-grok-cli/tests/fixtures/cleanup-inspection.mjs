// The child creates the marker just before it exits. Only the OS call used
// by the cleanup probe fails; startup, output capture and teardown stay real.
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';

const [executable, cwd] = process.argv.slice(2);
const marker = join(cwd, 'child-reported');
const fault = 'inspection failed: token=marker-SENSITIVE-123456';
let injected = false;
function failCleanupOnce() {
  if (injected || !existsSync(marker)) return;
  injected = true;
  throw Error(fault);
}
if (process.platform === 'darwin') {
  const original = childProcess.execFile;
  const execute = promisify(original);
  const wrapped = (...args) => original(...args);
  wrapped[promisify.custom] = async (file, ...args) => {
    if (file === '/usr/sbin/lsof') failCleanupOnce();
    return execute(file, ...args);
  };
  childProcess.execFile = wrapped;
} else {
  const list = fs.readdir;
  fs.readdir = async (path, ...args) => {
    if (path === '/proc') failCleanupOnce();
    return list(path, ...args);
  };
}
syncBuiltinESMExports();

const { GrokCliEngine } = await import('../../src/index.ts');
const engine = new GrokCliEngine({
  executable,
  version: '1.0.44',
  identity: { provider: 'xai', modelFamily: 'grok' },
  permissionMode: 'dontAsk',
});
try {
  await engine.run(
    { cwd, prompt: 'Review', model: 'grok' },
    () => {},
    new AbortController().signal,
  );
  throw Error('Expected failure');
} catch (error) {
  console.log(JSON.stringify({ kind: error.kind, message: error.message }));
}
