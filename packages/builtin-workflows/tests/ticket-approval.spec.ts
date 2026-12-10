import { createCallbackClient, createCallbackGate } from '@obversa/runtime';
import { expect, it, vi } from 'vitest';
import * as sessions from '../src/ticket-session.js';
import { projectMain, type ProjectBindings, type ProjectSettings } from '../src/ticket-project-start.js';

const workflow = new URL('file:///tmp/an%20operator%20folder/workflow.ts');
const request = (commit: string) => createCallbackGate({
  gateId: 'ship', gateVersion: 1, decisionText: 'Approve commit ' + commit + '?',
  responseSchema: { type: 'object', properties: { decision: { type: 'string', enum: ['approve', 'stop'] } }, required: ['decision'], additionalProperties: false },
  input: { ticket: 'A & B', commit },
});
const settingsFor = (host: Partial<ProjectBindings['host']>): ProjectSettings => ({
  engines: {}, workerTimeoutMs: 1_000, tokenBudget: 100, records: './records', worktrees: './worktrees',
  bindings: async () => ({ host } as ProjectBindings),
});

it.each(['approve', 'stop'] as const)('records %s against the requested approval without opening a worktree', async decision => {
  const callbacks = createCallbackClient();
  const ask = request('approved commit');
  await callbacks.post(ask);
  const open = vi.fn();
  const approvals = vi.fn(() => Promise.resolve(callbacks));
  const sessionOutcome=vi.fn(async()=> 'The verified owner page.');
  const settings = { ...settingsFor({ approvals, open }), sessionOutcome };
  const bindings = vi.spyOn(settings, 'bindings');
  const declaration = {} as Parameters<typeof projectMain>[1];
  const messages = vi.spyOn(console, 'log').mockImplementation(() => {});
  const session = vi.spyOn(sessions, 'joinTicketSession').mockImplementation(async (_dir, _question, finish, _prompt, _patch, page) => {expect(page).toBe('The verified owner page.'); return finish({ decision });});
  try {
    expect(await projectMain(workflow, declaration, settings, ['session', 'join', 'A & B', ask.requestId])).toBe(0);
  } finally {
    messages.mockRestore();
    session.mockRestore();
  }
  expect(sessionOutcome).toHaveBeenCalledWith(ask);
  expect(bindings).toHaveBeenCalledWith(expect.objectContaining({ records: '/tmp/an operator folder/records' }));
  expect(approvals).toHaveBeenCalledWith('A & B');
  expect(open).not.toHaveBeenCalled();
  expect(await callbacks.listPending()).toEqual([]);
  expect((await callbacks.history(ask.requestId)).at(-1)).toMatchObject({ kind: 'callback-submitted', response: { decision } });
});

it('refuses to answer a request that was superseded by changed work', async () => {
  const callbacks = createCallbackClient();
  const first = request('old commit');
  const latest = request('different commit');
  await callbacks.post(first);
  await callbacks.post(latest);
  const settings = settingsFor({ approvals: async () => callbacks });
  expect(await projectMain(workflow, {} as Parameters<typeof projectMain>[1], settings, ['session', 'join', 'A & B', first.requestId])).toBe(1);
  expect((await callbacks.listPending()).map(item => item.requestId)).toEqual([latest.requestId]);
});

it('answers a stored request while the worker integrations are unavailable', async () => {
  const callbacks = createCallbackClient();
  const ask = request('saved commit');
  await callbacks.post(ask);
  const worker = vi.fn(() => { throw new Error('Worker engines are unavailable'); });
  const approvals = vi.fn(async () => callbacks);
  const bindings = Object.assign(worker, { approvals });
  const session = vi.spyOn(sessions, 'joinTicketSession').mockImplementation(async (_dir, _question, finish) => finish({ decision: 'approve' }));
  try {
    expect(await projectMain(workflow, {} as Parameters<typeof projectMain>[1], { ...settingsFor({}), bindings }, ['session', 'join', 'A & B', ask.requestId])).toBe(0);
  } finally { session.mockRestore(); }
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

it('lists saved outcomes across issues without starting workers, claiming requests or answering skipped issues', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { ticketInbox } = await import('../src/ticket-inbox.js');
  const { withTicketProjectRecord } = await import('../src/ticket-project-record.js');
  const root = await mkdtemp(join(tmpdir(), 'project-overview-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const inbox = ticketInbox(root, 'target');
    for (const [id, delivered] of [
      ['A', 'Exports include tax.'],
      ['B', 'Empty reports download correctly.'],
    ] as const) {
      await withTicketProjectRecord(root, id, async (record) =>
        record.start({ id, brief: 'Original brief' })
      );
      const callbacks = (await inbox(id)).callbacks;
      const { run } = await import('@obversa/runtime');
      const outcome = await run(
        (ctx) =>
          sessions.reviewTicketOutcome(
            { ticket: id, tree: 'tree', base: 'base', destination: 'target' },
            'Custom approval evidence.',
            'gate',
            {
              ...ctx,
              needs: { reviewed: { status: 'pass', data: { builderReport: delivered } } },
            }
          ),
        { callbacks }
      );
      expect(outcome.outcome.status).toBe('paused');
    }
    const worker = vi.fn(async () => {
      throw new Error('No service access for overview');
    });
    const settings = {
      ...settingsFor({}),
      records: root,
      bindings: Object.assign(worker, {
        approvals: async (_settings: unknown, id: string) =>
          (await ticketInbox(root, 'target')(id)).callbacks,
      }),
    };
    const overview = () =>
      projectMain(workflow, {} as Parameters<typeof projectMain>[1], settings, ['overview']);
    expect(await overview()).toBe(0);
    const printed = log.mock.calls.flat().join('\n');
    expect(printed).toMatch(/Exports include tax\.[^\n]*A/);
    expect(printed).toMatch(/Empty reports download correctly\.[^\n]*B/);
    expect(printed).toContain("'session' 'join' 'A'");
    expect(printed).toContain("'session' 'join' 'B'");
    const a = (await inbox('A')).callbacks;
    const [request] = await a.listPending();
    const claim = await a.claim(request!.requestId, 'person');
    if (!claim.ok) throw Error('Overview claimed A');
    await a.submit(request!.requestId, claim.claimToken, 'person', request!.digest, { decision: 'approve' });
    log.mockClear();
    expect(await overview()).toBe(0);
    expect(log.mock.calls.flat().join('\n')).not.toContain('Exports include tax.');
    expect(log.mock.calls.flat().join('\n')).toContain('Empty reports download correctly.');
    expect((await (await inbox('B')).callbacks.history()).map((event) => event.kind)).toEqual([
      'callback-requested',
    ]);
    expect(worker).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it('passes a host-verified diff to the exact pending outcome session', async () => {
  const callbacks = createCallbackClient();
  const ask = request('approved commit');
  await callbacks.post(ask);
  const sessionDiff = vi.fn(async () => 'diff --git a/result b/result\n+approved bytes\n');
  const agent = { cwd: '/tmp/issue-checkout', executable: 'claude', env: {} };
  const sessionAgent = vi.fn(async () => agent);
  const settings = { ...settingsFor({ approvals: async () => callbacks }), sessionDiff, sessionAgent };
  const join = vi.spyOn(sessions, 'joinTicketSession').mockResolvedValue();
  try {
    expect(await projectMain(workflow, {} as Parameters<typeof projectMain>[1], settings,
      ['session', 'join', 'A & B', ask.requestId])).toBe(0);
    expect(sessionDiff).toHaveBeenCalledWith(ask);
    expect(sessionAgent).toHaveBeenCalledWith(ask);
    expect(join).toHaveBeenCalledWith(expect.stringContaining('/sessions/'), ask.decisionText,
      expect.any(Function), undefined, 'diff --git a/result b/result\n+approved bytes\n', undefined, agent);
    expect(await callbacks.listPending()).toEqual([ask]);
  } finally { join.mockRestore(); }
});

it.each([
  ['continue ticket repairs','approve',{approved:true,note:'Check the returned finding against AC-8.'}],
  ['continue ticket repairs','send_back',{approved:true,note:'My own instruction.'}],
  ['continue ticket repairs','stop',{approved:false}],
  ['outcome','approve',{approved:true}],
] as const)('records the supplied repair note only for plain approve (%s, %s)',async(gateId,decision,expected)=>{
  const callbacks=createCallbackClient();
  const ask=createCallbackGate({gateId,gateVersion:1,decisionText:'Decision?',input:{ticket:'A'},
    responseSchema:{type:'object',required:['approved'],properties:{approved:{type:'boolean'},note:{type:'string'}}}});
  await callbacks.post(ask);
  const sessionApprovalNote=vi.fn(()=> 'Check the returned finding against AC-8.');
  const settings={...settingsFor({approvals:async()=>callbacks}),sessionApprovalNote};
  const session=vi.spyOn(sessions,'joinTicketSession').mockImplementation(async(_dir,_question,finish)=>
    finish(decision==='send_back'?{decision,instructions:'My own instruction.'}:{decision}));
  try {
    expect(await projectMain(workflow,{} as Parameters<typeof projectMain>[1],settings,['session','join','A',ask.requestId])).toBe(0);
  } finally {session.mockRestore();}
  expect((await callbacks.history(ask.requestId)).at(-1)).toMatchObject({kind:'callback-submitted',response:expected});
  expect(sessionApprovalNote).toHaveBeenCalledTimes(gateId==='continue ticket repairs' && decision==='approve'?1:0);
});
