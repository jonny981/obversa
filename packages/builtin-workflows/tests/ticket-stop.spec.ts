import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCallbackClient, run, type AgentRequest, type TeamSeat } from '@obversa/runtime';
import { ticketDelivery, type TicketDeliveryConfig } from '../src/ticket-delivery.js';
import { scriptedEngine, seat } from './scripted-engine.js';

async function worktree(test: (cwd: string, recordTo: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ticket-stop-'));
  try {
    const repo = join(dir, 'repo');
    const cwd = join(dir, 'candidate');
    const git = (...args: string[]) => execFileSync('git', args);
    git('init', '-q', repo);
    git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
    git('-C', repo, 'worktree', 'add', '-q', '--detach', cwd);
    await test(cwd, join(dir, 'run.jsonl'));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function measured(name: string, reply: (req: AgentRequest, n: number) => string | Promise<string>) {
  const fixture = scriptedEngine(name, [reply]);
  const engine: TeamSeat['engine'] = { name, async run(...args) {
    const result = await fixture.run(...args);
    const usage = { kind: 'reported' as const, inputTokens: 4, outputTokens: 1 };
    args[1]({ type: 'usage', usage, model: name + '-model' });
    return { ...result, usage };
  } };
  return { ...seat(engine, name), calls: fixture.calls };
}

function team(report: (round: number) => string[], until: TicketDeliveryConfig['loop']['until'] = [{ command: process.execPath, args: ['-e', ''] }], repeatTree = false) {
  const body = measured('body', async (req, n) => { await writeFile(join(req.cwd!, 'report'), String(repeatTree ? n % 3 : n)); return 'Done'; });
  const review = measured('review', (_, n) => JSON.stringify({ findings: report(n) }));
  const judge = measured('judge', () => { throw new Error('Unexpected decision call'); });
  const job = ticketDelivery({
    reviewKind: 'correctness', ticket: 'T', destination: 'local', brief: 'Produce a report', memory: async () => '',
    loop: { body, until, review, judge },
    signoff: async () => ({ status: 'pass' }), land: async () => ({ status: 'pass' }),
  });
  return { job, body, review, judge };
}

it('asks a person after two rounds without a new low and uses the saved answer to grant another repair', () => worktree(async (cwd, recordTo) => {
  const { job, body, judge } = team(n => n <= 3 ? ['Distinct issue ' + n] : []);
  const callbacks = createCallbackClient();
  const options = { cwd, recordTo, callbacks, budget: 500 };
  const paused = await run(job, options);
  expect(paused.outcome.status, JSON.stringify(paused.outcome)).toBe('paused');
  expect(body.calls).toHaveLength(3);
  expect(judge.calls).toHaveLength(0);
  const [question] = await callbacks.listPending();
  expect(question?.gateId).toBe('continue ticket repairs');
  const claim = await callbacks.claim(question!.requestId, 'owner');
  if (!claim.ok) throw new Error('Could not claim approval');
  const answered = await callbacks.submit(question!.requestId, claim.claimToken, 'owner', question!.digest, { approved: true });
  expect(answered.ok).toBe(true);
  const resumed = await run(job, { ...options, resume: true });
  expect(resumed.outcome.status, JSON.stringify(resumed.outcome)).toBe('pass');
  expect(body.calls).toHaveLength(4);
  expect(judge.calls).toHaveLength(0);
}), 30_000);

it('pauses at a real token ceiling and accounts for the earlier calls on restart', () => worktree(async (cwd, recordTo) => {
  const { job, body, review, judge } = team(() => ['A real finding']);
  const options = { cwd, recordTo, budget: 10 };
  const paused = await run(job, options);
  expect(paused.outcome.status, JSON.stringify(paused.outcome)).toBe('paused');
  expect(paused.budget?.spent).toBe(10);
  expect(body.calls).toHaveLength(1);
  expect(review.calls).toHaveLength(1);
  expect(judge.calls).toHaveLength(0);
  const resumed = await run(job, { ...options, resume: true });
  expect(resumed.outcome.status, JSON.stringify(resumed.outcome)).toBe('paused');
  expect(resumed.budget?.spent).toBe(10);
  expect(body.calls).toHaveLength(1);
  expect(review.calls).toHaveLength(1);
  expect(judge.calls).toHaveLength(0);
}), 30_000);

it('waits for a human answer after two failed repairs to the same check', () => worktree(async (cwd, recordTo) => {
  const { job, body, review } = team(() => [], [{ kind: 'predicate', reason: 'operator check', test: () => false }], true);
  const callbacks = createCallbackClient();
  const options = { cwd, recordTo, callbacks, budget: 500 };
  const paused = await run(job, options);
  expect(paused.outcome.status, JSON.stringify(paused.outcome)).toBe('paused');
  expect(body.calls).toHaveLength(3);
  expect(review.calls).toHaveLength(0);
  const [question] = await callbacks.listPending();
  expect(question?.decisionText).toMatch(/same check failed after two repairs/);
  expect(question?.decisionText).toContain('operator check');
  const again = await run(job, { ...options, resume: true });
  expect(again.outcome.status, JSON.stringify(again.outcome)).toBe('paused');
  expect(body.calls).toHaveLength(3);
  expect((await callbacks.listPending()).map(request => request.requestId)).toEqual([question!.requestId]);
  const claim = await callbacks.claim(question!.requestId, 'owner');
  if (!claim.ok) throw new Error('Could not claim approval');
  expect((await callbacks.submit(question!.requestId, claim.claimToken, 'owner', question!.digest, { approved: true })).ok).toBe(true);
  const stalledAgain = await run(job, { ...options, resume: true });
  expect(stalledAgain.outcome.status, JSON.stringify(stalledAgain.outcome)).toBe('paused');
  const [later] = await callbacks.listPending();
  expect(later?.requestId).not.toBe(question!.requestId);
  expect(later?.input).toMatchObject({ tree: (question!.input as { tree: string }).tree });
  expect((later!.input as { attempt: number }).attempt).toBeGreaterThan((question!.input as { attempt: number }).attempt);

}), 30_000);
