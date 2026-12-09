import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createCallbackClient, createCallbackGate } from '@obversa/runtime';
import { expect, it } from 'vitest';
import example from '../assets/ticket/project.workflow.js';
import { ticket } from '../assets/ticket/workflow.js';
import { agentCheck, commandSucceeds, prompt, runProject, type ProjectConfig } from '../src/ticket-project.js';
import { reviewTicketOutcome } from '../src/ticket-session.js';
import { ticketRepository } from '../src/ticket-repository.js';
import { scriptedEngine, seat } from './scripted-engine.js';

it.each(['revise', 'keep', 'drop, add and reject', 'malformed review', 'delegated issue workflow'] as const)('delivers the project with owner plan decision: %s', async mode => {
  const revise = mode === 'revise';
  const mixed = mode === 'drop, add and reject';
  const malformed = mode === 'malformed review';
  const delegated = mode === 'delegated issue workflow';
  const dir = await mkdtemp(join(tmpdir(), 'obversa-project-delivery-'));
  try {
    const repo = join(dir, 'intake.git');
    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main', dir);
    git('-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
    git('clone', '-q', '--bare', dir, repo);
    // The delivery commits in this repository, and a clean machine has no global identity.
    for (const [key, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'], ['commit.gpgsign', 'false']])
      git('-C', repo, 'config', key!, value!);
    const target = ticketRepository(repo, 'refs/heads/main', 'local intake');
    const files = join(dir, 'workflow');
    await cp(new URL('../assets/ticket/', import.meta.url), files, { recursive: true });
    const issues = [
      { id: 'C', title: 'Publish the guide', brief: 'Use the existing guide wording.', priority: 2, blockedBy: mixed ? ['B', 'N'] : ['B'], state: 'unstarted', relations: [] },
      { id: 'B', title: 'Write example', brief: 'Document the original format.', priority: 1, blockedBy: ['A'], state: 'unstarted', relations: [] },
      { id: 'A', title: 'Choose a format', brief: 'Use CSV.', priority: 2, blockedBy: [] as string[], state: 'unstarted', relations: [] },
    ];
    const updated = 'Document CSV with a header row.';
    const built: string[] = [];
    const writer = scriptedEngine('writer', [async req => {
      const id = basename(req.cwd!);
      const wording = issues.find(issue => issue.id === id)!.brief;
      expect(req.prompt).toContain(wording);
      expect(req.prompt).toContain('Share data');
      built.push(id);
      await writeFile(join(req.cwd!, id + '.txt'), wording);
      return id === 'A' ? 'Chose CSV for exports.\n\n## Decisions\n- Keep headers for customers.' : 'Delivered ' + id + '.';
    }]);
    const reader = scriptedEngine('reader', [() => JSON.stringify({ findings: [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the file.'] })]);
    const planner = scriptedEngine('planner', [(request, call) => {
      expect(request.workspaceMode).toBe('read');
      if (call !== 1) return '{"proposals":[]}';
      expect(git('-C', repo, 'show', 'main:A.txt')).toBe('Use CSV.');
      expect(request.prompt).toContain('A.txt');
      expect(request.prompt).toContain('+Use CSV.');
      if (malformed) return 'not a plan proposal';
      const evidence = { reason: 'The format was chosen.', evidence: 'A.txt specifies CSV.' };
      return JSON.stringify({ proposals: mixed ? [
        { kind: 'drop', id: 'B', ...evidence },
        { kind: 'new', title: 'Publish CSV schema', brief: 'Publish the header names.', ...evidence },
        { kind: 'revise', id: 'C', title: 'Rewrite the guide', brief: 'Discard the existing guide.', ...evidence },
      ] : revise ? [
        { kind: 'revise', id: 'B', title: 'Document CSV', brief: 'Document CSV.', ...evidence },
        { kind: 'keep', id: 'C', reason: 'The guide wording still applies.', evidence: 'A.txt does not change the guide.' },
      ] : [] });
    }]);
    const callbacks = createCallbackClient();
    const writes: string[] = [];
    const reports: string[] = [];
    const opened = new Set<string>();
    const outcomePrompts = new Map<string, string>();
    const build = { ...ticket.nodes.build, until: [commandSucceeds(process.execPath, ['-e', 'process.exit(0)'])] };
    const workflow = { ...example, over: { ...example.over, project: 'fixture' }, review: { ...example.review!,
      plan: agentCheck({ engine: 'planner', prompt: prompt('./prompts/review-plan.md') }) },
      body: { ...ticket, nodes: { ...ticket.nodes, build } } };
    const options: ProjectConfig = {
      report: line => reports.push(line),
      projectRules: 'Keep exports readable.', openItems: '', records: join(dir, 'records'), engines: { claude: seat(writer, 'writer'), codex: seat(reader, 'reader'), planner: seat(planner, 'planner') },
      curate: { recall: async () => ({ log: '', rules: '' }) },
      tracker: {
        project: async () => structuredClone({ goal: 'Share data', description: 'Exports for customers', issues }),
        ready: () => issues.filter(i => i.state === 'unstarted'),
        markDelivered: async id => { issues.find(i => i.id === id)!.state = 'completed'; },
        apply: async (_, change) => {
          if (change.kind === 'new') {
            issues.push({ id: 'N', title: change.title, brief: change.brief, priority: 1, blockedBy: [], relations: [], state: 'unstarted' });
            writes.push('new:N');
            return;
          }
          const issue = issues.find(i => i.id === change.id)!;
          if (change.kind === 'drop') issue.state = 'canceled';
          else Object.assign(issue, { title: change.title, brief: change.brief });
          writes.push(change.kind + ':' + change.id);
        },
      },
      host: {
        branch: 'main', approvals: async () => callbacks,
        target: { ...target, signoff: (candidate, question, ctx) => reviewTicketOutcome(candidate, question, 'outcome', ctx) },
        open: async id => {
          opened.add(id);
          return { cwd: await target.openWorktree(join(dir, id)), recordTo: join(dir, id + '.jsonl'), resume: true, callbacks, budget: 100_000 };
        },
      },
    };
    const workflowPath = join(files, 'project.workflow.ts');
    const runIssue: ProjectConfig['runIssue'] = async ({ ticket: id, brief, projectBrief }) => {
      const outcome = await runProject(workflowPath, {
        ...options, records: join(dir, 'nested-records', id), projectBrief,
        tracker: { ready: () => [{ id, brief }], markDelivered: async () => {} },
      }, { kind: 'loop', name: 'existing-issue-workflow', max: 1, over: workflow.over, body: workflow.body });
      return outcome ? { outcome } : { outcome: { status: 'pass' }, cwd: join(dir, id), recordPath: join(dir, id + '.jsonl') };
    };
    const execute = () => runProject(workflowPath, delegated ? { ...options, runIssue } : options, workflow);
    const submit = (request: ReturnType<typeof callbacks.listPending>[number], response: Parameters<typeof callbacks.submit>[4]) => {
      const claimed = callbacks.claim(request.requestId, 'owner');
      if (!claimed.ok) throw Error('Could not claim the owner request');
      expect(callbacks.submit(request.requestId, claimed.claimToken, 'owner', request.digest, response).ok).toBe(true);
    };
    const approveDeliveredIssues = async () => {
      for (let call = 0; call < 5; call++) {
        const outcome = await execute();
        if (outcome?.status !== 'paused') return outcome;
        const requests = callbacks.listPending();
        expect(requests).toHaveLength(1);
        const request = requests[0]!;
        if (request.gateId === 'agree-plan') return outcome;
        expect(request.gateId).toBe('outcome');
        const { ticket: id } = request.input as { ticket: string };
        outcomePrompts.set(id, request.decisionText);
        submit(request, { decision: 'approve' });
      }
      throw Error('The project did not finish within the expected number of approvals');
    };
    const first = await approveDeliveredIssues();
    if (revise || mixed) {
      expect(first?.status, JSON.stringify(first)).toBe('paused');
      expect(writes).toEqual([]);
      expect([...opened]).toEqual(['A']);
      expect(issues.map(row => [row.id, row.state])).toEqual([['C', 'unstarted'], ['B', 'unstarted'], ['A', 'completed']]);
      const request = callbacks.listPending()[0]!;
      expect(request.gateId).toBe('agree-plan');
      expect(createCallbackGate({...request,presentation:{}}).requestId).toBe(request.requestId);
      const previous=issues.find(issue=>issue.id==='B')!;
      expect(request.presentation.comparison).toMatchObject({
        proposalBefore:expect.arrayContaining([{title:previous.title,brief:previous.brief}]),
      });
      submit(request, mixed
        ? { '1': { decision: 'agree' }, '2': { decision: 'agree' }, '3': { decision: 'reject' } }
        : { '1': { decision: 'edit', title: 'Document CSV', brief: updated } });
      expect(await approveDeliveredIssues()).toBeUndefined();
    } else expect(first, JSON.stringify(first)).toBeUndefined();

    expect(built).toEqual(mixed ? ['A', 'N', 'C'] : ['A', 'B', 'C']);
    expect([...opened]).toEqual(built);
    expect(planner.calls).toHaveLength(3);
    expect(writes).toEqual(mixed ? ['drop:B', 'new:N'] : revise ? ['revise:B'] : []);
    expect(callbacks.listPending()).toHaveLength(0);
    expect(git('-C', repo, 'show', 'main:C.txt')).toBe('Use the existing guide wording.');
    expect(issues.find(row => row.id === 'C')?.title).toBe('Publish the guide');
    if (mixed) {
      expect(git('-C', repo, 'ls-tree', '--name-only', 'main')).toBe('A.txt\nC.txt\nN.txt');
      expect(git('-C', repo, 'show', 'main:N.txt')).toBe('Publish the header names.');
    } else {
      expect(git('-C', repo, 'show', 'main:B.txt')).toBe(revise ? updated : 'Document the original format.');
      const panel = reader.calls.filter(call => basename(call.cwd!) === 'B');
      expect(panel).toHaveLength(3);
      for (const prompt of [writer.calls[1]!.prompt, ...panel.map(call => call.prompt), outcomePrompts.get('B')!]) {
        const [delivered, remaining] = prompt.split('### Delivered in this run')[1]!.split('### Remaining issues');
        expect(delivered).toContain('Chose CSV for exports.');
        expect(delivered).toContain('Keep headers for customers.');
        expect(delivered).toContain('A.txt');
        expect(remaining).toContain('Publish the guide');
      }
      if (revise) expect(writer.calls[1]!.prompt).toContain('The format was chosen.');
      if (malformed) {
        const warning = reports.find(line => line.startsWith('Plan review after A could not propose changes. Continuing with the current plan.'));
        expect(warning).toBeTruthy();
        expect(writer.calls[1]!.prompt).toContain(warning);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);

it('draws both paths after a delivery and the owner decision before tracker writes', async () => {
  const { renderTicketMermaid } = await import('../src/ticket-mermaid.js');
  const chart = renderTicketMermaid(example);
  expect(chart).toContain('ship --> plan_review');
  expect(chart).toContain('plan_review -->|keep plan| intake');
  expect(chart).toContain('plan_review -->|proposed changes| agree_plan');
  expect(chart).toContain('agree_plan -->|agreed changes| apply_plan');
});
