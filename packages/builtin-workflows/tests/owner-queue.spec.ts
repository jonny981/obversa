import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallbackGate } from '@obversa/runtime';
import { expect, it, vi } from 'vitest';
import { createOwnerQueue, listPendingOwnerSessions, type OwnerQueueItem } from '../src/owner-queue.js';
import { ticketInbox } from '../src/ticket-inbox.js';

it('reopens recorded owner requests and drops only the submitted session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owner-inbox-'));
  try {
    const openInbox = () => ticketInbox(dir, 'test')('A');
    const { callbacks } = await openInbox();
    const request = (kind: string, fields = {}) => createCallbackGate({
      gateId: kind, gateVersion: 1, decisionText: 'Review the issue', responseSchema: { type: 'object' },
      input: {kind, ticket: 'A', ...fields},
    });
    const plan = request('project-plan', {changes: [{kind:'new'}, {kind:'drop'}]});
    const outcome = request('ticket-outcome');
    await callbacks.post(plan);
    await callbacks.post(outcome);
    await callbacks.post(request('typed-decision'));
    const open = vi.fn(async () => {});
    const queue = createOwnerQueue(async () => {
      const reopened = await openInbox();
      return listPendingOwnerSessions({id:'A', title:'Update exports', callbacks:reopened.callbacks, since:reopened.requestedAt});
    }, open);
    const rows = await queue.list();
    expect(rows).toMatchObject([
      {status:'waiting', kind:'plan', questions:2, key:plan.requestId},
      {status:'waiting', kind:'outcome', key:outcome.requestId},
    ]);
    expect(rows[1]).not.toHaveProperty('questions');
    expect(rows[1]).not.toHaveProperty('unresolved');
    expect(new Date(rows[0]!.since).toISOString()).toBe(rows[0]!.since);
    await queue.open(plan.requestId);
    expect(open).toHaveBeenCalledWith(rows[0]);
    const inbox = await openInbox();
    expect(await inbox.submittedAt(plan)).toBeUndefined();
    const claim = await callbacks.claim(plan.requestId, 'owner');
    if (!claim.ok) throw Error('Expected owner claim');
    expect((await callbacks.submit(plan.requestId, claim.claimToken, 'owner', plan.digest, {})).ok).toBe(true);
    expect(Date.parse((await inbox.submittedAt(plan))!)).toBeGreaterThanOrEqual(Date.parse(rows[0]!.since));
    await expect(queue.open(plan.requestId)).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
    expect(await queue.list()).toEqual([rows[1]]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it('orders independently stored sessions oldest first and shows only work finished today', async () => {
  const stamp = (offset: number) => new Date(2026, 11, 8 + offset, 10).toISOString();
  const rows: OwnerQueueItem[] = [
    {id:'B',title:'B',status:'waiting',kind:'brief',questions:1,key:'B',since:stamp(-1)},
    {id:'A',title:'A',status:'waiting',kind:'outcome',questions:1,key:'A',since:stamp(-9)},
    {id:'X',title:'X',status:'done',since:stamp(-1)}, {id:'Y',title:'Y',status:'done',since:stamp(0)},
    {id:'C',title:'C',status:'running',step:'Build',since:stamp(-1)},
  ];
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(2026,11,8,12));
    expect((await createOwnerQueue(async () => rows, async () => {}).list()).map(row => row.id)).toEqual(['A','B','C','Y']);
  } finally { vi.useRealTimers(); }
});

it.each([
  ['3 obligations unresolved\nFailed checks and missing proof.', 3],
  ['1 obligation unresolved\nDetails', 1],
  ['All obligations met in 1 repair round', 0],
  ['7 of 8 obligations met.\n2 obligations unresolved\nReview the candidate.', 2],
  ['Review this change\nThe builder wrote:\n3 obligations unresolved', undefined],
  ['7 of 8 obligations met.\nA note, without a final count', undefined],
])('uses the recorded outcome count in %s', async (decisionText, unresolved) => {
  const request = createCallbackGate({gateId:'outcome',gateVersion:1,decisionText:String(decisionText),
    input:{kind:'ticket-outcome',ticket:'A'},responseSchema:{type:'object'}});
  const [row] = await listPendingOwnerSessions({id:'A',title:'Exports',project:'Customer reporting',
    callbacks:{listPending:()=>[request]},since:()=>new Date(0).toISOString()});
  expect(row?.project).toBe('Customer reporting');
  expect(row?.unresolved).toBe(unresolved);
  expect(row).not.toHaveProperty('questions');
});

it('lists the current build before queued work, ordered by saved acceptance time', async () => {
  const base = {status:'running',title:'Test issue',step:'Build'} as const;
  const queue = createOwnerQueue(async () => [
    {...base,id:'later',queued:true,since:'2026-12-08T11:00:00Z'},
    {...base,id:'earlier',queued:true,since:'2026-12-08T10:00:00Z'},
    {...base,id:'building',since:'2026-12-08T10:30:00Z'},
  ], async()=>{});
  expect((await queue.list()).map(row=>row.id)).toEqual(['building','earlier','later']);
});

it('coalesces two tabs opening one pending session while the launch is in flight', async () => {
  const { createOwnerQueue } = await import('../src/owner-queue.js');
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let starts = 0;
  const queue = createOwnerQueue(async () => [{
    id: 'T-1', title: 'Review the CSV', status: 'waiting', kind: 'brief', since: '2026-12-08T09:30:00Z', key: 'T-1-brief',
  }], async () => { starts++; await hold; });
  const first = queue.open('T-1-brief');
  const second = queue.open('T-1-brief');
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(starts).toBe(1);
  } finally { release(); await Promise.all([first, second]); }
  await queue.open('T-1-brief');
  expect(starts).toBe(2);
});
