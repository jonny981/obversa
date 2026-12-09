import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type CallbackRequest, compileGraph, createCallbackClient, createStoredCallbackClient, dagGraphType, persistRunDefinition, resolveGraphPlan,
} from '@obversa/runtime';
import { createLocalRunStorage } from '@obversa/runtime/storage/local';

/** The operator opens the same inbox as the worker, even in a fresh process. */
export function ticketInbox(records: string, destination: string) {
  mkdirSync(records, { recursive: true, mode: 0o700 });
  records = realpathSync(records);
  const storage = createLocalRunStorage({
    directory: resolve(records, 'inbox'), namespace: 'ticket-approvals',
    policy: {
      schemaVersion: 1, maxEventPayloadBytes: 128_000, maxAppendBatchBytes: 256_000,
      maxArtifactBytes: 1_000_000, maxTotalArtifactBytesPerRun: 4_000_000,
      retention: 'until-run-delete',
      sensitiveContent: { marked: 'reject', exact: 'reject', freeText: 'redact-before-hash' },
    },
  });
  return async (ticket: string, initialize = true) => {
    const runId = createHash('sha256').update(JSON.stringify([destination, ticket])).digest('hex');
    const stream = storage.eventStore.read({ namespace: storage.record.namespace, streamId: runId });
    const timestamp = async (request: CallbackRequest, kind: 'callback-requested' | 'callback-submitted') => {
      for await (const envelope of storage.eventStore.read({ namespace: storage.record.namespace, streamId: runId })) {
        if (envelope.type !== 'callback:history-recorded' || envelope.version !== 1) continue;
        const payload = envelope.payload as { event?: { kind?: string; requestId?: string; request?: { requestId?: string } } };
        if (payload?.event?.kind === kind && (payload.event.request?.requestId ?? payload.event.requestId) === request.requestId) {
          return envelope.timestamp;
        }
      }
    };
    const submittedAt = (request: CallbackRequest) => timestamp(request, 'callback-submitted');
    const requestedAt = async (request: CallbackRequest): Promise<string> => {
      const posted = await timestamp(request, 'callback-requested');
      if (!posted) throw Error('No posted request in this ticket inbox for ' + request.requestId);
      return posted;
    };
    let initialized = false;
    for await (const _event of stream) { initialized = true; break; }
    const recordTo = resolve(records, runId + '.jsonl');
    if (!initialized && !initialize) return { runId, callbacks: createCallbackClient(), recordTo, requestedAt, submittedAt };
    if (!initialized) {
      const graph = compileGraph(dagGraphType, {
        id: 'ticket-approval', definitionVersion: 1,
        data: { globalConcurrency: 1, keyedConcurrency: {}, stopOnError: true, retryCapPerNode: 0 },
        nodes: [{ id: 'signoff', data: { kind: 'required', key: null } }], edges: [],
      });
      const bytes = await readFile(new URL(import.meta.url));
      const identity = { source: 'local:ticket-approval', version: '1', digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` } as const;
      await persistRunDefinition(storage, {
        runId, eventId: randomUUID(), timestamp: new Date().toISOString(),
        graphDefinition: graph.definition, resolvedPlan: resolveGraphPlan(graph.describe(), {
          package: identity, admission: { package: identity, permissions: [] }, executionLanes: [],
        }),
        resolvedInputs: { ticket, destination }, workspaceBinding: null, hostBinding: null,
      });
    }
    return { runId, callbacks: await createStoredCallbackClient(storage, runId), recordTo, requestedAt, submittedAt };
  };
}

/** The first outcome request and first recorded approval for this ticket's own callback history. */
export async function readTicketOutcomeDates(records: string, destination: string, ticket: string) {
  const dates: { outcomeAt?: string; approvedAt?: string } = {};
  if (!existsSync(join(records, 'inbox'))) return dates;
  const inbox = await ticketInbox(records, destination)(ticket, false);
  const requests = new Map<string, CallbackRequest>();
  for (const event of await inbox.callbacks.history()) {
    if (event.kind === 'callback-requested') {
      const { input } = event.request;
      if (input && typeof input === 'object' && 'kind' in input && input.kind === 'ticket-outcome'
        && 'ticket' in input && input.ticket === ticket) {
        requests.set(event.request.requestId, event.request);
        dates.outcomeAt ??= await inbox.requestedAt(event.request);
      }
    } else if (event.kind === 'callback-submitted') {
      const request = requests.get(event.requestId);
      const answer = event.response;
      if (request && answer && typeof answer === 'object' && 'decision' in answer && answer.decision === 'approve')
        dates.approvedAt ??= await inbox.submittedAt(request);
    }
  }
  return dates;
}
