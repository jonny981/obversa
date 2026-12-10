import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scriptedEngine, seat as engineSeat } from './scripted-engine.js';
import { ticketDelivery } from '../src/ticket-delivery.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCallbackClient, createCallbackGate, run, type RunOptions, type RunResult } from '@obversa/runtime';
import {
  agentCheck, agentJob, commandSucceeds, curate, dag, defineJob, humanGate, loop,
  prompt, pullRequestJob, reviewPanel, runProject, tickets, type ProjectConfig,
} from '../src/ticket-project.js';

vi.mock('../src/ticket-delivery.js', () => ({ ticketDelivery: vi.fn() }));
vi.mock('@obversa/runtime', async (actual) => ({ ...await actual<typeof import('@obversa/runtime')>(), run: vi.fn() }));

let records: string;
beforeEach(async () => {
  records = await mkdtemp(join(tmpdir(), 'ticket-project-'));
  for (const name of ['write','approve','spec','standards','simplify']) {
    await writeFile(join(records, name + '.md'), name + ' {{ticket}}');
  }

});
afterEach(async () => {
  vi.resetAllMocks();
  await rm(records, { recursive: true, force: true });
});

const reviewers = (['spec', 'standards', 'simplify'] as const).map((name) => ({
  name, review: agentCheck({ engine: 'reader', prompt: prompt(`./${name}.md`) }),
}));
const build = loop({
  name: 'build', max: 4,
  body: agentJob({ label: 'implement', engine: 'writer', prompt: prompt('./write.md'), memory: curate() }),
  until: [commandSucceeds('pnpm', ['test'])],
  review: reviewPanel({ reviewers }),
});
const body = dag({
  name: 'ticket', worktree: { from: 'main' },
  nodes: {
    build,
    approve: { needs: ['build'], job: humanGate({ name: 'ship', prompt: prompt('./approve.md') }) },
    ship: { needs: ['approve'], job: pullRequestJob({ base: 'main' }) },
  },
});
const declaration = defineJob(loop({
  name: 'project', max: 2, body, over: tickets.linear({ project: 'demo', state: 'ready' }),
}));

const seat = (modelFamily: string) => ({ identity: { modelFamily } }) as ProjectConfig['engines'][string];
function config() {
  return {
    engines: { writer: seat('writer'), reader: seat('reader'), decision: seat('decision') },
    records,
    curate: { recall: vi.fn() },
    tracker: { ready: vi.fn<ProjectConfig['tracker']['ready']>(async () => []), markDelivered: vi.fn() },
    host: {
      branch: 'main', target: { destination: 'local demo', signoff: vi.fn(), land: vi.fn() },
      open: vi.fn(async () => ({ cwd: '/worktree', callbacks: {}, recordTo: '/records' }) as RunOptions),
    },
  } satisfies ProjectConfig;
}

function runDeclaration(value: unknown, settings: ProjectConfig) {
  return runProject(join(records, 'workflow.ts'), settings, value);
}

it('rejects a declared ship that skips approval before accessing the queue', async () => {
  const invalid = {
    ...declaration,
    body: { ...body, nodes: { ...body.nodes, ship: { ...body.nodes.ship, needs: ['build'] } } },
  };
  const settings = config();
  await expect(runDeclaration(invalid, settings)).rejects.toThrow(/ship.needs.*approve/);
  expect(settings.tracker.ready).not.toHaveBeenCalled();
});

it('rejects unknown options and missing reviewer bindings before accessing the queue', async () => {
  const settings = config();
  await expect(runDeclaration({ ...declaration, typo: true }, settings)).rejects.toThrow(/unknown.*typo/);
  delete (settings.engines as Partial<typeof settings.engines>).reader;
  await expect(runDeclaration(declaration, settings)).rejects.toThrow(/reader/);
  expect(settings.tracker.ready).not.toHaveBeenCalled();
});

it('rejects a host on another branch and refuses unknown command options', async () => {
  const settings = config();
  await expect(runDeclaration(declaration, {
    ...settings, host: { ...settings.host, branch: 'other' },
  })).rejects.toThrow(/host.branch.*main/);
  const invalid = {
    ...declaration,
    body: { ...body, nodes: { ...body.nodes, build: { ...build, until: [
      { ...commandSucceeds('pnpm', ['test']), cwd: '/other' },
    ] } } },
  };
  await expect(runDeclaration(invalid, settings)).rejects.toThrow(/unknown.*cwd/);
  expect(settings.tracker.ready).not.toHaveBeenCalled();
});

it('resumes the pending ticket and retains the project limit across runs', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([
    { id: 'DEMO-1', brief: 'Make the demo work' },
    { id: 'BLOCKED', brief: 'Needs the first change', blockedBy: ['DEMO-1'] },
    { id: 'DEMO-2', brief: 'Make the demo clearer' },
    { id: 'DEMO-3', brief: 'Write the demo docs' },
  ]);
  const result = (status: 'pass' | 'paused') => ({ outcome: { status } }) as RunResult;
  vi.mocked(run).mockResolvedValueOnce(result('paused')).mockResolvedValue(result('pass'));
  await expect(runDeclaration(declaration, settings)).resolves.toEqual({ status: 'paused' });
  expect(settings.tracker.markDelivered.mock.calls).toEqual([['DEMO-2']]);
  expect(settings.host.open.mock.calls).toEqual([['DEMO-1', 'main'], ['DEMO-2', 'main']]);
  const capped = { status: 'paused', summary: expect.stringMatching(/limit.*2.*BLOCKED/) };
  await expect(runDeclaration(declaration, settings)).resolves.toMatchObject(capped);
  await expect(runDeclaration(declaration, settings)).resolves.toMatchObject(capped);
  settings.tracker.ready.mockResolvedValue([]);
  await expect(runDeclaration(declaration, settings)).resolves.toBeUndefined();
  expect(settings.host.open.mock.calls).toEqual([['DEMO-1', 'main'], ['DEMO-2', 'main'], ['DEMO-1', 'main']]);
  expect(settings.tracker.markDelivered.mock.calls).toEqual([['DEMO-2'], ['DEMO-1']]);
});

it('selects a ticket once per answer when landing needs reconciliation after approval', async () => {
  const settings = config();
  const callbacks = createCallbackClient();
  const ticket = 'DEMO-1';
  settings.tracker.ready.mockResolvedValue([{ id: ticket, brief: 'Deliver the change' }]);
  settings.host.open.mockResolvedValue({ cwd: '/worktree', callbacks, recordTo: '/records' });
  const project = { ...settings, host: { ...settings.host, approvals: async () => callbacks } };
  const question = (gateId: string, input: Record<string, string>) => createCallbackGate({
    gateId, gateVersion: 1, decisionText: gateId, input,
    responseSchema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] },
  });
  const approval = question('approve', { kind: 'ticket-outcome', ticket });
  const recovery = question('reconcile land', { stage: 'land' });
  const answer = (request: typeof approval) => {
    const claim = callbacks.claim(request.requestId, 'owner');
    if (!claim.ok) throw Error('Expected an unanswered question');
    expect(callbacks.submit(request.requestId, claim.claimToken, 'owner', request.digest, { approved: true }).ok).toBe(true);
  };
  vi.mocked(run).mockImplementationOnce(async () => {
    callbacks.post(approval);
    return { outcome: { status: 'paused', summary: 'Approve delivery', data: approval } } as RunResult;
  }).mockImplementationOnce(async () => {
    callbacks.post(recovery);
    return { outcome: { status: 'paused', summary: 'Did landing finish?' } } as RunResult;
  }).mockRejectedValue(Error('Selected the same ticket twice without an answer'));

  const dispatch = () => runDeclaration(declaration, project);
  expect(await dispatch()).toMatchObject({ status: 'paused' });
  answer(approval);
  expect(await dispatch()).toMatchObject({ status: 'paused', summary: 'Did landing finish?' });
  expect(settings.host.open).toHaveBeenCalledTimes(2);
  expect(await dispatch()).toMatchObject({ status: 'paused', summary: 'Did landing finish?' });
  expect(settings.host.open).toHaveBeenCalledTimes(2);
  answer(recovery);
  vi.mocked(run).mockResolvedValueOnce({ outcome: { status: 'pass' } } as RunResult);
  expect(await dispatch()).toBeUndefined();
  expect(settings.host.open).toHaveBeenCalledTimes(3);
  expect(settings.tracker.markDelivered).toHaveBeenCalledExactlyOnceWith(ticket);
});

it('keeps runtime and host plumbing out of the published declaration', async () => {
  const workflow = await readFile(new URL('../assets/ticket/workflow.ts', import.meta.url), 'utf8');
  const declaration = workflow.replace(/session: '(?:continue|fresh)'|stalled: 'session'/gu, '');
  expect(declaration).not.toMatch(/@obversa\/runtime|\b(?:host|session|signal|RunOptions)\b|import\.meta/u);
});

function renamedTicket() {
  return dag({
    name: 'release-request', worktree: { from: 'main' },
    nodes: {
      deliver: { needs: ['accept'], job: pullRequestJob({ base: 'main' }) },
      accept: { needs: ['produce'], job: humanGate({ name: 'maintainer-decision', prompt: prompt('./approve.md') }) },
      produce: loop({ ...build, name: 'prepare-patch',
        body: agentJob({ label: 'patch-author', engine: 'writer', prompt: prompt('./write.md'), memory: curate() }) }),
    },
  });
}

it('compiles a renamed three-step delivery in dependency order, independent of property order', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'R-1', brief: 'Publish a report' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'pass' } } as RunResult);
  const workflow = defineJob(loop({ ...declaration, body: renamedTicket() }));
  await expect(runDeclaration(workflow, settings)).resolves.toBeUndefined();
  expect(vi.mocked(ticketDelivery).mock.calls[0]![0].names).toEqual({
    ticket: 'release-request', buildNode: 'produce', buildLoop: 'prepare-patch', writer: 'patch-author',
    approveNode: 'accept', gate: 'maintainer-decision', shipNode: 'deliver',
  });
  expect(settings.tracker.markDelivered).toHaveBeenCalledWith('R-1');
});

it('pins a receipt-backed landing binding before resuming an interrupted project', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'Ship safely' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'paused' } } as RunResult);
  const safe = { ...settings, host: { ...settings.host, target: { ...settings.host.target, landingRetrySafe: true } } };
  await runDeclaration(declaration, safe);
  expect(vi.mocked(ticketDelivery).mock.calls[0]![0].landingRetrySafe).toBe(true);
  await expect(runDeclaration(declaration, settings)).rejects.toThrow(/declaration changed/);
  expect(settings.host.open).toHaveBeenCalledTimes(1);
});

it('keeps an older pending ticket unmarked when the host starts offering safe landing retries', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'Ship safely' }, { id: 'U', brief: 'Ship the next ticket', blockedBy: ['T'] }]);
  vi.mocked(run).mockResolvedValueOnce({ outcome: { status: 'paused' } } as RunResult)
    .mockResolvedValue({ outcome: { status: 'pass' } } as RunResult);
  await runDeclaration(declaration, settings);
  const safe = { ...settings, host: { ...settings.host, target: { ...settings.host.target, landingRetrySafe: true } } };
  await runDeclaration(declaration, safe);
  expect(vi.mocked(ticketDelivery).mock.calls.map(([config]) => [config.ticket, config.landingRetrySafe])).toEqual([
    ['T', undefined], ['T', undefined], ['U', true],
  ]);
});

it('rejects a renamed landing wired to the builder before reading ready tickets', async () => {
  const renamed = renamedTicket();
  const invalid = { ...renamed, nodes: { ...renamed.nodes, deliver: { ...renamed.nodes.deliver, needs: ['produce'] } } };
  const settings = config();
  await expect(runDeclaration({ ...declaration, body: invalid }, settings)).rejects.toThrow(/deliver.needs.*accept/);
  expect(settings.tracker.ready).not.toHaveBeenCalled();
});

it('refuses renamed gates for a pending ticket before opening its worktree again', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'Ship safely' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'paused' } } as RunResult);
  await runDeclaration(declaration, settings);
  const renamed = renamedTicket();
  await expect(runDeclaration({ ...declaration, body: renamed }, settings)).rejects.toThrow(/pending.*declaration|declaration.*pending/);
  expect(settings.host.open).toHaveBeenCalledTimes(1);
});

it('records the declared actor and loop labels and asks the named human gate about the actual candidate', async () => {
  const runtime = await vi.importActual<typeof import('@obversa/runtime')>('@obversa/runtime');
  vi.mocked(run).mockImplementation(runtime.run);
  const recipe = await vi.importActual<typeof import('../src/ticket-delivery.js')>('../src/ticket-delivery.js');
  vi.mocked(ticketDelivery).mockImplementation(recipe.ticketDelivery);
  const main = join(records, 'main');
  const cwd = join(records, 'ticket');
  const git = (...args: string[]) => execFileSync('git', args);
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'base');
  git('-C', main, 'worktree', 'add', '-q', '-b', 'candidate', cwd);
  const renamed = renamedTicket();
  const nodes = { ...renamed.nodes, produce: { ...renamed.nodes.produce, until: [commandSucceeds(process.execPath, ['-e', 'process.exit(0)'])] } };
  const workflow = { ...declaration, body: { ...renamed, nodes } };
  for (const label of ['spec', 'standards', 'simplify']) await writeFile(join(records, label + '.md'), label);
  await writeFile(join(records, 'write.md'), 'Act on {{projectRules}} and {{openItems}}.');
  await writeFile(join(records, 'approve.md'), 'Ship {{tree}} to {{destination}}? {{report}}');
  const writer = scriptedEngine('writer', [async req => { await writeFile(join(req.cwd!, 'report'), 'ready'); return 'Written'; }]);
  const reader = scriptedEngine('reader', [req => JSON.stringify(req.prompt.startsWith('simplify\n')
    ? { findings: [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the report.'] } : { findings: [] })]);
  const callbacks = runtime.createCallbackClient();
  const recordTo = join(records, 'run.jsonl');
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'R1', brief: 'Deliver the report' }]);
  const outcome = await runDeclaration(workflow, {
    ...settings, projectRules: 'Keep IDs', openItems: 'Check CSV', curate: { recall: async () => ({ log: '', rules: '' }) },
    engines: { writer: engineSeat(writer, 'writer'), reader: engineSeat(reader, 'reader'), decision: engineSeat(reader, 'reader') },
    host: { ...settings.host, open: async () => ({ cwd, callbacks, recordTo }), target: { ...settings.host.target,
      signoff: (candidate, question, ctx, gate) => runtime.approval(gate!, { question, input: { tree: candidate.tree } })(ctx),
    } },
  });
  expect(outcome?.status, outcome?.summary).toBe('paused');
  expect(callbacks.listPending()[0]?.gateId).toBe('maintainer-decision');
  expect(writer.calls[0]!.prompt).toContain('Keep IDs and Check CSV');
  const events = (await readFile(recordTo, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const labels = events.filter(event => event.kind === 'job:start').map(event => event.label);
  expect(labels).toEqual(expect.arrayContaining(['prepare-patch', 'patch-author', 'maintainer-decision']));
  expect(events.some(event => event.path?.includes('release-request'))).toBe(true);
  expect(settings.host.target.land).not.toHaveBeenCalled();
});

it('reuses the pending ticket when the same named nodes are listed in a different order', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'Ship safely' }]);
  vi.mocked(run).mockResolvedValueOnce({ outcome: { status: 'paused' } } as RunResult).mockResolvedValue({ outcome: { status: 'pass' } } as RunResult);
  await runDeclaration(declaration, settings);
  const { ship, build, approve } = body.nodes;
  await expect(runDeclaration({ ...declaration, body: { ...body, nodes: { ship, build, approve } } }, settings)).resolves.toBeUndefined();
  expect(settings.tracker.markDelivered).toHaveBeenCalledExactlyOnceWith('T');
});

it('rejects a requested local commit before reading tickets when the host cannot retain one', async () => {
  const settings = config();
  const withCommit = { ...declaration, body: { ...body, nodes: { ...body.nodes, build: { ...build, commit: true } } } };
  await expect(runDeclaration(withCommit, settings)).rejects.toThrow(/checkpoint/);
  expect(settings.tracker.ready).not.toHaveBeenCalled();
});

it('validates the copied declaration and calls operator bindings without claiming a ticket', async () => {
  const { validateProject } = await import('../src/ticket-project.js');
  await cp(new URL('../assets/ticket/', import.meta.url), records, { recursive: true });
  const workflowUrl = pathToFileURL(join(records, 'workflow.ts'));
  const { default: workflow } = await import('../assets/ticket/workflow.ts');
  const connected = config();
  const settings = {
    engines: { claude: { adapter: 'A', model: 'writer' }, codex: { adapter: 'B', model: 'reviewer' }, jev: { adapter: 'jev-api', model: 'jev-1.14.0' } },
    workerTimeoutMs: 1000, tokenBudget: 1000, records, worktrees: records, bindings: vi.fn(() => ({ ...connected, engines: { A: vi.fn(), B: vi.fn(), 'jev-api': vi.fn() } })),
    projectRules: 'Preserve the public API.', openItems: 'None.',
  };
  await expect(validateProject(workflowUrl, settings, workflow)).rejects.toThrow(/PROJECT-ID[\s\S]*acceptance.cjs/);
  await writeFile(join(records, 'acceptance.cjs'), 'process.exit(0)');
  const check = workflow.body.nodes.build;
  if (!check || !('review' in check)) throw new Error('Expected a build loop in the copied workflow');
  const wrongFamily = { ...workflow, body: { ...workflow.body, nodes: { ...workflow.body.nodes,
    build: { ...check, review: { ...check.review, verify: agentCheck({ engine: 'codex', prompt: prompt('./verify.md') }) } },
  } } };
  const verifyLine = (await readFile(workflowUrl, 'utf8')).split('\n').findIndex(line => line.includes('verify: agentCheck')) + 1;
  await expect(validateProject(workflowUrl, settings, wrongFamily)).rejects.toThrow('workflow.ts:' + verifyLine + ': verify.engine must use a different model family from the spec reviewer so an independent model checks its findings');
  const configured = { ...workflow, over: { ...workflow.over, project: 'actual-id' } };
  await validateProject(workflowUrl, { ...settings, openItems: '' }, configured);
  expect(connected.tracker.ready).not.toHaveBeenCalled();
  await expect(validateProject(workflowUrl, { ...settings, bindings: () => ({ ...connected, engines: {} }) }, configured))
    .rejects.toThrow(/engine factory.*A/);
  const connectionKeys = ['LINEAR_API_KEY', 'OBVERSA_LINEAR_DELIVERED_STATE_ID', 'OBVERSA_GITHUB_REPO', 'GITHUB_TOKEN'];
  for (const key of connectionKeys) vi.stubEnv(key, '');
  try {
    const operator = await import('../assets/ticket/obversa.config.ts');
    const message = await validateProject(workflowUrl, operator.settings, workflow).catch((e: Error) => e.message);
    for (const fragment of [...connectionKeys, 'PROJECT-ID', 'REQUIRED-CHECK-NAME']) expect(message).toContain(fragment);
  } finally { vi.unstubAllEnvs(); }
  await expect(validateProject(workflowUrl, { ...settings, openItems: undefined }, workflow)).rejects.toThrow(/review-spec\.md:\d+.*openItems/);
  await expect(validateProject(workflowUrl, { ...settings, engines: { claude: settings.engines.claude } }, workflow)).rejects.toThrow(/workflow\.ts:\d+.*codex/);
  const moduleText = await readFile(workflowUrl, 'utf8');
  const withMax = moduleText.replace("  name: 'build',", "  name: 'build',\n  max: 0,");
  await writeFile(workflowUrl, withMax);
  const maxLine = withMax.slice(0, withMax.indexOf('  max: 0,')).split('\n').length;
  const invalidBuild = { ...workflow, body: { ...workflow.body, nodes: { ...workflow.body.nodes, build: { ...workflow.body.nodes.build, max: 0 } } } };
  await expect(validateProject(workflowUrl, settings, invalidBuild)).rejects.toThrow('workflow.ts:' + maxLine + ': build.max');
  await writeFile(join(records, 'prompts', 'continue-repairs.md'), 'Continue {{ticket}}?\n{{badSlot}}');
  await expect(validateProject(workflowUrl, settings, workflow)).rejects.toThrow(/continue-repairs\.md:2.*badSlot/);
  await writeFile(join(records, 'prompts', 'continue-repairs.md'), 'Continue {{ticket}}?');
  await writeFile(join(records, 'prompts', 'approve.md'), '# Approve\n{{unknown}}');
  await expect(validateProject(workflowUrl, settings, workflow)).rejects.toThrow(/approve\.md:2.*unknown/);
  expect(settings.bindings).toHaveBeenCalled();
});

it('checks the bound verifier family against every reviewer before opening intake', async () => {
  const verify = agentCheck({ engine: 'verifier', prompt: prompt('./verify.md') });
  const review = { ...build.review, verify };
  const checked = { ...declaration, body: { ...body, nodes: { ...body.nodes, build: { ...build, review } } } };
  const fixture = config();
  const engines = { ...fixture.engines, verifier: seat('reader') };
  await expect(runDeclaration(checked, { ...fixture, engines })).rejects.toThrow(/verify.*different model family.*spec/);
  expect(fixture.tracker.ready).not.toHaveBeenCalled();
  engines.verifier = seat('independent');
  await writeFile(join(records, 'verify.md'), '{{unknown}}');
  await expect(runDeclaration(checked, { ...fixture, engines })).rejects.toThrow(/verify.md:1.*unknown/);
  await writeFile(join(records, 'verify.md'), '{{finding}}');
  fixture.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'A ticket' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'pass' } } as RunResult);
  await runDeclaration(checked, { ...fixture, engines });
  expect(vi.mocked(ticketDelivery).mock.calls[0]?.[0].loop.verify).toEqual({ seat: engines.verifier, prompt: './verify.md' });
});

it('checks the synthesis prompt and requires a verifier before polling tickets', async () => {
  const synthesise = agentCheck({ engine: 'writer', prompt: prompt('./synthesis.md') });
  const verify = agentCheck({ engine: 'writer', prompt: prompt('./verify.md') });
  const project = (panel: typeof build.review) => ({ ...declaration, body: { ...body,
    nodes: { ...body.nodes, build: { ...build, review: panel } },
  } });
  const fixture = config();
  await expect(runDeclaration(project({ ...build.review, synthesise }), fixture)).rejects.toThrow(/synthesise.*requires.*verify/);
  await writeFile(join(records, 'verify.md'), '{{others}} {{finding}}');
  await writeFile(join(records, 'synthesis.md'), '{{unknown}}');
  await expect(runDeclaration(project({ ...build.review, synthesise, verify }), fixture)).rejects.toThrow(/synthesis.md:1.*unknown/);
  expect(fixture.tracker.ready).not.toHaveBeenCalled();
  await writeFile(join(records, 'synthesis.md'), '{{brief}} {{findings}}');
  fixture.tracker.ready.mockResolvedValue([{ id: 'T', brief: 'A ticket' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'pass' } } as RunResult);
  await runDeclaration(project({ ...build.review, synthesise, verify }), fixture);
  expect(vi.mocked(ticketDelivery).mock.calls[0]?.[0].loop).toMatchObject({ synthesise: { seat: fixture.engines.writer, prompt: './synthesis.md' } });
});

it('checks that project context has a tracker source before opening an issue', async () => {
  const settings = config();
  const workflow = { ...declaration, brief: prompt('./project.md') };
  await expect(runDeclaration(workflow, settings)).rejects.toThrow(/tracker.project/);
  expect(settings.host.open).not.toHaveBeenCalled();
});

it('reports remaining blocked work instead of completing the project', async () => {
  const settings = config();
  const issue = { id: 'DEMO-2', title: 'Finish', brief: 'Use shared data', state: 'unstarted', priority: 1,
    blockedBy: ['EXTERNAL'], relations: [] };
  const project = async () => ({ goal: 'Demo', description: '', issues: [issue] });
  settings.tracker.ready.mockResolvedValue([issue]);
  const workflow = { ...declaration, order: ['unblocked', 'priority', 'most-unblocking'] };
  const outcome = await runDeclaration(workflow, { ...settings, tracker: { ...settings.tracker, project } });
  expect(outcome).toMatchObject({ status: 'paused', summary: expect.stringContaining('DEMO-2') });
  expect(settings.host.open).not.toHaveBeenCalled();
});

it('delegates a pending issue once per attempt with its saved scope and records only a checked delivery', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'A', brief: 'Original issue wording' }]);
  const recordPath = join(records, 'delegated.jsonl');
  const runIssue = vi.fn<NonNullable<ProjectConfig['runIssue']>>()
    .mockResolvedValueOnce({ outcome: { status: 'paused', summary: 'Waiting for approval' } })
    .mockResolvedValueOnce({ outcome: { status: 'pass' }, cwd: records, recordPath });
  const scoped = { ...settings, runIssue, projectBrief: 'Project context supplied by the outer runner' };
  expect(await runDeclaration(declaration, scoped)).toMatchObject({ status: 'paused' });
  expect(runIssue).toHaveBeenCalledTimes(1);
  expect(settings.tracker.markDelivered).not.toHaveBeenCalled();
  await expect(runDeclaration(declaration, { ...scoped, projectBrief: 'Changed context' })).rejects.toThrow('declaration changed');
  expect(runIssue).toHaveBeenCalledTimes(1);
  await writeFile(recordPath, [
    { kind: 'dag:node', node: 'reviewed', path: ['ticket'], phase: 'done', outcome: { status: 'pass', data: {
      candidate: { ticket: 'A', base: 'a'.repeat(40), tree: 'b'.repeat(40) }, projectDelivery: { files: ['guide.md'], decisions: [] },
    } } },
    { kind: 'dag:node', node: 'land', path: ['ticket'], phase: 'done', outcome: { status: 'pass' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  settings.tracker.ready.mockResolvedValue([{ id: 'A', brief: 'Changed live wording' }]);
  expect(await runDeclaration(declaration, scoped)).toBeUndefined();
  expect(runIssue.mock.calls).toEqual([[{ ticket: 'A', brief: 'Original issue wording', projectBrief: scoped.projectBrief }],
    [{ ticket: 'A', brief: 'Original issue wording', projectBrief: scoped.projectBrief }]]);
  expect(run).not.toHaveBeenCalled();
  expect(ticketDelivery).not.toHaveBeenCalled();
  expect(settings.host.open).not.toHaveBeenCalled();
  expect(settings.tracker.markDelivered).toHaveBeenCalledExactlyOnceWith('A');
});

it.each(['missing', 'review without land'] as const)('refuses delegated pass with %s evidence', async mode => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'X', brief: 'Do it' }]);
  const recordPath = join(records, 'unlanded.jsonl');
  if (mode === 'review without land') await writeFile(recordPath, JSON.stringify({
    kind: 'dag:node', node: 'reviewed', path: ['ticket'], phase: 'done', outcome: { status: 'pass', data: {
      candidate: { ticket: 'X' }, projectDelivery: { files: [], decisions: [] },
    } },
  }));
  const runIssue = vi.fn<NonNullable<ProjectConfig['runIssue']>>().mockResolvedValue({
    outcome: { status: 'pass' }, ...(mode === 'review without land' && { cwd: records, recordPath }),
  });
  await expect(runDeclaration(declaration, { ...settings, runIssue })).rejects.toThrow(/record|land/i);
  expect(runIssue).toHaveBeenCalledTimes(1);
  expect(settings.tracker.markDelivered).not.toHaveBeenCalled();
});

it('returns a delegated refusal without running or marking the issue', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'X', brief: 'Do it' }]);
  const outcome = { status: 'fail', summary: 'Stopped by the owner' } as const;
  const runIssue = vi.fn<NonNullable<ProjectConfig['runIssue']>>().mockResolvedValue({ outcome });
  await writeFile(join(records, 'approve.md'), 'Review {{milestone}}');
  const checkpointed = { ...declaration, body: { ...body, nodes: { ...body.nodes, build: { ...build, commit: true } } } };
  expect(await runDeclaration(checkpointed, { ...settings, runIssue })).toEqual(outcome);
  expect(runIssue).toHaveBeenCalledTimes(1);
  expect(settings.tracker.markDelivered).not.toHaveBeenCalled();
});

it('passes outer project context into the existing ticket workflow without an authored project brief', async () => {
  const settings = config();
  settings.tracker.ready.mockResolvedValue([{ id: 'A', brief: 'Original issue wording' }]);
  vi.mocked(run).mockResolvedValue({ outcome: { status: 'paused' } } as RunResult);
  expect(await runDeclaration(declaration, { ...settings, projectBrief: 'Outer context' })).toMatchObject({ status: 'paused' });
  expect(ticketDelivery).toHaveBeenCalledWith(expect.objectContaining({ ticket: 'A', projectBrief: 'Outer context' }));
});

it.each(['between runs', 'during C'] as const)('parks a brief and resumes in dependency order when answered %s', async timing => {
  const settings = config();
  const issues = ['A','B','C'].map((id, index) => ({id, title:id, brief:'Deliver '+id,
    blockedBy:id==='B'?['A']:[], relations:[], state:'ready', priority:index+1}));
  const tracker = {...settings.tracker, project:async()=>({goal:'Ship',description:'',issues}),
    ready:async()=>issues.filter(issue=>issue.state==='ready'),
    markDelivered:async(id:string)=>{issues.find(issue=>issue.id===id)!.state='completed';}};
  let waiting = true;
  const calls: string[] = [];
  const runIssue:NonNullable<ProjectConfig['runIssue']> = async ({ticket}) => {
    calls.push(ticket);
    if(ticket==='C' && timing==='during C') waiting=false;
    if(ticket==='A' && waiting) return {outcome:{status:'paused',summary:'A waits for a brief',data:{ownerWait:'brief'}}};
    const recordPath =join(records,ticket+'.jsonl');
    await writeFile(recordPath,[
      {kind:'dag:node',node:'reviewed',path:['ticket'],phase:'done',outcome:{status:'pass',data:{
        candidate:{ticket,base:'a'.repeat(40),tree:'b'.repeat(40)},projectDelivery:{files:[ticket+'.txt'],decisions:[]}}}},
      {kind:'dag:node',node:'land',path:['ticket'],phase:'done',outcome:{status:'pass'}},
    ].map(row=>JSON.stringify(row)).join('\n'));
    return {outcome:{status:'pass'},cwd:records,recordPath};
  };
  const options = {...settings,tracker,runIssue,isIssueWaiting:async(id:string)=>id==='A' && waiting};
  const workflow={...declaration,max:3,order:['unblocked','priority','most-unblocking']};
  if (timing === 'during C') {
    expect(await runDeclaration(workflow,options)).toBeUndefined();
    expect(calls).toEqual(['A','C','A','B']);
    return;
  }
  expect(await runDeclaration(workflow,options)).toMatchObject({status:'paused',summary:expect.stringContaining('A')});
  expect(calls).toEqual(['A','C']);
  expect(await runDeclaration(workflow,options)).toMatchObject({status:'paused'});
  expect(calls).toEqual(['A','C']);
  waiting=false;
  expect(await runDeclaration(workflow,options)).toBeUndefined();
  expect(calls).toEqual(['A','C','A','B']);
});

it('reopens a parked project when another project lands, and grants its resumed ticket the next worker slot', async () => {
  const { dispatchProjects } = await import('../src/project-dispatch.js');
  const log: string[] = [];
  const done = new Set<string>();
  const makeProject = (id: string, tickets: readonly string[]) => {
    const settings = config();
    const issues = tickets.map(name => ({id:name, title:name, brief:name, priority:name==='A'?1:name==='C'?2:3,
      blockedBy:[], relations:[], state:'ready'}));
    const workflow = {...declaration, over:{...declaration.over,project:id}, max:3, order:['unblocked','priority','most-unblocking']};
    const tracker = {...settings.tracker,
      project:async()=>({goal:id,description:'',issues:issues.map(issue=>({...issue,state:done.has(issue.id)?'completed':'ready'}))}),
      ready:async()=>issues.filter(issue=>!done.has(issue.id)),markDelivered:async(ticket:string)=>{done.add(ticket);}};
    const runIssue: NonNullable<ProjectConfig['runIssue']> = async ({ticket}) => {
      log.push(ticket);
      if(ticket==='A' && !done.has('C')) return {outcome:{status:'paused',summary:'A waits',data:{ownerWait:'brief'}}};
      const recordPath=join(records,ticket+'.jsonl');
      await writeFile(recordPath,[
        {kind:'dag:node',node:'reviewed',path:['ticket'],phase:'done',outcome:{status:'pass',data:{
          candidate:{ticket,base:'a'.repeat(40),tree:'b'.repeat(40)},projectDelivery:{files:[],decisions:[]}}}},
        {kind:'dag:node',node:'land',path:['ticket'],phase:'done',outcome:{status:'pass'}},
      ].map(event=>JSON.stringify(event)).join('\n'));
      return {outcome:{status:'pass'},cwd:records,recordPath};
    };
    return {id,declaration:workflow,workflowUrl:join(records,'workflow.ts'),config:{...settings,tracker,runIssue,
      isIssueWaiting:async(ticket:string)=>ticket==='A'&&!done.has('C')}};
  };
  const outcomes=await dispatchProjects([makeProject('p',['A']),makeProject('q',['C','D'])]);
  expect([...outcomes.values()]).toEqual([undefined,undefined]);
  expect(log).toEqual(['A','C','A','D']);
});

it('an owner answer resumes only its admitted ticket while an unrelated interrupted ticket stays pending', async () => {
  const settings=config(), issues=['A','B'].map(id=>({id,title:id,brief:'Deliver '+id,blockedBy:[],relations:[],state:'ready',priority:1}));
  const tracker={...settings.tracker,ready:async()=>issues,project:async()=>({goal:'Ship',description:'',issues})};
  const calls:string[]=[];let answered=false;
  const runIssue:NonNullable<ProjectConfig['runIssue']>=async({ticket})=>{
    calls.push(ticket);
    if(ticket==='B')throw Error('B interrupted');
    return {outcome:{status:'paused',summary:'A waits',data:answered?{}:{ownerWait:'brief'}}};
  };
  const options={...settings,tracker,runIssue,isIssueWaiting:async(id:string)=>id==='A'&&!answered};
  await expect(runDeclaration({...declaration,max:2},options)).rejects.toThrow('B interrupted');
  expect(calls).toEqual(['A','B']);
  answered=true;
  await runDeclaration({...declaration,max:2},{...options,resumeTicket:'A'});
  expect(calls).toEqual(['A','B','A']);
});
