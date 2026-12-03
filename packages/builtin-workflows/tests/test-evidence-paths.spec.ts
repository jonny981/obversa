import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { concreteCases, isReportedCase, resolveTestPaths } from '../src/test-evidence-paths.js';

const layout = {
  allows: (file: string) => /(?:^|\/)test\/unit\/.+\.test\.ts$/.test(file),
  packageRoot: (file: string) => file.split('/test/unit/')[0],
};

describe('tracked test evidence', () => {
  it('resolves exact files and uniquely scoped aliases against the requested tree', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'obversa-evidence-paths-'));
    const git = (...argv: string[]) => execFileSync('git', ['-C', cwd, ...argv], { encoding: 'utf8' }).trim();
    function write(path: string) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), 'fixture');
    }
    try {
      git('init', '-q');
      write('workspace/one/test/unit/status.test.ts');
      write('workspace/two/test/unit/status.test.ts');
      write('workspace/two/test/unit/unique.test.ts');
      write('workspace/two/test/integration/remote.test.ts');
      symlinkSync('../test/unit/unique.test.ts', join(cwd, 'workspace/one/test/unit/linked.test.ts'));
      git('add', '--', '.');
      const tree = git('write-tree');
      write('workspace/extra/test/unit/not-checked.test.ts');
      rmSync(join(cwd, 'workspace/two/test/unit/unique.test.ts'));
      const resolve = resolveTestPaths(cwd, tree, layout);
      expect(resolve('workspace/one/test/unit/status.test.ts')).toBe('workspace/one/test/unit/status.test.ts');
      expect(resolve('test/unit/status.test.ts')).toBeUndefined();
      expect(resolve('test/unit/status.test.ts', 'Paths: workspace/two/src/check.ts')).toBe('workspace/two/test/unit/status.test.ts');
      expect(resolve('test/unit/status.test.ts', 'workspace/one/src/foo.ts workspace/two/src/foo.ts')).toBeUndefined();
      expect(resolve('test/unit/unique.test.ts')).toBe('workspace/two/test/unit/unique.test.ts');
      expect(resolve('test/unit/not-checked.test.ts')).toBeUndefined();
      expect(resolve('test/unit/linked.test.ts')).toBeUndefined();
      expect(resolve('workspace/one/test/unit/linked.test.ts')).toBeUndefined();
      expect(resolve('workspace/two/test/integration/remote.test.ts')).toBeUndefined();
      expect(resolve('../test/unit/unique.test.ts')).toBeUndefined();
      expect(resolve('C:/test/unit/unique.test.ts')).toBeUndefined();
      expect(() => resolveTestPaths(cwd, 'HEAD', layout)).toThrow(/tree/i);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('requires eligible files and exact nonempty case declarations', () => {
    expect(isReportedCase('test/unit/status.test.ts', ['shows status'], layout)).toBe(true);
    expect(isReportedCase('src/status.spec.ts', ['shows status'], layout)).toBe(false);
    expect(isReportedCase('test/unit/status.test.ts', [' '], layout)).toBe(false);
    expect(isReportedCase('../test/unit/status.test.ts', ['x'], { allows: () => true })).toBe(false);
  });

  it('expands literal named Vitest cases and leaves dynamic declarations unexpanded', () => {
    expect(concreteCases("it.each(['RATE_LIMITED', 'TIMEOUT'])('handles %s', () => {})", 'handles %s')).toEqual(['handles RATE_LIMITED', 'handles TIMEOUT']);
    expect(concreteCases("it.each([undefined, 'bad'])('retry time %s', () => {})", 'retry time %s')).toEqual(['retry time undefined', 'retry time bad']);
    expect(concreteCases("test.each(values)('handles %s', () => {})", 'handles %s')).toEqual(['handles %s']);
  });
});

const tupleSource = "it.each([['RATE_LIMITED', 429], ['TIMEOUT', 200]])('observes %s', () => {})";
it.each([['RATE_LIMITED', 429], ['TIMEOUT', 200]])('observes %s', () => {
  expect(concreteCases(tupleSource, 'observes %s')).toContain(expect.getState().currentTestName);
});
