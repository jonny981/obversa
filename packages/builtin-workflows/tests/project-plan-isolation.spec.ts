import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallbackClient } from '@obversa/runtime';
import { expect, it } from 'vitest';
import example from '../assets/ticket/project.workflow.js';
import { parkedPlanTargets } from '../src/project-plan.js';
import { agentCheck, commandSucceeds, prompt, runProject, type ProjectConfig } from '../src/ticket-project.js';
import { scriptedEngine, seat } from './scripted-engine.js';

it('distinguishes an owner-held plan from a blocked write and a new issue proposal', () => {
  const change = { kind: 'revise', id: 'B', title: 'CSV', brief: 'Use CSV.', reason: 'A chose CSV.', evidence: 'format.ts uses csv.' };
  expect(parkedPlanTargets({ status: 'paused', data: { input: { kind: 'project-plan', changes: [change] } } })).toEqual(['B']);
  const proposal = { title: change.title, brief: change.brief, reason: change.reason, evidence: change.evidence };
  expect(parkedPlanTargets({ status: 'paused', data: { input: { kind: 'project-plan', changes: [{ ...proposal, kind: 'new' }] } } })).toEqual([]);
  expect(parkedPlanTargets({ status: 'paused', data: { key: 'failed-write', change } })).toBeUndefined();
});

it('delivers an independent issue while a plan waits, and saves separate answers in either order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'project-plan-isolation-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
    const base = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
    const files = join(dir, 'workflow');
    await cp(new URL('../assets/ticket/', import.meta.url), files, { recursive: true });
    const build = example.body.nodes.build;
    const workflow = { ...example, over: { ...example.over, project: 'fixture' }, review: { ...example.review!,
      plan: agentCheck({ engine: 'planner', prompt: prompt('./prompts/review-plan.md') }) },
      body: { ...example.body, nodes: { ...example.body.nodes,
        build: { ...build, until: [commandSucceeds(process.execPath, ['-e', 'process.exit(0)'])] } } } };
    const issues = ['A', 'B', 'C', 'D'].map((id, index) => ({
      id, title: 'Issue ' + id, brief: 'Original issue ' + id, priority: index + 1,
      state: 'unstarted', blockedBy: [], relations: [],
    }));
    const inboxes = new Map(issues.map(({ id }) => [id, createCallbackClient()]));
    const inbox = (id: string) => inboxes.get(id)!;
    const built: string[] = [], applied: string[] = [];
    const planner = scriptedEngine('planner', [(request, call) => {
      const revise = (id: string) => ({ kind: 'revise', id, title: 'Revised ' + id, brief: 'Updated ' + id,
        reason: 'Record the choice', evidence: 'The delivered issue selected the format.' });
      if (call === 1) return JSON.stringify({ proposals: [revise('B'),
        ...['C', 'D'].map(id => ({ kind: 'keep', id, reason: 'Unchanged', evidence: 'No shared change.' }))] });
      if (call === 2) {
        expect(request.prompt).toContain('["D"]');
        expect(request.prompt).not.toContain('["B","D"]');
        return JSON.stringify({ proposals: [revise('D')] });
      }
      return '{"proposals":[]}';
    }]);
    const unused = async (): Promise<never> => { throw Error('Expected the delegated issue workflow'); };
    const options: ProjectConfig = {
      records: join(dir, 'records'), projectRules: 'Keep exports readable.', openItems: '',
      engines: {
        claude: seat(scriptedEngine('writer', [() => 'unused']), 'writer'),
        codex: seat(scriptedEngine('reviewer', [() => 'unused']), 'reviewer'),
        planner: seat(planner, 'planner'),
      },
      curate: { recall: unused },
      tracker: {
        ready: () => issues.filter(row => row.state === 'unstarted'),
        project: async () => structuredClone({ goal: 'Agree the format', description: '', issues }),
        markDelivered: async id => { issues.find(row => row.id === id)!.state = 'completed'; },
        apply: async (_, change) => {
          if (change.kind !== 'revise') throw Error('Expected a wording edit');
          issues.find(row => row.id === change.id)!.brief = change.brief;
          applied.push(change.id);
        },
      },
      host: { branch: 'main', open: unused, approvals: async id => inbox(id),
        target: { destination: 'test checkout', signoff: unused, land: unused } },
      runIssue: async ({ ticket, brief }) => {
        built.push(ticket + ': ' + brief);
        const recordPath = join(dir, ticket + '.jsonl');
        const candidate = { ticket, tree, base };
        await writeFile(recordPath, [
          { kind: 'dag:node', path: ['ticket'], node: 'reviewed', phase: 'done', outcome: { status: 'pass',
            data: { candidate, projectDelivery: { files: [], decisions: [] } } } },
          { kind: 'dag:node', path: ['ticket'], node: 'land', phase: 'done', outcome: { status: 'pass' } },
        ].map(row => JSON.stringify(row)).join('\n'));
        return { outcome: { status: 'pass' }, cwd: dir, recordPath };
      },
    };
    const run = () => runProject(join(files, 'project.workflow.ts'), options, workflow);
    const plans = () => new Map([...inboxes].flatMap(([id, client]) => client.listPending().map(row => [id, row] as const)));
    const answer = (id: string, decision: 'agree' | 'reject') => {
      const row = plans().get(id)!;
      const callbacks = inbox(id);
      const claim = callbacks.claim(row.requestId, 'owner');
      if (!claim.ok) throw Error('Owner could not claim ' + id);
      expect(callbacks.submit(row.requestId, claim.claimToken, 'owner', row.digest, { '1': { decision } }).ok).toBe(true);
    };
    expect(await run()).toMatchObject({ status: 'paused' });
    expect(built).toEqual(['A: Original issue A', 'C: Original issue C']);
    expect(applied).toEqual([]);
    const first = plans();
    expect([...first.keys()]).toEqual(['A', 'C']);

    answer('C', 'agree');
    expect(await run()).toMatchObject({ status: 'paused' });
    expect(applied).toEqual(['D']);
    expect(built.at(-1)).toBe('D: Updated D');
    expect(plans().get('A')?.requestId).toBe(first.get('A')?.requestId);

    answer('A', 'reject');
    expect(await run()).toBeUndefined();
    expect(built.at(-1)).toBe('B: Original issue B');
    expect(applied).toEqual(['D']);
    expect(planner.calls).toHaveLength(4);
    expect(plans().size).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);
