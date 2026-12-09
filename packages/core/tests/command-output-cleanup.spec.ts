import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/command/process-tree.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/command/process-tree.ts')>('../src/command/process-tree.ts');
  return {
    ...actual,
    capturePipeOwnerProbe: vi.fn(() => ({ fileDescriptors: [], close() {} })),
    inspectAttemptMarkedProcesses: vi.fn(actual.inspectAttemptMarkedProcesses),
    inspectOwnedProcessTree: vi.fn(async () => []),
    inspectPipeHoldingProcesses: vi.fn(async () => []),
    measureOwnedProcessMemory: vi.fn(async () => 0),
    stopOwnedProcessTree: vi.fn(),
  };
});

import { inspectAttemptMarkedProcesses, stopOwnedProcessTree } from '../src/command/process-tree.ts';
import { runOwnedCommand, type OwnedCommandRequest } from '../src/command/run.ts';
import { exactPid, parentFixture, fixtureDirectory, fixturePids, isProcessAlive, waitForFixtureRecord } from './process-fixture.ts';

const ATTEMPT_ID = `sha256:${'3'.repeat(64)}` as const;
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    for (const pid of fixturePids(directory)) {
      try { process.kill(exactPid(pid), 'SIGKILL'); } catch {}
    }
  }
});

function request(directory: string): OwnedCommandRequest {
  return {
    executable: process.execPath,
    args: [parentFixture, 'flood-ignore', directory],
    cwd: import.meta.dirname,
    env: {},
    stdin: '',
    attemptId: ATTEMPT_ID,
    runId: 'output-cleanup',
    timeoutMs: 5_000,
    teardownGraceMs: 500,
    maxOutputBytes: 64,
    maxMemoryBytes: 512 * 1_024 * 1_024,
  };
}

describe.runIf(process.platform !== 'win32')('owned command output cleanup', () => {
  it.each([0, 1])('keeps the failed child result when the cleanup probe fails (exit %i)', async exitCode => {
    const directory = fixtureDirectory();
    directories.push(directory);
    vi.mocked(inspectAttemptMarkedProcesses).mockRejectedValueOnce(new Error('forced cleanup inspection failure'));
    vi.mocked(stopOwnedProcessTree).mockResolvedValueOnce([]);
    const running = runOwnedCommand({
      ...request(directory),
      args: ['-e', `process.stderr.write('timed out waiting for provider\\n', () => process.exit(${exitCode}))`],
    }, new AbortController().signal);
    if (exitCode === 0) {
      await expect(running).rejects.toMatchObject({ code: 'PROCESS_INSPECTION', message: 'forced cleanup inspection failure' });
    } else {
      const result = await running;
      expect(new TextDecoder().decode(result.stderr)).toBe('timed out waiting for provider\n');
      expect(result).toMatchObject({ exitCode, timedOut: false, aborted: false, remainingProcesses: [],
        cleanupInspection: { code: 'PROCESS_INSPECTION', message: 'forced cleanup inspection failure' } });
    }
  });

  it('keeps an unresolved teardown error ahead of a captured child failure', async () => {
    const directory = fixtureDirectory();
    directories.push(directory);
    const survivor = { pid: 123, parentPid: 1, processGroupId: 123, startedAt: 'fixture-survivor' };
    vi.mocked(inspectAttemptMarkedProcesses).mockRejectedValueOnce(new Error('forced cleanup inspection failure'));
    vi.mocked(stopOwnedProcessTree).mockResolvedValueOnce([survivor]);
    await expect(runOwnedCommand({ ...request(directory), args: ['-e', 'process.exitCode = 1'] }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'TEARDOWN_INCOMPLETE', remainingProcesses: [survivor] });
  });

  it('retains surviving detached descendants when output reaches its cap', async () => {
    const directory = fixtureDirectory();
    directories.push(directory);
    const cleanup = vi.mocked(stopOwnedProcessTree);
    cleanup.mockImplementation(async () => {
      const survivor = await waitForFixtureRecord(directory, 'grandchild');
      return [{
        pid: survivor.pid,
        parentPid: survivor.parentPid,
        processGroupId: survivor.pid,
        startedAt: 'fixture-survivor',
      }];
    });

    const running = runOwnedCommand(request(directory), new AbortController().signal);
    const survivor = await waitForFixtureRecord(directory, 'grandchild');
    await expect(running).rejects.toMatchObject({
      code: 'TEARDOWN_INCOMPLETE',
      remainingProcesses: expect.arrayContaining([
        expect.objectContaining({ pid: survivor.pid }),
      ]),
    });
    expect(isProcessAlive(survivor.pid)).toBe(true);

    try { process.kill(exactPid(survivor.pid), 'SIGKILL'); } catch {}
    await expect.poll(() => isProcessAlive(survivor.pid), { timeout: 5_000 }).toBe(false);
  });
});
