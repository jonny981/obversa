import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { run, createCallbackClient } from '@obversa/runtime';
import { decisionJob, validateDecisionQuestions, validateDecisionSeat } from '../src/typed-decision.js';
import { scriptedEngine, seat } from './scripted-engine.js';

const questions = {
  ready: {
    type: 'noul',
    question: 'Is the ticket ready?',
    levels: { true: 'Ready', false: 'Needs detail' },
    bar: 0.5,
    mode: 'enforce',
  },
  lane: {
    type: 'choice',
    question: 'Which lane?',
    levels: { code: 'Change code', docs: 'Change docs' },
    bar: 0.4,
    mode: 'enforce',
  },
  cost: { type: 'score', question: 'How costly?', levels: ['Small', 'Large'], bar: 0.4, mode: 'enforce' },
} as const;
const facts = { ticket: { id: 'T1', brief: 'Edit docs' } };
const answers = {
  ready: { noul: 0.75 },
  lane: { choice: 'docs', probabilities: { code: 0.1, docs: 0.9 } },
  cost: { score: 1, probabilities: { '0': 0.08, '1': 0.92 } },
};
it('returns all three named types from a standalone job and sends only named facts and authored questions', async () => {
  const engine = scriptedEngine('jev', [
    (request) => {
      const packet = JSON.parse(request.prompt);
      expect(packet.state).toEqual(facts);
      expect(packet.questions.cost).toEqual({
        type: 'score',
        instructions: questions.cost.question,
        criteria: questions.cost.levels,
      });
      return JSON.stringify(answers);
    },
  ]);
  const job = decisionJob({ name: 'classify', seat: seat(engine, 'jev'), questions }, facts);
  const { outcome } = await run(job);
  expect(outcome.status, outcome.summary).toBe('pass');
  expect(outcome.data).toMatchObject({ properties: { ready: true, lane: 'docs', cost: 1 } });
});
it('uses a typed human answer below the margin and reuses the model answer on a fresh run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'typed-decision-'));
  try {
    const engine = scriptedEngine('jev', [() => JSON.stringify({ ...answers, ready: { noul: 0.55 } })]);
    const stage = {
      name: 'classify',
      seat: seat(engine, 'jev'),
      questions,
      on: { property: 'ready', branches: { true: 'build', false: 'hold' } },
    } as const;
    const callbacks = createCallbackClient();
    const options = { cwd: dir, recordTo: join(dir, 'record.jsonl'), resume: true, callbacks };
    const execute = () => run(decisionJob(stage, facts), options);
    expect((await execute()).outcome.status).toBe('paused');
    const [pending] = await callbacks.listPending();
    expect(pending!.input).toMatchObject({ kind: 'typed-decision' });
    const claim = await callbacks.claim(pending!.requestId, 'person');
    if (!claim.ok) throw Error('claim failed');
    expect(
      (
        await callbacks.submit(pending!.requestId, claim.claimToken, 'person', pending!.digest, {
          ready: 'true',
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await callbacks.submit(pending!.requestId, claim.claimToken, 'person', pending!.digest, {
          ready: false,
        })
      ).ok
    ).toBe(true);
    const replay = await execute();
    expect(replay.outcome.data).toMatchObject({ properties: { ready: false }, route: 'hold' });
    const freshInbox = createCallbackClient();
    const settled = await run(decisionJob(stage, facts), { ...options, callbacks: freshInbox });
    expect(settled.outcome.data).toEqual(replay.outcome.data);
    expect(await freshInbox.listPending()).toHaveLength(0);
    expect(engine.calls).toHaveLength(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('observes the proposal while the declared rule sets the published value', async () => {
  const engine = scriptedEngine('jev', [() => JSON.stringify({ ready: { noul: 0.99 }, cost: answers.cost })]);
  const observed = {
    ready: { ...questions.ready, bar: null, mode: 'observe' },
    cost: { ...questions.cost, mode: 'observe', bar: null },
  } as const;
  const { outcome } = await run(
    decisionJob({ name: 'observe', seat: seat(engine, 'jev'), questions: observed }, facts, { ready: false })
  );
  expect(outcome.data).toMatchObject({ properties: { ready: false, cost: null } });
});
it('rejects missing level descriptions and unmeasured enforcing bars before a call', () => {
  expect(() => validateDecisionQuestions({ x: { ...questions.ready, bar: null } })).toThrow(/bar/);
  expect(() => validateDecisionQuestions({ x: { ...questions.lane, levels: { a: '', b: 'B' } } })).toThrow(
    /level/
  );
});

it('asks for tied or malformed properties and ignores a claimed confidence without a distribution', async () => {
  const bad = {
    ready: { noul: 0.5 },
    lane: { choice: 'docs', confidence: 0.99 },
    cost: { score: 1, probabilities: { '0': 0.1, '1': 1.2 } },
  };
  const engine = scriptedEngine('jev', [() => JSON.stringify(bad)]);
  const { outcome } = await run(
    decisionJob({ name: 'classify', seat: seat(engine, 'jev'), questions }, facts)
  );
  expect(outcome.status).toBe('paused');
  expect(outcome.data).toMatchObject({ responseSchema: { required: ['ready', 'lane', 'cost'] } });
});

it('reuses identical named facts, preserves the rule answer, and reads changed facts once', async () => {
  const { fnJob } = await import('@obversa/runtime');
  const { expectTypeOf } = await import('vitest');
  const engine = scriptedEngine('jev', [() => JSON.stringify(answers)]);
  const stage = { name: 'check', seat: seat(engine, 'jev'), questions };
  const runJobs = fnJob('read', async (ctx) => {
    const evaluated = decisionJob(stage, { item: 1, ticket: 'T' });
    const first = await evaluated(ctx);
    if (first.status !== 'pass') return first;
    expectTypeOf(first.data.properties.ready).toEqualTypeOf<boolean>();
    expectTypeOf(first.data.properties.lane).toEqualTypeOf<'docs' | 'code'>();
    expectTypeOf(first.data.properties.cost).toEqualTypeOf<number>();
    const repeated = await decisionJob(stage, { ticket: 'T', item: 1 })(ctx);
    expect(repeated.data).toEqual(first.data);
    return decisionJob(stage, { ticket: 'T', item: 2 })(ctx);
  });
  expect((await run(runJobs)).outcome.status).toBe('pass');
  expect(engine.calls).toHaveLength(2);
});

it('requires a versioned model for the Jev adapter and records a provider refusal without overruling an observed rule', async () => {
  const { EngineError } = await import('@obversa/api');
  const engine = scriptedEngine('fixture', [
    () => {
      throw new EngineError({ kind: 'billing', message: 'No credit' });
    },
  ]);
  const binding = seat(engine, 'fixture');
  for (const model of ['jev', 'default', 'jev-latest', 'jev-1', 'jev-1.14']) {
    expect(() =>
      validateDecisionSeat({ ...binding, identity: { ...binding.identity, adapter: 'jev-api', model } })
    ).toThrow(/pinned/);
  }
  const observed = { ready: { ...questions.ready, mode: 'observe', bar: null } } as const;
  const { outcome } = await run(
    decisionJob({ name: 'intake', seat: binding, questions: observed }, facts, { ready: false })
  );
  expect(outcome.status, outcome.summary).toBe('pass');
  expect(outcome.data).toMatchObject({
    properties: { ready: false },
    audit: { error: expect.stringContaining('No credit') },
  });
});
