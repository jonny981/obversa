import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCallbackClient } from '@obversa/runtime';
import { tokenBudgetSnapshot } from '@obversa/runtime/workflow-support';
import { decision, defineQuestions, ticketFacts } from '../src/ticket-decision-definition.js';
import { evaluateDecision } from '../src/typed-decision.js';
import { ticketDelivery } from '../src/ticket-delivery.js';
import { agentCheck, agentJob, curate, dag, defineJob, humanGate, loop, predicate, prompt, pullRequestJob, reviewPanel, runProject, tickets } from '../src/ticket-project.js';
import { scriptedEngine, seat } from './scripted-engine.js';

vi.mock('../src/typed-decision.js', async actual => ({ ...await actual<typeof import('../src/typed-decision.js')>(), evaluateDecision: vi.fn() }));
vi.mock('../src/ticket-delivery.js', () => ({ ticketDelivery: vi.fn(() => async () => ({ status: 'pass' })) }));

const ready = decision({ name: 'ready', engine: 'inference', questions: defineQuestions({
  readiness: { type: 'choice', question: 'Can this ticket start?', levels: { start: 'Start.', wait: 'Wait.' }, bar: null, mode: 'observe' },
}), facts: { ticket: ticketFacts.intake.ticket, blockers: ticketFacts.intake.blockers, deliveries: ticketFacts.deliveries },
on: { property: 'readiness', branches: { start: 'build', wait: 'defer' } } });
const text = prompt('./prompt.md');
const build = loop({ name: 'build', max: 2, body: agentJob({ label: 'write', engine: 'author', prompt: text, memory: curate() }),
  until: [predicate(() => true)], review: reviewPanel({ reviewers: (['spec', 'standards', 'simplify'] as const).map(name =>
    ({ name, review: agentCheck({ engine: 'reader', prompt: text }) })) }) });
const job = defineJob(loop({ name: 'project', over: tickets.linear({ project: 'project', state: 'ready' }), max: 3,
  body: dag({ name: 'ticket', worktree: { from: 'main' }, nodes: {
    ready, build, approve: { needs: ['build'], job: humanGate({ name: 'approve', prompt: text }) },
    ship: { needs: ['approve'], job: pullRequestJob({ base: 'main' }) },
  } }) }));
let folder: string;
beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'ready-decision-')); await writeFile(join(folder, 'prompt.md'), 'Ticket {{ticket}}'); });
afterEach(async () => { vi.clearAllMocks(); await rm(folder, { recursive: true, force: true }); });
function fixture() {
  const callbacks = createCallbackClient();
  const engines = Object.fromEntries(['author','reader','inference'].map(alias => [alias, seat(scriptedEngine(alias, []), alias)]));
  const tracker = { ready: vi.fn(async () => [{ id: 'A', brief: 'A ticket', blockedBy: ['B'] }, { id: 'B', brief: 'Release the dependency' }]),
    markDelivered: vi.fn(async () => {}) };
  const host = { branch: 'main', target: { destination: 'local', signoff: vi.fn(), land: vi.fn() }, approvals: vi.fn(async () => callbacks),
    open: vi.fn(async (ticket: string) => ({ cwd: folder, recordTo: join(folder, ticket + '.jsonl'), callbacks })) };
  const config = { records: folder, engines, tracker, host, curate: { recall: vi.fn() } };
  return { config, host, tracker };
}

it('reconsiders a blocked ticket after delivery and supplies the ready property to later stages', async () => {
  const { config, host, tracker } = fixture();
  vi.mocked(evaluateDecision).mockImplementation(async (_stage, _facts, values) => ({
    status: 'pass', data: { properties: values, route: values.readiness === 'start' ? 'build' : 'defer' },
  }));
  await runProject(join(folder, 'workflow.ts'), config, job);
  expect(host.open.mock.calls.map(([id]) => id)).toEqual(['B', 'A']);
  expect(tracker.markDelivered.mock.calls).toHaveLength(2);
  expect(vi.mocked(evaluateDecision).mock.calls.map(([, facts]) => facts.blockers)).toEqual([
    [{ id: 'B', delivered: false }], [], [{ id: 'B', delivered: true }],
  ]);
  expect(vi.mocked(ticketDelivery).mock.calls.map(([config]) => config.decisionOutputs)).toEqual([
    { ready: { readiness: 'start' } }, { ready: { readiness: 'start' } },
  ]);
});

it('reuses a deferred readiness answer on restart until its declared facts change', async () => {
  const { config, host, tracker } = fixture();
  tracker.ready.mockResolvedValue([{ id: 'A', brief: 'A ticket', blockedBy: ['B'] }]);
  vi.mocked(evaluateDecision).mockResolvedValue({ status: 'pass', data: { properties: { readiness: 'wait' }, route: 'defer' } });
  await runProject(join(folder, 'workflow.ts'), config, job);
  await runProject(join(folder, 'workflow.ts'), config, job);
  expect(evaluateDecision).toHaveBeenCalledOnce();
  expect(host.open).not.toHaveBeenCalled();
  tracker.ready.mockResolvedValue([{ id: 'A', brief: 'Revised instructions', blockedBy: ['B'] }]);
  await runProject(join(folder, 'workflow.ts'), config, job);
  expect(evaluateDecision).toHaveBeenCalledTimes(2);
});

it('rejects an input that reads a later decision before it polls the tracker', async () => {
  const { config, tracker } = fixture();
  const invalid = { ...job, body: { ...job.body, nodes: { ...job.body.nodes, ready: {
    ...ready, facts: { premature: { kind: 'decision-output', stage: 'route', property: 'nextStep' } },
  } } } };
  await expect(runProject(join(folder, 'workflow.ts'), config, invalid)).rejects.toThrow(/ready reads an unavailable decision input.*route/);
  expect(tracker.ready).not.toHaveBeenCalled();
});

it('asks a person before claiming a low-confidence ticket and reuses the model reply on restart', async () => {
  const actual = await vi.importActual<typeof import('../src/typed-decision.js')>('../src/typed-decision.js');
  vi.mocked(evaluateDecision).mockImplementation(actual.evaluateDecision);
  const { config, host, tracker } = fixture();
  tracker.ready.mockResolvedValue([{ id: 'A', brief: 'A ticket', blockedBy: [] }]);
  const inference = scriptedEngine('inference', [() => JSON.stringify({
    readiness: { choice: 'start', probabilities: { start: .55, wait: .45 } },
  })]);
  config.engines.inference = seat(inference, 'inference');
  const enforced = { ...job, body: { ...job.body, nodes: { ...job.body.nodes,
    ready: { ...ready, questions: { readiness: { ...ready.questions.readiness, mode: 'enforce', bar: .8 } } },
  } } };
  const execute = () => runProject(join(folder, 'workflow.ts'), config, enforced);
  expect((await execute())?.status).toBe('paused');
  expect(host.open).not.toHaveBeenCalled();
  const inbox = await host.approvals();
  const [request] = await inbox.listPending();
  expect(request!.input).toMatchObject({ kind: 'typed-decision' });
  const claim = await inbox.claim(request!.requestId, 'operator');
  if (!claim.ok) throw Error('Could not claim readiness request');
  expect((await inbox.submit(request!.requestId, claim.claimToken, 'operator', request!.digest, { readiness: 'wait' })).ok).toBe(true);
  expect(await execute()).toBeUndefined();
  expect(inference.calls).toHaveLength(1);
  expect(host.open).not.toHaveBeenCalled();
  expect(tracker.markDelivered).not.toHaveBeenCalled();
});

it('pauses before opening a worktree when readiness has unmeasured usage under a hard budget', async () => {
  const actual = await vi.importActual<typeof import('../src/typed-decision.js')>('../src/typed-decision.js');
  vi.mocked(evaluateDecision).mockImplementation(actual.evaluateDecision);
  const { config, host, tracker } = fixture();
  tracker.ready.mockResolvedValue([{ id: 'A', brief: 'A ticket', blockedBy: [] }]);
  const inference = scriptedEngine('inference', [() => JSON.stringify({ readiness: { choice: 'start', probabilities: { start: 1, wait: 0 } } })], { usageModel: 'inference-model' });
  config.engines.inference = seat(inference, 'inference');
  const outcome = await runProject(join(folder, 'workflow.ts'), { ...config, decisionBudget: 15 }, job);
  expect(outcome).toMatchObject({ status: 'paused', summary: expect.stringMatching(/readiness.*usage.*unknown/i) });
  expect(host.open).not.toHaveBeenCalled();
});

it('subtracts the readiness spend from the budget available for building the ticket', async () => {
  const actual = await vi.importActual<typeof import('../src/typed-decision.js')>('../src/typed-decision.js');
  vi.mocked(evaluateDecision).mockImplementation(actual.evaluateDecision);
  const { config, tracker } = fixture();
  tracker.ready.mockResolvedValue([{ id: 'A', brief: 'A ticket', blockedBy: [] }]);
  const inference = scriptedEngine('inference', [() => JSON.stringify({ readiness: { choice: 'start', probabilities: { start: 1, wait: 0 } } })]);
  const send = inference.run.bind(inference);
  inference.run = async (request, emit, signal) => {
    const result = await send(request, emit, signal);
    const usage = { kind: 'reported' as const, inputTokens: 6, outputTokens: 2 };
    emit({ type: 'usage', usage, model: 'inference-model' });
    return { ...result, usage };
  };
  config.engines.inference = seat(inference, 'inference');
  let limit;
  vi.mocked(ticketDelivery).mockImplementationOnce(() => async ctx => {
    limit = tokenBudgetSnapshot(ctx)?.limit;
    return { status: 'pass' };
  });
  await runProject(join(folder, 'workflow.ts'), { ...config, decisionBudget: 50, decisionTimeoutMs: 5_000 }, job);
  expect(limit).toBe(42);
});

it('keeps a reopened Linear dependency blocked even after a saved delivery', async () => {
  const { config, host } = fixture();
  const rows = [{ id: 'B', brief: 'Finish B', blockedBy: [], blockers: [] }];
  const tracker = { ...config.tracker, ready: async () => rows };
  vi.mocked(evaluateDecision).mockImplementation(async (_stage, _facts, properties) => ({
    status: 'pass', data: { properties, route: properties.readiness === 'start' ? 'build' : 'defer' },
  }));
  await runProject(join(folder, 'workflow.ts'), { ...config, tracker }, job);
  const reopened = { ...tracker, ready: async () => [{
    id: 'A', brief: 'Wait for B', blockedBy: ['B'], blockers: [{ id: 'B', state: 'started' }],
  }] };
  await runProject(join(folder, 'workflow.ts'), { ...config, tracker: reopened }, job);
  expect(host.open.mock.calls.map(([id]) => id)).toEqual(['B']);
  const call = vi.mocked(evaluateDecision).mock.calls.at(-1)!;
  expect(call[1].blockers).toEqual([{ id: 'B', state: 'started', resolved: false, delivered: false }]);
  expect(call[1].deliveries).toEqual(['B']);
  expect(call[2].readiness).toBe('wait');
});
