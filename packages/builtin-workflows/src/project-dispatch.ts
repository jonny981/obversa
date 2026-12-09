import type { Outcome } from '@obversa/runtime';
import { orderProjectTickets, type ProjectSnapshot } from './project-brief.js';
import { runProject, type ProjectConfig, type ProjectTicket } from './ticket-project.js';

interface ProjectEntry {
  id: string;
  workflowUrl: string | URL;
  config: ProjectConfig;
  declaration: unknown;
}

interface Offer {
  ticket: ProjectTicket;
  snapshot?: ProjectSnapshot;
  grant(): void;
  reconsider(): void;
}
type Turn = { offer: Offer } | { outcome: Outcome | undefined } | { error: unknown };
const reconsider = Symbol('project changed before admission');

function projectTurns(entry: ProjectEntry, revision: { value: number }) {
  let observed = revision.value;
  let signal!: (next: Turn) => void;
  const wait = () => new Promise<Turn>(resolve => { signal = resolve; });
  const first = wait();
  // Keep each project's normal loop and its saved decisions. Only the selected
  // issue passes admit(). All others wait here without taking a build slot.
  const finished = runProject(entry.workflowUrl, entry.config, entry.declaration, {
    changed() { observed = ++revision.value; },
    admit(ticket: ProjectTicket, snapshot: ProjectSnapshot | undefined) {
      return new Promise<void>((grant, reject) => {
        signal({offer:{ticket, snapshot, grant, reconsider: () => reject(reconsider)}});
      });
    },
  }).then(outcome => signal({outcome}), error => signal({error}));
  return { entry, next: first, wait, finished, stale: () => observed !== revision.value };
}

/** Drive admitted projects with one build at a time. Hosts serialize calls sharing a worker. */
export async function dispatchProjects(entries: readonly ProjectEntry[]): Promise<Map<string, Outcome | undefined>> {
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw Error('Each project needs a distinct ID.');
  const revision = { value: 0 };
  const slots = entries.map(entry => projectTurns(entry, revision));
  for (;;) {
    const turns = await Promise.all(slots.map(slot => slot.next));
    const failed = turns.find(turn => 'error' in turn);
    if (failed && 'error' in failed) {
      for (const turn of turns) if ('offer' in turn) turn.offer.reconsider();
      await Promise.all(slots.map(slot => slot.finished));
      throw failed.error;
    }
    // A landing or agreed edit can release a blocker in another project.
    // Release that project's record lock and read fresh state before choosing.
    let refreshed = false;
    for (const [index, slot] of slots.entries()) {
      if (!slot.stale()) continue;
      const turn = turns[index]!;
      if ('offer' in turn) turn.offer.reconsider();
      await slot.finished;
      slots[index] = projectTurns(slot.entry, revision);
      refreshed = true;
    }
    if (refreshed) continue;
    const offers = turns.flatMap(turn => 'offer' in turn ? [turn.offer] : []);
    if (!offers.length) {
      return new Map(entries.map((entry, index) => {
        const turn = turns[index]!;
        return [entry.id, 'outcome' in turn ? turn.outcome : undefined];
      }));
    }
    const issues = new Map(offers.flatMap(offer => offer.snapshot?.issues ?? []).map(issue => [issue.id, issue]));
    const snapshot = { goal: '', description: '', issues: [...issues.values()] };
    const [next] = orderProjectTickets(offers.map(offer => offer.ticket), snapshot);
    const index = turns.findIndex(turn => 'offer' in turn && turn.offer.ticket === next);
    const slot = slots[index]!;
    slot.next = slot.wait();
    const turn = turns[index]!;
    if ('offer' in turn) turn.offer.grant();
  }
}
