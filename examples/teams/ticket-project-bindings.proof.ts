import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProjectBindings, ProjectSettings } from '@obversa/builtin-workflows';
import { proofDecisionSeat, proofSeat } from './ticket-proof-seat.js';
import { projectHost } from './ticket-project-host.js';

/** Offline project bindings used by the copied starter in ticket-project.proof.ts. */
export default function bindings(settings: ProjectSettings): ProjectBindings {
  const root = process.env.OBVERSA_TICKET_PROOF_ROOT;
  assert.ok(root, 'Expected the disposable ticket proof directory');
  const ids = ['one', 'two'];
  const tickets = ids.map(id => ({ id, brief: 'Write output for ' + id }));
  const record = (event: string) => appendFile(join(root, 'calls.txt'), event + '\n');
  const delivered = (id: string) => join(root, 'delivered-' + id);
  return {
    engines: {
      'jev-api': model => proofDecisionSeat(model),
      'claude-cli': model => proofSeat(model, async request => {
        assert.equal(request.workspaceMode, 'write');
        const ticket = tickets.find(item => request.prompt.includes(item.brief));
        assert.ok(ticket);
        assert.ok(request.prompt.includes('Keep the written output.'));
        await record('build ' + ticket.id);
        await writeFile(join(request.cwd!, 'output.ts'), 'export const output: string = "' + ticket.id + '";\n');
        return 'Written';
      }),
      'codex-cli': model => proofSeat(model, async request => {
        const role = /^# (Spec|Standards|Simplify) review/m.exec(request.prompt)?.[1];
        assert.ok(role);
        assert.equal(request.workspaceMode, 'read');
        assert.ok(request.prompt.includes('Keep the written output.'));
        await record('review ' + role);
        return JSON.stringify({ findings: [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the output.'] });
      }),
    },
    tracker: {
      async ready(source) {
        assert.deepEqual(source, { project: '11111111-1111-4111-8111-111111111111', state: 'ready' });
        await record('ready');
        return tickets.filter(ticket => !existsSync(delivered(ticket.id))
          && (ticket.id !== 'two' || existsSync(delivered('one'))));
      },
      async markDelivered(id) {
        assert.ok(ids.includes(id));
        await writeFile(delivered(id), 'done');
        await record('delivered ' + id);
        if (process.env.OBVERSA_TICKET_PROOF_TRACKER_OFFLINE) throw Error('tracker offline after accepting the update');
      },
    },
    curate: { async recall(brief, { signal }) {
      signal.throwIfAborted();
      await record('memory ' + brief);
      return { rules: 'Keep the written output.', log: 'Cited project history.' };
    } },
    host: projectHost(join(root, 'intake.git'), 'main', settings.records, settings.worktrees, settings),
  };
}
