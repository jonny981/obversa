import type { ReviewedCommit } from '../src/ticket-issue.js';
import { expect, it } from 'vitest';
import { block, branch, pass, renderBlockMermaid } from '../src/factory-block.js';

import { dag } from '../src/ticket-project.js';

const pick = block('pick', (id: number) => ({ id, involvement: id > 1 ? 'discuss' as const : 'direct' as const }));
const research = block('research', (ticket: { id: number }) => ({ notes: String(ticket.id) }));
const design = block('design', (input: { notes: string }) => ({ brief: input.notes }));
const build = block('build', (input: { brief: string }) => ({ commit: input.brief }));

it('runs a block alone, swaps research, and stops a spike after design', async () => {
  expect(await research.run({ id: 3 })).toEqual({ notes: '3' });
  const alternative = block('alternative', (ticket: { id: number }) => ({ notes: 'source ' + ticket.id }));
  expect(await dag(pick, alternative, design).run(3)).toEqual({ brief: 'source 3' });
  expect(await dag(pick, research, design, build).run(1)).toEqual({ commit: '1' });
  // @ts-expect-error the builder needs a brief, not a picked ticket.
  dag(pick, build);
});

it('selects a branch from an earlier typed output and carries the brief through pass', async () => {
  const discuss = block('discuss', (input: { brief: string }) => ({ brief: input.brief + ' agreed' }));
  const issue = dag(pick, research, design, branch(pick.output('involvement'), { discuss, direct: pass }), build);
  expect(renderBlockMermaid(issue)).toContain(' -->|direct| ');
  expect(renderBlockMermaid(dag(pick, research, design))).not.toContain('build');
  expect(await issue.run(1)).toEqual({ commit: '1' });
  expect(await issue.run(2)).toEqual({ commit: '2 agreed' });
  // @ts-expect-error the direct arm is required.
  branch(pick.output('involvement'), { discuss });
  // @ts-expect-error no such output.
  pick.output('size');
});

it('binds the private queue to the saved evidence and requires real signoff to land', async () => {
  const { composeTicket } = await import('../src/ticket-issue.js');
  const { run, fnJob } = await import('@obversa/runtime');
  const brief = { ticket: 'TEST', brief: 'Export a greeting.' };
  const result = { candidate: { ticket: 'TEST', base: 'base', tree: 'tree', commit: 'reviewed', destination: 'private' },
    brief: brief.brief, briefVersion: 'version', checks: [], evidence: 'Observed greeting.' };
  let approvals = 0, landed = 0;
  const stages = [
    { name: 'reviewed', job: fnJob('reviewed', async () => ({ status: 'pass', data: result })) },
    { name: 'signoff', job: fnJob('signoff', async () => { approvals++; return { status: 'paused' }; }) },
    { name: 'land', job: fnJob('land', async () => { landed++; return { status: 'pass' }; }) },
  ];
  const honest = composeTicket('issue', stages, 'input', ({ build, queueOutcome }) => dag(build, queueOutcome), brief);
  expect((await run(honest)).outcome.status).toBe('paused');
  expect(approvals).toBe(1);
  const forged = composeTicket('issue', stages, 'input', ({ build, queueOutcome }) => dag(build,
    block('change evidence', (value: ReviewedCommit) => ({ ...value, evidence: 'Made up.' })), queueOutcome), brief);
  expect((await run(forged)).outcome.status).toBe('fail');
  expect(approvals).toBe(1);
  expect(landed).toBe(0);
});
