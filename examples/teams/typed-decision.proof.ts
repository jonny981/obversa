import assert from 'node:assert/strict';
import { decisionJob } from '@obversa/builtin-workflows';
import { jev } from '@obversa/engine-jev-api';
import { run } from '@obversa/runtime';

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
const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async (_url, init) => {
  const packet = JSON.parse(String(init!.body));
  assert.equal(packet.model, 'jev-1.14.0');
  assert.deepEqual(packet.state, facts);
  assert.deepEqual(
    packet.questions,
    Object.fromEntries(
      Object.entries(questions).map(([id, q]) => [
        id,
        { type: q.type, instructions: q.question, criteria: q.levels },
      ])
    )
  );
  calls++;
  return Response.json({
    model: packet.model,
    answers: { ...answers, cost: { score: 0.92, probabilities: { '0': 0.08, '1': 0.92 } } },
    usage: { input_tokens: 8, output_tokens: 7 },
  });
};
try {
  const binding = jev('jev-1.14.0', { endpoint: 'http://fixture.invalid/', apiKey: 'offline-only' });
  const { outcome } = await run(decisionJob({ name: 'classify', seat: binding, questions }, facts));
  assert.equal(outcome.status, 'pass', outcome.summary);
  assert.deepEqual(JSON.parse(JSON.stringify(outcome.data)).properties, {
    ready: true,
    lane: 'docs',
    cost: 1,
  });
  assert.equal(calls, 1);
  console.log('The pinned Jev seat returned three typed properties from one offline HTTP request.');
} finally {
  globalThis.fetch = originalFetch;
}
