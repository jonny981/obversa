import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { fnJob, run } from '@obversa/runtime';
import { checkedDoneList } from '../src/obligation-review.js';
import {
  obligationProofReview,
  type ProofInspection,
  type ProofObligation,
} from '../src/obligation-proof.js';

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const planned: ProofObligation = {
  id: 'AC-1',
  text: 'Support both delivery methods and report what was checked.',
  parts: [
    {
      id: 'service',
      description: 'The service supports mail.',
      kind: 'source',
      paths: ['src'],
      names: ['mail'],
    },
    {
      id: 'inventory',
      description: 'List both delivery methods in the report.',
      kind: 'report',
      names: ['mail', 'pickup'],
    },
    { id: 'case', description: 'The named delivery test passes.', kind: 'test', paths: ['tests'] },
    {
      id: 'old',
      description: 'The old route is gone.',
      kind: 'absence',
      path: 'src',
      literal: 'legacyRoute',
    },
    {
      id: 'feature',
      description: 'Document the optional switch when it exists.',
      kind: 'report',
      when: { path: 'src', literal: 'ENABLE_OPTION' },
    },
  ],
};
const observed: ProofInspection = {
  id: 'AC-1',
  verdict: 'met',
  parts: {
    service: { kind: 'source', path: 'src/app.ts', quote: 'const method = "mail"' },
    inventory: { kind: 'report', quote: 'Verified mail and pickup.' },
    case: { kind: 'test', file: 'tests/service.spec.mjs', cases: ['handles mail', 'handles pickup'] },
    old: { kind: 'absence' },
  },
};
async function fixture(
  report: string,
  rows: ProofInspection[] = [observed],
  runner: 'pass' | 'stale' | 'missing' | 'fail' = 'pass',
  plan: ProofObligation = planned,
) {
  const cwd = await mkdtemp(join(tmpdir(), 'public-obligation-proof-'));
  temporary.push(cwd);
  await mkdir(join(cwd, 'src'));
  await mkdir(join(cwd, 'tests'));
  await writeFile(join(cwd, 'src/app.ts'), 'export const method = "mail";');
  await writeFile(
    join(cwd, 'tests/service.spec.mjs'),
    "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('handles mail',()=>assert.equal(2+2,4)); test('handles pickup',()=>assert.ok(true));",
  );
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '.');
  const tree = git('write-tree');
  const calls: string[] = [];
  const review = obligationProofReview({
    doneList: async () => [plan],
    inspect: async () => rows,
    runTests: async (req) => {
      calls.push(req.file);
      const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', req.file], {
        cwd,
        encoding: 'utf8',
      });
      for (const title of req.cases) expect(output).toContain(' - ' + title);
      return {
        tree: runner === 'stale' ? 'other' : req.tree,
        file: req.file,
        cases: req.cases
          .slice(0, runner === 'missing' ? 1 : undefined)
          .map((title) => ({
            title,
            status: runner === 'fail' ? 'fail' : 'pass',
            output: title + ' actually executed',
          })),
      };
    },
  });
  const out = await run(
    fnJob('verify', async (ctx) => {
      const input = { ticket: 'TASK-1', brief: 'Delivery', projectRules: '' };
      const obligations = checkedDoneList(await review.doneList(input, ctx), 1);
      return {
        status: 'pass',
        data: await review.assess(
          {
            ...input,
            obligations,
            builderReport: report,
            firstBuilderReport: '',
            tree,
            firstTree: tree,
            diff: '',
            phase: 'discovery',
            checks: [],
            firstChecks: [],
            open: {},
            evidence: {},
            findings: [],
          },
          ctx,
        ),
      };
    }),
    { cwd },
  );
  expect(out.outcome.status, out.outcome.summary).toBe('pass');
  return { result: out.outcome.data as Awaited<ReturnType<typeof review.assess>>, calls };
}
it('retains all frozen parts across serialization and verifies the report, checked code, test cases and false condition', async () => {
  const { result, calls } = await fixture('Verified mail and pickup.');
  expect(result.evidence?.['AC-1']).toHaveLength(5);
  expect(result.examined).toEqual(['AC-1']);
  expect(calls).toEqual(['tests/service.spec.mjs']);
});
it('a genuine missing report entry remains open even when the source and tests pass', async () => {
  const { result } = await fixture('Verified mail.');
  expect(result.evidence?.['AC-1']).toBeUndefined();
  expect(result.missingEvidence?.[0]?.evidence).toContain('pickup');
  expect(result.examined).toContain('AC-1');
});
it.each(['stale', 'missing', 'fail'] as const)(
  'a %s test receipt cannot certify the obligation',
  async (mode) => {
    const { result } = await fixture('Verified mail and pickup.', [observed], mode);
    expect(result.evidence?.['AC-1']).toBeUndefined();
    expect(result.examined?.includes('AC-1')).toBe(mode === 'fail');
  },
);
it('holds an unsupported source, duplicate verdict, and unrelated source path', async () => {
  for (const rows of [
    [
      {
        ...observed,
        parts: {
          ...observed.parts,
          service: { kind: 'source' as const, path: 'src/app.ts', quote: 'invented' },
        },
      },
    ],
    [observed, observed],
    [
      {
        ...observed,
        parts: {
          ...observed.parts,
          service: {
            kind: 'source' as const,
            path: 'tests/service.spec.mjs',
            quote: 'registered cases',
          },
        },
      },
    ],
  ]) {
    const { result } = await fixture('Verified mail and pickup.', rows);
    expect(result.evidence?.['AC-1']).toBeUndefined();
    expect(result.examined).not.toContain('AC-1');
  }
});

it('requires a report that actually supplies the inventory', async () => {
  const quote = 'I did not list mail and pickup.';
  const { result } = await fixture(quote, [
    { ...observed, parts: { ...observed.parts, inventory: { kind: 'report', quote } } },
  ]);
  expect(result.evidence?.['AC-1']).toBeUndefined();
  expect(result.examined).not.toContain('AC-1');
});

it('grounds negative verdicts in the frozen part and the checked candidate', async () => {
  const observedFault: ProofInspection = {
    id: 'AC-1',
    part: 'service',
    verdict: 'not_met',
    reason: 'The service selects only mail.',
    source: { path: 'src/app.ts', quote: 'const method = "mail"' },
  };
  const { result } = await fixture('Report supplied', [observedFault]);
  expect(result.defects).toEqual([
    { id: 'AC-1', evidence: 'The service selects only mail.\nsrc/app.ts: const method = "mail"' },
  ]);
  const unverified = await fixture('Report supplied', [
    { ...observedFault, source: { path: 'src/app.ts', quote: 'invented' } },
  ]);
  expect(unverified.result.defects).toEqual([]);
  expect(unverified.result.examined).toEqual([]);
});

it('cannot reuse a source by reordering its JSON keys or a test group by swapping the case order', async () => {
  const sourcePart = { kind: 'source' as const, paths: ['src'], description: 'Checked source' };
  const testPart = { kind: 'test' as const, paths: ['tests'], description: 'Checked behavior' };
  const plan = {
    id: 'AC-1',
    text: 'Check each independent part.',
    parts: [
      { id: 'first', ...sourcePart },
      { id: 'second', ...sourcePart },
      { id: 'delivery', ...testPart },
      { id: 'collection', ...testPart },
    ],
  };
  const source = { kind: 'source' as const, path: 'src/app.ts', quote: 'const method = "mail"' };
  const test = {
    kind: 'test' as const,
    file: 'tests/service.spec.mjs',
    cases: ['handles mail', 'handles pickup'],
  };
  const { result } = await fixture(
    '',
    [
      {
        id: 'AC-1',
        verdict: 'met',
        parts: {
          first: source,
          second: { quote: source.quote, kind: 'source', path: source.path },
          delivery: test,
          collection: { ...test, cases: [...test.cases].reverse() },
        },
      },
    ],
    'pass',
    plan,
  );
  expect(result.evidence?.['AC-1']).toBeUndefined();
  expect(result.missingEvidence?.[0]?.evidence).toContain('second');
  expect(result.missingEvidence?.[0]?.evidence).toContain('collection');
});
