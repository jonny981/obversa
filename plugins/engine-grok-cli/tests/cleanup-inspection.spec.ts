import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'keeps the child timeout and adds a scrubbed cleanup note',
  () => {
    const cwd = mkdtempSync(join(tmpdir(), 'grok-inspection-'));
    try {
      const exe = join(cwd, 'grok');
      writeFileSync(
        exe,
        `#!/usr/bin/env node
if (process.argv.includes('--version')) console.log('grok 1.0.44');
else {
  require('node:fs').writeSync(2, 'timed out waiting for provider\\n');
  require('node:fs').writeFileSync('child-reported', '');
  process.exitCode = 1;
}`,
        { mode: 0o755 },
      );
      const driver = fileURLToPath(
        new URL('fixtures/cleanup-inspection.mjs', import.meta.url),
      );
      const raw = execFileSync(
        process.execPath,
        ['--import', 'tsx', driver, exe, cwd],
        {
          encoding: 'utf8',
          env: { ...process.env, GROK_HOME: cwd },
        },
      );
      const error = JSON.parse(raw);
      expect(error, raw).toMatchObject({ kind: 'timeout' });
      expect(error.message).toMatch(
        /timed out waiting for provider[\s\S]*cleanup inspection[\s\S]*inspection failed/i,
      );
      expect(error.message).not.toContain('marker-SENSITIVE');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);
