import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { builderEvidence, obligationProofReview, resolveTestPaths, type TestEvidenceLayout } from '@obversa/builtin-workflows';
import { fnJob, run } from '@obversa/runtime';

const exec = promisify(execFile);
const cwd = await mkdtemp(join(tmpdir(), 'obversa-portable-proof-'));
const file = 'project/test/unit/status.test.mjs';
const title = 'the public read returns the cached value';
const layout: TestEvidenceLayout = {
  allows: path => path.startsWith('project/test/unit/') && path.endsWith('.test.mjs'),
};
const report = '```requirement-evidence\n' + JSON.stringify([{ id: 'AC-1', tests: [{ file, cases: [title] }] }]) + '\n```';
let executedCases = 0;
try {
  await mkdir(join(cwd, 'project/test/unit'), { recursive: true });
  await writeFile(join(cwd, 'project/status.mjs'), 'export const read = () => 200;\n');
  await writeFile(join(cwd, file), [
    "import assert from 'node:assert/strict';", "import test from 'node:test';",
    "import { read } from '../../status.mjs';", `test(${JSON.stringify(title)}, () => assert.equal(read(), 200));`,
  ].join('\n'));
  await exec('git', ['init', '-q'], { cwd });
  await exec('git', ['add', '--', '.'], { cwd });
  const tree = (await exec('git', ['write-tree'], { cwd })).stdout.trim();
  const resolveFile = resolveTestPaths(cwd, tree, layout);
  assert.equal(resolveFile('test/unit/status.test.mjs'), file);
  assert.equal(resolveFile('../test/unit/status.test.mjs'), undefined);
  const review = obligationProofReview({
    expectedCriteria: 1,
    async doneList() {
      return [{ id: 'AC-1', text: 'The public read returns the cached value.',
        parts: [{ id: 'read-behavior', kind: 'test', description: 'The public read returns the cached value.', paths: [file] }] }];
    },
    async inspect() {
      return [{ id: 'AC-1', verdict: 'met', parts: { 'read-behavior': { kind: 'test', file, cases: [title] } } }];
    },
    checkBuilderReport: (text, obligations) => builderEvidence(text, obligations, layout).problems,
    async runTests(request, ctx) {
      assert.equal(resolveTestPaths(ctx.workspace.dir, request.tree, layout)(request.file), file);
      assert.deepEqual(request.cases, [title]);
      const literal = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const { stdout } = await exec(process.execPath, ['--test', '--test-reporter=tap',
        '--test-name-pattern', '^' + literal + '$', file], { cwd: ctx.workspace.dir, signal: ctx.signal });
      assert.match(stdout, /^# pass 1$/m);
      assert.match(stdout, /^ok 1 - the public read returns the cached value$/m);
      executedCases++;
      return { tree: request.tree, file, cases: [{ title, status: 'pass', output: stdout }] };
    },
  });
  const result = await run(fnJob('Verify ticket evidence from the packed package', async ctx => {
    const source = { ticket: 'TEST-1', brief: 'The public read returns the cached value.', projectRules: '' };
    const obligations = await review.doneList(source, ctx);
    assert.deepEqual(review.checkBuilderReport?.(report, obligations), []);
    assert.equal(review.checkBuilderReport?.('', obligations).length, 1);
    const proof = await review.assess({ ...source, tree, firstTree: tree, builderReport: report,
      firstBuilderReport: report, diff: '', phase: 'discovery', obligations, findings: [], open: {},
      evidence: {}, checks: [], firstChecks: [] }, ctx);
    assert.deepEqual(Object.keys(proof.evidence ?? {}), ['AC-1']);
    assert.deepEqual(proof.missingEvidence, []);
    return { status: 'pass' };
  }), { cwd });
  assert.equal(result.outcome.status, 'pass', result.outcome.summary);
  assert.equal(executedCases, 1);
  console.log(JSON.stringify({ status: 'pass', executedCases }));
} finally {
  await rm(cwd, { recursive: true, force: true });
}
