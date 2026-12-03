import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ClaudeCliEngine } from '../src/index.js';

let dir: string;
let bin: string;
const id = 'f9130555-6894-4e97-921b-eef2b6968f8a';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'session-'));
  bin = join(dir, 'claude');
  copyFileSync(new URL('./fixtures/claude-cli.mjs', import.meta.url), bin);
  chmodSync(bin, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function attempt(sessionHandle: string | null | undefined, scenario: string, requireSessionContinuation = false) {
  return new ClaudeCliEngine({ cliBinary: bin }).run(
    {
      prompt: 'handover',
      cwd: dir,
      sessionHandle,
      requireSessionContinuation,
      env: { OBVERSA_TEST_SESSION: scenario, OBVERSA_TEST_CLAUDE_CALLS: join(dir, 'calls') },
    },
    () => {},
    new AbortController().signal
  );
}
function calls(): { args: string[]; stdin: string }[] {
  return readFileSync(join(dir, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'model');
}
it('retains and resumes the named session on explicit request', async () => {
  const fresh = await attempt(null, 'continue');
  expect(fresh.sessionHandle).toBe(id);
  const next = await attempt(id, 'continue');
  expect(next.sessionHandle).toBe(id);
  expect(calls()[1]!.args).toContain('--resume');
  expect(calls()[1]!.args).toContain(id);
  expect(calls()[1]!.stdin).toBe('handover');
  expect(fresh.sessionContext).toEqual({ usedTokens: 11, limitTokens: 100 });
});
it('restarts with the same handover only after the CLI proves the session is missing', async () => {
  const fresh = await attempt(id, 'missing');
  expect(fresh.sessionFallback).toBe('missing');
  expect(calls().map((c) => c.args.includes('--resume'))).toEqual([true, false]);
  expect(calls().map((c) => c.stdin)).toEqual(['handover', 'handover']);
});
it('never starts another process after partial work', async () => {
  await expect(attempt(id, 'partial')).rejects.toThrow();
  expect(calls()).toHaveLength(1);
});
it('reports a missing required session without starting another model turn', async () => {
  await expect(attempt(id, 'missing', true)).rejects.toThrow();
  expect(calls()).toHaveLength(1);
});
