import { createCallbackClient, createCallbackGate } from '@obversa/runtime';
import { expect, it, vi } from 'vitest';
import { answerTicketApproval, projectMain, type ProjectBindings, type ProjectSettings } from '../src/ticket-project-start.js';

const workflow = new URL('file:///tmp/an%20operator%20folder/workflow.ts');
const request = (commit: string) => createCallbackGate({
  gateId: 'ship', gateVersion: 1, decisionText: 'Approve commit ' + commit + '?',
  responseSchema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'], additionalProperties: false },
  input: { ticket: 'A & B', commit },
});
const settingsFor = (host: Partial<ProjectBindings['host']>): ProjectSettings => ({
  engines: {}, workerTimeoutMs: 1_000, tokenBudget: 100, records: './records', worktrees: './worktrees',
  bindings: async () => ({ host } as ProjectBindings),
});

it.each([true, false])('records %s against the requested approval without opening a worktree', async approved => {
  const callbacks = createCallbackClient();
  const ask = request('approved commit');
  await callbacks.post(ask);
  const open = vi.fn();
  const approvals = vi.fn(() => Promise.resolve(callbacks));
  const settings = settingsFor({ approvals, open });
  const bindings = vi.spyOn(settings, 'bindings');
  const declaration = {} as Parameters<typeof projectMain>[1];
  const messages = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await projectMain(workflow, declaration, settings, [approved ? 'approve' : 'reject', 'A & B', ask.requestId])).toBe(0);
    expect(messages).toHaveBeenCalledWith('Recorded ' + (approved ? 'approval' : 'rejection') + ' for A & B');
  } finally {
    messages.mockRestore();
  }
  expect(bindings).toHaveBeenCalledWith(expect.objectContaining({ records: '/tmp/an operator folder/records' }));
  expect(approvals).toHaveBeenCalledWith('A & B');
  expect(open).not.toHaveBeenCalled();
  expect(await callbacks.listPending()).toEqual([]);
  expect((await callbacks.history(ask.requestId)).at(-1)).toMatchObject({ kind: 'callback-submitted', response: { approved } });
});

it('refuses to answer a request that was superseded by changed work', async () => {
  const callbacks = createCallbackClient();
  const first = request('old commit');
  const latest = request('different commit');
  await callbacks.post(first);
  await callbacks.post(latest);
  const settings = settingsFor({ approvals: async () => callbacks });
  await expect(answerTicketApproval(workflow, settings, 'A & B', first.requestId, true)).rejects.toThrow(/No pending approval/);
  expect((await callbacks.listPending()).map(item => item.requestId)).toEqual([latest.requestId]);
});

it('answers a stored request while the worker integrations are unavailable', async () => {
  const callbacks = createCallbackClient();
  const ask = request('saved commit');
  await callbacks.post(ask);
  const worker = vi.fn(() => { throw new Error('Worker engines are unavailable'); });
  const approvals = vi.fn(async () => callbacks);
  const bindings = Object.assign(worker, { approvals });
  await answerTicketApproval(workflow, { ...settingsFor({}), bindings }, 'A & B', ask.requestId, true);
  expect(worker).not.toHaveBeenCalled();
  expect(approvals).toHaveBeenCalledWith(expect.objectContaining({ records: '/tmp/an operator folder/records' }), 'A & B');
  expect(await callbacks.listPending()).toEqual([]);
});

it('requires the exact typed property in a decision answer and leaves approval separate', async () => {
  const callbacks = createCallbackClient();
  const ask = createCallbackGate({
    gateId: 'route', gateVersion: 1, decisionText: 'Set the next step.',
    responseSchema: { type: 'object', properties: { nextStep: { type: 'string', enum: ['send_back', 'seek_approval'] } },
      required: ['nextStep'], additionalProperties: false },
    input: { kind: 'typed-decision', ticket: 'A & B' },
  });
  await callbacks.post(ask);
  const settings = settingsFor({ approvals: async () => callbacks });
  const declaration = {} as Parameters<typeof projectMain>[1];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await projectMain(workflow, declaration, settings, ['approve', 'A & B', ask.requestId])).toBe(1);
    expect(await projectMain(workflow, declaration, settings, ['answer', 'A & B', ask.requestId, '{"nextStep":true}'])).toBe(1);
    expect((await callbacks.listPending()).map(item => item.requestId)).toEqual([ask.requestId]);
    expect(await projectMain(workflow, declaration, settings, ['answer', 'A & B', ask.requestId, '{"nextStep":"send_back"}'])).toBe(0);
    expect((await callbacks.history(ask.requestId)).at(-1)).toMatchObject({ kind: 'callback-submitted', response: { nextStep: 'send_back' } });
  } finally { log.mockRestore(); error.mockRestore(); }
});
