import { expect, it } from 'vitest';
import { linearTracker } from '../assets/ticket/linear-tracker.js';

const source = { project: 'p', state: 'Ready' };
const settings = { apiKey: 'fixture', deliveredStateId: 'done' };
const page = (nodes: unknown[], cursor?: string) => ({
  nodes,
  pageInfo: { hasNextPage: !!cursor, endCursor: cursor ?? null },
});
const task = {
  id: 'a',
  identifier: 'DEMO-1',
  title: 'One',
  description: 'Words',
  priority: 3,
  state: { type: 'unstarted' },
  project: { id: 'p' },
  team: { id: 'team' },
};
function setup(read: (op: string, vars: Record<string, any>, query: string) => unknown) {
  return linearTracker(settings, async (_, req) => {
    const { query, variables } = JSON.parse(String(req?.body));
    const result = read(/(?:query|mutation) (\w+)/.exec(query)![1]!, variables, query);
    return result instanceof Response ? result : Response.json({ data: result });
  });
}
it('reads the project brief, all priorities, dependencies and both directions across pages', async () => {
  const calls: string[] = [];
  const link = (type: string, id: string, state: string) => ({ type, peer: { id, state: { type: state } } });
  const tracker = setup((op, v, query) => {
    calls.push(op);
    if (op === 'ProjectGoal') return { project: { name: 'Goal', description: 'Summary', content: 'Long brief' } };
    if (op === 'ProjectIssues') {
      expect(query).toContain('relations(first:');
      expect(query).toContain('inverseRelations(first:');
      return { issues: v.after
        ? page([{ ...task, id: 'b', state: { type: 'completed' }, relations: page([]), inverseRelations: page([]) }])
        : page([{ ...task, relations: page([link('blocks', 'b', 'completed')], 'r2'),
            inverseRelations: page([link('blocks', 'x', 'started')], 'i2') }], 'next') };
    }
    if (op === 'ProjectLinks' && v.id === 'a' && v.after === 'r2')
      return { issue: { links: page([link('related', 'external', 'started')]) } };
    if (op === 'ProjectBacklinks' && v.id === 'a' && v.after === 'i2')
      return { issue: { links: page([link('blocks', 'done', 'completed')]) } };
    throw Error(op);
  });
  const snapshot = await tracker.project(source);
  expect(calls).toEqual(['ProjectGoal', 'ProjectIssues', 'ProjectLinks', 'ProjectBacklinks', 'ProjectIssues']);
  expect(snapshot).toMatchObject({
    goal: 'Goal',
    description: 'Summary\n\nLong brief',
    issues: [
      {
        id: 'a',
        identifier: 'DEMO-1',
        title: 'One',
        brief: 'Words',
        priority: 3,
        state: 'unstarted',
        blockedBy: ['x'],
        relations: [
          { type: 'blocks', id: 'b' },
          { type: 'related', id: 'external' },
          { type: 'blockedBy', id: 'x' },
          { type: 'blockedBy', id: 'done' },
        ],
      },
      { id: 'b', state: 'completed' },
    ],
  });
});
it('recovers a lost create response and keeps a second apply from creating another issue', async () => {
  let saved: any;
  let creates = 0;
  const tracker = setup((op, v) => {
    if (op === 'ProjectIssueById') return { issues: page(saved ? [saved] : []) };
    if (op === 'ProjectTeams') return { project: { teams: page([{ id: 'team' }]) } };
    if (op === 'ProjectStates') return { team: { states: page([{ id: 'ready', name: 'Ready', type: 'unstarted' }]) } };
    if (op === 'CreateProjectIssue') {
      creates++;
      expect(v.input).toMatchObject({
        projectId: 'p',
        teamId: 'team',
        stateId: 'ready',
        title: 'New',
        description: 'Brief',
      });
      saved = { ...task, ...v.input, description: v.input.description };
      throw Error('lost response');
    }
    throw Error(op);
  });
  const change = { kind: 'new' as const, title: 'New', brief: 'Brief', reason: 'Gap', evidence: 'Review' };
  await tracker.apply(source, change, 'decision-1');
  await tracker.apply(source, change, 'decision-1');
  expect(creates).toBe(1);
});
it('edits the agreed issue, cancels with its own team state, and refuses another project', async () => {
  let current = { ...task };
  const writes: unknown[] = [];
  const tracker = setup((op, v) => {
    if (op === 'ProjectIssueById') return { issues: page([current]) };
    if (op === 'ProjectStates')
      return { team: { states: page([{ id: 'cancel', name: 'Canceled', type: 'canceled' }]) } };
    if (op === 'UpdateProjectIssue') {
      writes.push(v.input);
      current = {
        ...current,
        ...v.input,
        ...(v.input.stateId && { state: { id: v.input.stateId, type: 'canceled' } }),
      };
      return { issueUpdate: { success: true, issue: current } };
    }
    throw Error(op);
  });
  const revise = {
    kind: 'revise' as const,
    id: 'a',
    title: 'Agreed',
    brief: 'Details',
    reason: 'Scope',
    evidence: 'Review',
  };
  await tracker.apply(source, revise, 'k');
  await tracker.apply(source, revise, 'k');
  await tracker.apply(source, { kind: 'drop', id: 'a', reason: 'Scope', evidence: 'Review' }, 'drop');
  expect(writes).toEqual([{ title: 'Agreed', description: 'Details' }, { stateId: 'cancel' }]);
  current = { ...current, project: { id: 'elsewhere' } };
  await expect(tracker.apply(source, revise, 'other')).rejects.toThrow(/project/);
});

it('requires an explicit project team when ownership is ambiguous and refuses to edit a closed issue', async () => {
  const change = { kind: 'new' as const, title: 'New', brief: 'Brief', reason: 'Gap', evidence: 'Review' };
  const tracker = setup((op) => {
    if (op === 'ProjectIssueById') return { issues: page([]) };
    if (op === 'ProjectTeams') return { project: { teams: page([{ id: 'one' }, { id: 'two' }]) } };
    throw Error('unexpected mutation ' + op);
  });
  await expect(tracker.apply(source, change, 'k')).rejects.toThrow(/newIssueTeamId/);
  const closed = setup(() => ({ issues: page([{ ...task, state: { type: 'completed' } }]) }));
  await expect(closed.apply(source, { ...change, kind: 'revise', id: 'a' }, 'k')).rejects.toThrow(/already closed/);
});
