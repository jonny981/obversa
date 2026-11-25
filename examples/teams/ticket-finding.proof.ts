import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ticketDelivery } from '@obversa/builtin-workflows';
import { run } from '@obversa/runtime';
import { proofSeat } from './ticket-proof-seat.js';

const directory = await mkdtemp(join(tmpdir(), 'ticket-findings-'));
try {
  const repo = join(directory, 'repo');
  const cwd = join(directory, 'ticket');
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
  git('init', '-q', repo);
  git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '--detach', cwd);

  const requirement = 'Export the header as Day.';
  const advice = 'Consider naming other outputs consistently.';
  const location = { path: 'header.ts', startLine: 1, endLine: 1 };
  const findings = [
    { ...location, check: 'brief', requirement, issue: 'Header has the wrong value.', evidence: 'It says Night.', fix: 'Use Day.' },
    { ...location, check: 'quality', issue: 'The header keeps extra spaces.', evidence: 'The value contains spaces.', fix: 'Remove the padding.' },
    { ...location, check: 'cut', cut: 'Use the literal in the export.', safety: 'The module already exports a string.', unused: false,
      confidence: 'low', linesRemoved: 0 },
    { check: 'cut', cut: advice, safety: 'Naming alone would preserve the values.', unused: false, confidence: 'low', linesRemoved: 0 },
  ];
  const writer = proofSeat('writer', async (request, call) => {
    await writeFile(join(request.cwd!, 'header.ts'), call === 1 ? 'export const header = String(" Night ");\n' : 'export const header = "Day";\n');
    return 'Built.';
  });
  const reviewer = proofSeat('reader', (_, call) => JSON.stringify({
    findings: call === 1 ? findings : [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the named export.'],
  }));
  const decisionModel = proofSeat('unused', () => { throw new Error('Ticket routing must not invoke a decision model'); });
  let approval = '';
  const result = await run(ticketDelivery({
    ticket: 'DEMO-REVIEW', destination: 'demo intake', brief: requirement, memory: async () => '',
    loop: { body: writer, until: [{ kind: 'predicate', reason: 'header export exists', test: async ctx =>
      (await readFile(join(ctx.workspace.dir, 'header.ts'), 'utf8')).startsWith('export const header') }],
      review: reviewer, judge: decisionModel, max: 2 },
    signoff: async (_, question) => { approval = question; return { status: 'paused' }; },
    land: async () => { throw new Error('Approval is pending'); },
  }), { cwd });
  assert.equal(result.outcome.status, 'paused', JSON.stringify(result.outcome));
  assert.equal(writer.calls.length, 2);
  assert.equal(reviewer.calls.length, 2);
  assert.equal(decisionModel.calls.length, 0);
  const feedback = writer.calls[1]!.prompt;
  assert.match(feedback, /Header has the wrong value[\s\S]*The header keeps extra spaces[\s\S]*Use the literal in the export/);
  assert.doesNotMatch(feedback, /Consider naming other outputs consistently/);
  assert.match(approval, /Consider naming other outputs consistently/);
  assert.equal(await readFile(join(cwd, 'header.ts'), 'utf8'), 'export const header = "Day";\n');
  console.log(JSON.stringify({ status: 'pass', routedFindings: 3, builds: 2, decisionModelCalls: 0 }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
