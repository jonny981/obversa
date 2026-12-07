import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureProjectDelivery, orderProjectTickets, projectTicketUnblocked, reportedProjectDecisions, renderProjectBrief, type ProjectSnapshot } from '../src/project-brief.js';
import { readPrompt } from '../src/workflow-files.js';

const issue = (id: string, priority: number, blockedBy: string[] = [], state = 'unstarted') =>
  ({ id, identifier: 'PRJ-' + id, title: 'Issue ' + id, brief: 'Brief ' + id, state, priority, blockedBy, relations: [] });
const snapshot: ProjectSnapshot = {
  goal: 'Replace the client', description: 'Keep the service running',
  issues: [issue('a', 2), issue('b', 2), issue('c', 1), issue('d', 0), issue('e', 3, ['b']), issue('f', 2, ['b']), issue('closed', 1, [], 'completed')],
};

describe('project brief', () => {
  it('gives the current issue the goal, full plan and evidence of actual deliveries', () => {
    const delivered = [{ id: 'closed', title: 'Start the service', outcome: 'Service started', decisions: ['Use the test endpoint'], files: ['client.ts'] }];
    const file = readPrompt(import.meta.url, '../assets/ticket/prompts/project-brief.md');
    const text = renderProjectBrief(file, snapshot, delivered, 'b');
    for (const value of ['PRJ-b', 'Replace the client', 'Keep the service running', 'PRJ-e', 'completed', 'Service started', 'Use the test endpoint', 'client.ts']) expect(text).toContain(value);
    expect(text.split('Remaining issues')[1]).not.toContain('PRJ-closed');
  });

  it('ranks unblocked work, then priority and the number of other open issues it unblocks', () => {
    const ready = [...snapshot.issues].reverse().filter(row => row.id !== 'closed');
    expect(orderProjectTickets(ready, snapshot).map(row => row.id)).toEqual(['c', 'b', 'a', 'd', 'f', 'e']);
  });

  it('counts issues that become unblocked, even when another blocker already finished', () => {
    const a = issue('a', 2);
    const b = issue('b', 2);
    const project = { ...snapshot, issues: [a, b, issue('done', 1, [], 'completed'),
      issue('open-after-b', 2, ['b', 'done']), issue('still-blocked-1', 2, ['a', 'external']),
      issue('still-blocked-2', 2, ['a', 'external'])] };
    expect(orderProjectTickets([a, b], project).map(row => row.id)).toEqual(['b', 'a']);
  });

  it('prefers explicit live blocker states over local deliveries and treats unknown external blockers as unresolved', () => {
    const completed = new Set(['a']);
    expect(projectTicketUnblocked({ id: 'x', blockers: [{ id: 'a', state: 'started' }] }, snapshot, completed)).toBe(false);
    expect(projectTicketUnblocked({ id: 'x', blockers: [{ id: 'external', state: 'canceled' }] }, snapshot, completed)).toBe(true);
    expect(projectTicketUnblocked({ id: 'x', blockedBy: ['external'] }, snapshot)).toBe(false);
    expect(projectTicketUnblocked({ id: 'x', blockedBy: ['closed'] }, snapshot)).toBe(true);
  });

  it('reads decision bullets without treating nearby test notes as decisions', () => {
    const report = 'Summary\n- Unrelated\n\n## Decisions\n- Keep the client interface\n* Use plain text\n\n## Checks\n- Suite passes';
    expect(reportedProjectDecisions(report)).toEqual(['Keep the client interface', 'Use plain text']);
    expect(reportedProjectDecisions('No decision section\n- An ordinary bullet')).toEqual([]);
  });

  it('takes only the last matching reviewed result from a delivered run', () => {
    const reviewed = (ticket: string, files: string[]) => JSON.stringify({kind:'dag:node',node:'reviewed',phase:'done',outcome:{status:'pass',data:{candidate:{ticket},projectDelivery:{files,decisions:['Keep the endpoint']}}}});
    const journal = [reviewed('b', ['old.ts']), reviewed('b', ['new.ts']), reviewed('c', ['other.ts'])].join('\n');
    const directory = mkdtempSync(join(tmpdir(), 'project-brief-'));
    const file = join(directory, 'record.jsonl');
    try {
      writeFileSync(file, journal);
      expect(captureProjectDelivery(issue('b', 2), {status:'pass',summary:'Landed'}, file)).toEqual({
      id:'b',title:'Issue b',outcome:'Landed',decisions:['Keep the endpoint'],files:['new.ts'],
    });
      expect(() => captureProjectDelivery(issue('b', 2), {status:'paused'}, file)).toThrow('delivered');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});
