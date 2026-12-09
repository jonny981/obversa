import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createCallbackGate } from '@obversa/runtime';
import { expect, it } from 'vitest';

import { readTicketOutcomeDates, ticketInbox } from '../src/ticket-inbox.js';

it('reads the first posted ticket outcome and its first approval from stored callbacks', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ticket-inbox-history-'));
  try {
    expect(await readTicketOutcomeDates(directory, 'local', 'LAB-1')).toEqual({});
    expect(await readdir(directory)).toEqual([]);
    const inbox = await ticketInbox(directory, 'local')('LAB-1');
    async function answer(kind: string, ticket: string, decision: string) {
      const request = createCallbackGate({
        gateId: [kind, ticket, decision].join('-'), gateVersion: 1, decisionText: 'Fixture',
        input: { kind, ticket }, responseSchema: { type: 'object' },
      });
      await inbox.callbacks.post(request);
      const claim = await inbox.callbacks.claim(request.requestId, 'fixture');
      if (!claim.ok) throw new Error('Could not claim fixture callback');
      expect((await inbox.callbacks.submit(request.requestId, claim.claimToken, 'fixture', request.digest, { decision })).ok).toBe(true);
      return request;
    }

    await answer('project-plan', 'LAB-1', 'approve');
    await answer('ticket-outcome', 'LAB-2', 'approve');
    const first = await answer('ticket-outcome', 'LAB-1', 'send_back');
    expect(await readTicketOutcomeDates(directory, 'local', 'LAB-1')).toEqual({
      outcomeAt: await inbox.requestedAt(first),
    });
    const approved = await answer('ticket-outcome', 'LAB-1', 'approve');
    expect(await readTicketOutcomeDates(directory, 'local', 'LAB-1')).toEqual({
      outcomeAt: await inbox.requestedAt(first), approvedAt: await inbox.submittedAt(approved),
    });
    expect(await readTicketOutcomeDates(directory, 'different target', 'LAB-1')).toEqual({});
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
