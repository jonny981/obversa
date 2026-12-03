import { expect, it } from 'vitest';
import { builderEvidence } from '../src/builder-evidence.js';

const layout = { allows: (path: string) => path.startsWith('test/unit/') && path.endsWith('.test.ts') };
const obligations = ['AC-2', 'rules:3', 'AC-4', 'rules:6', 'check:1'].map(id => ({ id }));
const report = (rows: unknown) => 'Notes\n```requirement-evidence\r\n' + JSON.stringify(rows) + '\r\n```';

it('preserves report rows and maps test, manual and open evidence to existing criterion numbers', () => {
  const parsed = builderEvidence(report([
    { id: 'rules:3', existing: { file: 'docs/existing text.md', quote: 'Known behavior' } },
    { id: 'AC-2', tests: [{ file: 'test/unit/setup.test.ts', cases: ['returns 429 only with no stored data'] }] },
    { id: 'AC-4', manual: 'Try the real dashboard later.' },
    { id: 'rules:6', open: 'Missing observed customer outcome.' },
  ]), obligations, layout);
  expect(parsed.problems).toEqual([]);
  expect(parsed.ids).toEqual(['AC-2', 'rules:3', 'AC-4', 'rules:6']);
  expect(parsed.count).toBe(6);
  expect(parsed.numberFor('rules:3')).toBe(5);
  expect(JSON.parse(parsed.testReport.split('\n')[1]!)).toEqual([
    { criterion: 2, file: 'test/unit/setup.test.ts', cases: ['returns 429 only with no stored data'] },
    { criterion: 4, manual: 'Try the real dashboard later.' },
    { criterion: 6, manual: 'Missing proof: Missing observed customer outcome.' },
  ]);
});

it('reports duplicate, missing, disallowed, unsafe and extra rows without discarding good rows', () => {
  const parsed = builderEvidence(report([
    { id: 'AC-2', tests: [{ file: 'test/live/setup.test.ts', cases: ['x'] }] },
    { id: 'rules:3', existing: { file: 'C:/docs/foo.md', quote: 'quote' } },
    { id: 'AC-4', manual: 'first' },
    { id: 'AC-4', manual: 'same ID twice' },
    { id: 'other', open: 'unexpected' },
  ]), [...obligations, { id: 'AC-7' }], layout);
  expect(parsed.problems.map(problem => problem.id)).toEqual(['AC-2', 'rules:3', 'AC-4', 'rules:6', 'AC-7']);
  expect(parsed.problems[0]!.reason).toContain('unrecognized requirement rows: other');
  expect(parsed.problems[1]!.reason).toContain('repository-relative file path');
  expect(parsed.problems[2]!.reason).toContain('received 2');
  expect(parsed.problems[3]!.reason).toContain('received 0');
  const malformed = builderEvidence(report([]) + '\n' + report([]), obligations, layout);
  expect(malformed.problems).toHaveLength(4);
  expect(malformed.problems[0]!.reason).toContain('exactly one requirement-evidence JSON array');
});

it('rejects unrelated keys in a test declaration rather than forwarding them to a runner', () => {
  const parsed = builderEvidence(report([
    { id: 'AC-1', tests: [{ file: 'test/unit/setup.test.ts', cases: ['x'], manual: 'skip this' }] },
  ]), [{ id: 'AC-1' }], layout);
  expect(parsed.problems).toHaveLength(1);
  expect(parsed.testReport).toBe('');
});
