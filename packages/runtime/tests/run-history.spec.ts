import { appendFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readRunHistory } from '../src/runtime/run-history.js';

const select = { build: { label: 'implement', node: 'build' }, outcome: { node: 'signoff', requestKind: 'ticket-outcome' }, finished: 'land' };
const day = (date: number) => new Date(2026, 11, date, 12).getTime();
const line = (event: object) => JSON.stringify({ ts: day(8), ...event }) + '\n';

it('reads the first dates and actual build attempts, and counts measured uncached usage by local day', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'run-history-'));
  try {
    const path = join(directory, 'run.jsonl');
    await writeFile(path, [
      { kind: 'run:start' },
      { kind: 'dag:node', node: 'build', phase: 'start' },
      { kind: 'job:start', label: 'implement', path: ['ticket', 'other'] },
      { kind: 'job:start', label: 'implement', path: ['ticket', 'build'] },
      { kind: 'dag:node', node: 'signoff', phase: 'done', outcome: { data: { input: { kind: 'different-request' } } } },
      { kind: 'engine:usage', usage: { kind: 'reported', inputTokens: 120, outputTokens: 20, cacheReadInputTokens: 60 } },
    ].map(line).join(''));
    const first = await readRunHistory(path, select);
    expect(first).toMatchObject({ startedAt: new Date(day(8)).toISOString(), builds: [new Date(day(8)).toISOString()], spent: 80 });
    expect(first.outcomeAt).toBeUndefined();
    await appendFile(path, [
      { kind: 'run:start' },
      { kind: 'dag:node', node: 'signoff', phase: 'done', outcome: { status: 'paused', data: { input: { kind: 'ticket-outcome' } } } },
      { kind: 'engine:usage', usage: { kind: 'unknown' } },
      { kind: 'engine:usage', usage: { kind: 'reported', inputTokens: 5, outputTokens: 1 }, ts: day(9) },
      { kind: 'engine:usage', usage: { kind: 'reported', inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 'missing' }, ts: day(9) },
      { kind: 'dag:node', node: 'land', phase: 'done', outcome: { status: 'fail' } },
      { kind: 'dag:node', node: 'land', phase: 'done', outcome: { status: 'pass' }, ts: day(9) },
    ].map(line).join(''));
    const next = await readRunHistory(path, select);
    expect(next).toMatchObject({ startedAt: first.startedAt, outcomeAt: new Date(day(8)).toISOString(), finishedAt: new Date(day(9)).toISOString(),
      builds: first.builds, spent: 86, daily: { '2026-12-08': { tokens: 80, incomplete: true }, '2026-12-09': { tokens: 6, incomplete: true } } });
    expect(first.spent).toBe(80);
    expect((await readRunHistory(path)).builds).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('waits for partial lines, counts a concurrent append once, and reloads a replaced record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'run-history-'));
  try {
    const path = join(directory, 'run.jsonl');
    const usage = (inputTokens: number) => line({ kind: 'engine:usage', usage: { kind: 'reported', inputTokens, outputTokens: 0 } });
    await writeFile(path, usage(12).slice(0, -1));
    expect((await readRunHistory(path)).spent).toBe(0);
    await appendFile(path, '\n' + usage(4));
    const reads = await Promise.all(Array.from({ length: 10 }, () => readRunHistory(path)));
    expect(reads.map(row => row.spent)).toEqual(Array(10).fill(16));
    await writeFile(path + '.next', usage(30));
    await rename(path + '.next', path);
    expect((await readRunHistory(path)).spent).toBe(30);
    await appendFile(path, 'broken\n');
    await expect(readRunHistory(path)).rejects.toThrow(SyntaxError);
    await writeFile(path, usage(4));
    expect((await readRunHistory(path)).spent).toBe(4);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
