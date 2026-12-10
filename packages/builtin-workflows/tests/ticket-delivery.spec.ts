import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { approval, createCallbackClient, kickback, run, type Outcome } from '@obversa/runtime';
import { ticketDelivery, type TicketCandidate, type TicketDeliveryConfig } from '../src/ticket-delivery.js';
import { dag } from '../src/ticket-project.js';
import { captureProjectDelivery } from '../src/project-brief.js';
import { ticketProgress } from '../src/ticket-progress.js';
import { scriptedEngine, seat } from './scripted-engine.js';

// These integration cases create linked worktrees and run real commands across several rounds.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function statusOf({ outcome }: { outcome: Outcome }) {
  const stages = Object.entries((outcome.data ?? {}) as Record<string, Outcome>);
  const failures = stages.filter(([, stage]) => stage?.status === 'fail')
    .map(([name, stage]) => name + ': ' + (stage.summary ?? stage.error?.message));
  return expect(outcome.status, [outcome.summary, ...failures].filter(Boolean).join('\n'));
}

const correctnessReview = new URL('../assets/runtime/correctness-review.md', import.meta.url).href;
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'obversa-ticket-'));
  dirs.push(dir);
  const main = join(dir, 'main');
  const cwd = join(dir, 'ticket');
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=Example', '-c', 'user.email=example@example.com',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
  git('-C', main, 'worktree', 'add', '-q', '-b', 'ticket', cwd);
  const memory = vi.fn(async () => 'Keep the existing export.');
  const builder = scriptedEngine('builder', [async (request, call) => {
    await writeFile(join(request.cwd!, 'result.txt'), String(call));
    return 'built';
  }]);
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify({ findings: n === 1 ? ['First fault', 'Second fault'] : [] })]);
  const signoff = vi.fn(async (_candidate: TicketCandidate, _question: string): Promise<Outcome> => ({ status: 'pass' }));
  const land = vi.fn(async (_candidate: TicketCandidate): Promise<Outcome> => ({ status: 'pass' }));
  const config: TicketDeliveryConfig = {
    reviewKind: 'correctness', ticket: 'EX-1', destination: 'refs/heads/main', brief: 'Write the result.', memory, signoff, land,
    loop: {
      body: seat(builder, 'builder'), review: seat(reader, 'reader'), max: 3,
      until: [{ command: process.execPath, args: ['-e', 'require("fs").accessSync("result.txt")'] }],
    },
  };
  return { dir, cwd, main, git, config, builder, reader, memory, signoff, land };
}

it('checks and revises the same worktree, then hands the exact reviewed Git tree to landing', async () => {
  const f = await fixture();
  const result = await run(ticketDelivery(f.config), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(f.builder.calls).toHaveLength(2);
  expect(f.builder.calls[0]!.prompt).toContain('Keep the existing export.');
  expect(f.builder.calls[1]!.prompt).toContain('First fault');
  expect(f.builder.calls[1]!.prompt).toContain('Second fault');
  expect(f.reader.calls[0]!.workspaceMode).toBe('read');
  expect(f.memory).toHaveBeenCalledTimes(1);
  const [candidate, question] = f.signoff.mock.calls[0]!;
  expect(question).toContain(candidate.tree);
  expect(f.git('-C', f.cwd, 'show', candidate.tree + ':result.txt')).toBe('2');
  expect(f.land.mock.calls[0]![0]).toEqual(candidate);
});

it('shares the project brief beside the issue and retains exact delivered file paths', async () => {
  const f = await fixture();
  const projectBrief = 'Project goal: replace the client without downtime';
  const builder = scriptedEngine('builder', [async (request, call) => {
    await writeFile(join(request.cwd!, 'result.txt'), String(call));
    return 'Write the reviewed result to result.txt.\n\n## Decisions\n- Keep the existing file name.\n- Write plain text.\n\n## Checks\n- Read back the file.';
  }]);
  f.land.mockResolvedValue({ status: 'pass', summary: 'Delivered to intake' });
  const recordTo = join(f.dir, 'project.jsonl');
  const job = ticketDelivery({
    ...f.config, projectBrief, issue: ({ build, queueOutcome }) => dag(build, queueOutcome),
    checkpoint: async ({base,tree}) => f.git('-C', f.cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.com',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', base, '-m', 'Record the generated result'),
    loop: { ...f.config.loop, body: seat(builder, 'builder'), commit: true },
  });
  const result = await run(job, { cwd: f.cwd, recordTo });
  statusOf(result).toBe('pass');
  for (const prompt of [builder.calls[0]!.prompt, f.reader.calls[0]!.prompt, f.signoff.mock.calls[0]![1]]) {
    expect(prompt).toContain(projectBrief);
    expect(prompt).toContain(f.config.brief);
  }
  expect(builder.calls[0]!.prompt).toContain('## Decisions');
  expect(captureProjectDelivery({ id: f.config.ticket, title: 'Write a result' }, result.outcome, recordTo)).toMatchObject({
    title: 'Write a result', outcome: 'Write the reviewed result to result.txt.', files: ['result.txt'],
    decisions: ['Keep the existing file name.', 'Write plain text.'],
    candidate: { base: f.land.mock.calls[0]![0].base, tree: f.land.mock.calls[0]![0].tree, commit: f.land.mock.calls[0]![0].commit },
  });
});

it('stops red checks before review, signoff and landing', async () => {
  const f = await fixture();
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop, until: [{ command: process.execPath, args: ['-e', 'process.exit(1)'] }], max: 1 } });
  statusOf(await run(job, { cwd: f.cwd })).not.toBe('pass');
  expect(f.builder.calls).toHaveLength(1);
  expect(f.reader.calls).toHaveLength(0);
  expect(f.signoff).not.toHaveBeenCalled();
  expect(f.land).not.toHaveBeenCalled();
});

it.each([true,false])('asks the owner only for a diagnosed check blocker (%s)',async blocked=>{
  const f=await fixture();
  const callbacks=createCallbackClient();
  const review=seat(scriptedEngine('reader',[()=> '{"findings":[]}']), 'reader');
  const reason='settings.spec.ts did not run because apps/api/.env is missing. Remaining suites are unverified.';
  const job=ticketDelivery({...f.config, checkBlocker:async()=>blocked ? reason : undefined,
    loop:{...f.config.loop,review,until:[{command:process.execPath,args:['-e','process.exit(Number(require("fs").readFileSync("result.txt"))===1 ? 1 : 0)']}]}});
  statusOf(await run(job,{cwd:f.cwd,callbacks})).toBe(blocked?'paused':'pass');
  expect(f.builder.calls.length).toBe(blocked?1:2);
  if(blocked) expect((await callbacks.listPending())[0]?.decisionText).toContain(reason);
});

it('resumes pending signoff without asking the team again and refuses changed bytes', async () => {
  const f = await fixture();
  f.signoff.mockResolvedValueOnce({ status: 'paused', summary: 'Waiting for a person' });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'run.jsonl') };
  statusOf(await run(ticketDelivery(f.config), options)).toBe('paused');
  expect(f.land).not.toHaveBeenCalled();
  expect(await readFile(options.recordTo, 'utf8')).toContain('approve.md');
  await writeFile(join(f.cwd, 'result.txt'), 'other bytes');
  const again = await run(ticketDelivery(f.config), { ...options, resume: true });
  statusOf(again).not.toBe('pass');
  expect(f.memory).toHaveBeenCalledTimes(1);
  expect(f.builder.calls).toHaveLength(2);
  expect(f.land).not.toHaveBeenCalled();
});

it.each([[false, false], [true, false], [false, true], [true, true]])('replays interrupted landing only when the host declares it safe (safe %s, prior revision %s)', async (retrySafe, revision) => {
  const f = await fixture();
  const reader = revision ? f.reader : scriptedEngine('reader', [() => '{"findings":[]}']);
  const config = { ...f.config, loop: { ...f.config.loop, review: seat(reader, 'reader') }, ...(retrySafe && { landingRetrySafe: true }) };
  const options = { cwd: f.cwd, callbacks: createCallbackClient(), recordTo: join(f.dir, 'land.jsonl') };
  statusOf(await run(ticketDelivery(config), options)).toBe('pass');
  const lines = (await readFile(options.recordTo, 'utf8')).trimEnd().split('\n');
  const start = lines.findIndex(line => {
    const event = JSON.parse(line);
    return event.kind === 'dag:node' && event.node === 'land' && event.phase === 'start';
  });
  expect(start).toBeGreaterThan(0);
  await writeFile(options.recordTo, lines.slice(0, start + 1).join('\n') + '\n');
  const result = await run(ticketDelivery(config), { ...options, resume: true });
  statusOf(result).toBe(retrySafe ? 'pass' : 'paused');
  expect(f.land).toHaveBeenCalledTimes(retrySafe ? 2 : 1);
  expect(f.signoff).toHaveBeenCalledTimes(1);
});

it.each([false, true])('reruns interrupted checks on the saved build after opt-in (already waiting %s)', async waiting => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [() => '{"findings":[]}']);
  const checkLog = join(f.dir, 'check-calls.txt');
  const until = [{ command: process.execPath, args: ['-e',
    'require("fs").accessSync("result.txt"); require("fs").appendFileSync(process.argv[1], "checked\\n")',
    checkLog] }];
  const config = { ...f.config, loop: { ...f.config.loop, until, review: seat(reader, 'reader') } };
  const callbacks = createCallbackClient();
  const options = { cwd: f.cwd, callbacks, recordTo: join(f.dir, 'checks.jsonl') };
  statusOf(await run(ticketDelivery(config), options)).toBe('pass');
  const lines = (await readFile(options.recordTo, 'utf8')).trimEnd().split('\n');
  const start = lines.findIndex(line => {
    const event = JSON.parse(line);
    return event.kind === 'dag:node' && event.node === 'checks' && event.phase === 'start';
  });
  expect(start).toBeGreaterThan(0);
  await writeFile(options.recordTo, lines.slice(0, start + 1).join('\n') + '\n');
  if (waiting) {
    statusOf(await run(ticketDelivery(config), { ...options, resume: true })).toBe('paused');
    expect(await callbacks.listPending()).toHaveLength(1);
  }
  statusOf(await run(ticketDelivery({ ...config, checksRetrySafe: true }), { ...options, resume: true })).toBe('pass');
  expect(await callbacks.listPending()).toHaveLength(0);
  expect(f.builder.calls).toHaveLength(1);
  expect(reader.calls).toHaveLength(2);
  expect(await readFile(checkLog, 'utf8')).toBe('checked\nchecked\n');
});

it.each(['build','review','criteria','signoff'])('recovers interrupted isolated ticket work at %s only after the host opts in', async stage => {
  const f = await fixture();
  const reader = scriptedEngine('reader',[()=> '{"findings":[]}']);
  const builder = scriptedEngine('builder',[async (request,call) => {
    if (call===2) expect(await readFile(join(request.cwd!,'result.txt'),'utf8')).toBe('partial');
    await writeFile(join(request.cwd!,'result.txt'),'completed');
    return 'built';
  }]);
  const criteria = vi.fn(async (): Promise<Outcome> => ({status:'pass'}));
  const config = {...f.config,verifyCriteria:criteria,loop:{...f.config.loop,body:seat(builder,'builder'),review:seat(reader,'reader')}};
  const callbacks=createCallbackClient();
  const options={cwd:f.cwd,callbacks,recordTo:join(f.dir,'interrupted.jsonl')};
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(ticketDelivery(config),options)).toBe('paused');
  const lines=(await readFile(options.recordTo,'utf8')).trimEnd().split('\n');
  const start=lines.findIndex(line=>{const e=JSON.parse(line); return e.kind==='dag:node' && e.node===stage && e.phase==='start';});
  expect(start).toBeGreaterThan(0);
  await writeFile(options.recordTo,lines.slice(0,start+1).join('\n')+'\n');
  if (stage==='build') await writeFile(join(f.cwd,'result.txt'),'partial');
  statusOf(await run(ticketDelivery(config),{...options,resume:true})).toBe('paused');
  expect(await callbacks.listPending()).toHaveLength(1);
  statusOf(await run(ticketDelivery({...config,isolatedWorkRetrySafe:true}),{...options,resume:true})).toBe('paused');
  expect(await callbacks.listPending()).toHaveLength(0);
  expect(builder.calls).toHaveLength(stage==='build'?2:1);
  expect(await readFile(join(f.cwd,'result.txt'),'utf8')).toBe('completed');
  expect(f.land).not.toHaveBeenCalled();
  expect(f.signoff).toHaveBeenCalledTimes(2);
});

it('refuses a shared checkout and matching model families', async () => {
  const f = await fixture();
  statusOf(await run(ticketDelivery(f.config), { cwd: f.main })).toBe('fail');
  expect(f.builder.calls).toHaveLength(0);
  expect(() => ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: f.config.loop.body } })).toThrow(/family/i);
});

it('checks every template before asking an engine, and names the bad line', async () => {
  const f = await fixture();
  const path = join(f.dir, 'assets');
  await cp(new URL('../assets/ticket', import.meta.url), path, { recursive: true });
  await writeFile(join(path, 'prompts/approve.md'), 'Approve?\n{{typo}}');
  const result = await run(ticketDelivery({ ...f.config, files: {
    workflowUrl: pathToFileURL(join(path, 'workflow.ts')),
    build: 'prompts/implement.md', review: correctnessReview, approve: 'prompts/approve.md',
  } }), { cwd: f.cwd });
  statusOf(result).toBe('fail');
  expect(JSON.stringify(result.outcome)).toContain('approve.md:2');
  expect(f.builder.calls).toHaveLength(0);
});

it('requires the approval prompt to display the commit before starting a checkpointed run', async () => {
  const f = await fixture();
  const path = join(f.dir, 'assets');
  await cp(new URL('../assets/ticket', import.meta.url), path, { recursive: true });
  await writeFile(join(path, 'prompts/approve.md'), 'Approve this tree? {{tree}}');
  const result = await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, commit: true }, checkpoint: vi.fn(), files: {
    workflowUrl: pathToFileURL(join(path, 'workflow.ts')),
    build: 'prompts/implement.md', review: correctnessReview, approve: 'prompts/approve.md',
  } }), { cwd: f.cwd });
  statusOf(result).toBe('fail');
  expect(JSON.stringify(result.outcome)).toContain('approve.md:1: checkpoint approval requires {{milestone}}');
  expect(f.builder.calls).toHaveLength(0);
});

it.each([
  { tools: ['Read', 'Grep', 'Edit'], read: ['Read', 'Grep'] },
  { tools: ['read_file', 'grep', 'list_dir', 'edit_file'], read: ['read_file', 'grep', 'list_dir'] },
])('preserves the reviewer adapter’s tool names and limits both tool lists to reading ($tools)', async ({ tools, read }) => {
  const f = await fixture();
  const reviewer = { ...seat(f.reader, 'reader'), identity: { ...seat(f.reader, 'reader').identity, tools } };
  statusOf(await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: reviewer } }), { cwd: f.cwd })).toBe('pass');
  expect(f.reader.calls[0]!.tools).toEqual(read);
  expect(f.reader.calls[0]!.allowedTools).toEqual(read);
});

it('reopens the same approval wording after workflow files change', async () => {
  const f = await fixture();
  const path = join(f.dir, 'assets');
  await cp(new URL('../assets/ticket', import.meta.url), path, { recursive: true });
  const files = { workflowUrl: pathToFileURL(join(path, 'workflow.ts')), build: 'prompts/implement.md', review: correctnessReview, approve: 'prompts/approve.md' };
  f.signoff.mockResolvedValueOnce({ status: 'paused' });
  const config = { ...f.config, files };
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'review.jsonl') };
  statusOf(await run(ticketDelivery(config), options)).toBe('paused');
  expect(f.builder.calls).toHaveLength(2);
  const before = f.signoff.mock.calls[0]![1];
  await writeFile(join(path, files.approve), 'Different approval');
  const resumed = await run(ticketDelivery(config), { ...options, resume: true });
  statusOf(resumed).toBe('pass');
  expect(f.signoff.mock.calls[1]![1]).toEqual(before);
  expect(f.builder.calls).toHaveLength(2);
  expect(f.memory).toHaveBeenCalledTimes(1);
});

it('uses and records edited operator wording on the next unfinished review while preserving the partial worktree',async()=>{
  const f=await fixture();
  const dir=join(f.dir,'templates');
  await cp(new URL('../assets/ticket',import.meta.url),dir,{recursive:true});
  await writeFile(join(dir,'review.md'),'Original {{projectRules}}');
  const files={workflowUrl:pathToFileURL(join(dir,'workflow.ts')),build:'prompts/implement.md',approve:'prompts/approve.md',review:'review.md'};
  const reader=scriptedEngine('reader',[()=> 'invalid',()=> '{"findings":[]}']);
  const config={...f.config,projectRules:'initial rules',files,loop:{...f.config.loop,review:seat(reader,'reader')}};
  const options={cwd:f.cwd,recordTo:join(f.dir,'edits.jsonl')};
  statusOf(await run(ticketDelivery({...config,editablePrompts:{projectRules:'initial rules'}}),options)).toBe('fail');
  await writeFile(join(dir,'review.md'),'Revised instructions: {{projectRules}}');
  statusOf(await run(ticketDelivery({...config,editablePrompts:{projectRules:'revised rules'}}),{...options,resume:true})).toBe('pass');
  expect(f.builder.calls).toHaveLength(1);
  expect(reader.calls.at(-1)?.prompt).toContain('Revised instructions: revised rules');
  expect(await readFile(options.recordTo,'utf8')).toContain('Operator updated review.md');
});

const safeCut = {
  check: 'cut', cut: 'Remove the duplicate formatting step.', path: 'result.txt', startLine: 1, endLine: 1, linesRemoved: 1,
  confidence: 'high', safety: 'The same value is written either way.', unused: true,
  searches: ['Searched source, tools and tests for formatTwice. Only this declaration matched.'],
};
const simplifyReport = {
  findings: [safeCut], highConfidenceLines: 1, wins: [safeCut.cut], defer: ['Move the unrelated rename.'],
  keep: ['Keep the output contract.'],
};

it('gives the writer the cut evidence and the person the full review summary', async () => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [() => JSON.stringify({ ...simplifyReport, findings: [{ ...safeCut, severity: 'block' }] })]);
  const { reviewKind: _kind, ...config } = f.config;
  const callbacks=createCallbackClient();
  const result = await run(ticketDelivery({ ...config, projectRules: 'Keep input validation.', openItems: 'Check the exported name.',
    loop: { ...f.config.loop, review: seat(reader, 'reader') },
  }), { cwd: f.cwd, callbacks, onCallback:'exit' });
  statusOf(result).toBe('paused');
  const [request]=await callbacks.listPending();
  expect(f.signoff).not.toHaveBeenCalled();
  expect(reader.calls[0]!.prompt).toContain('Keep input validation.');
  expect(reader.calls[0]!.prompt).toContain('Check the exported name.');
  expect(f.builder.calls[1]!.prompt).toContain(safeCut.safety);
  expect(request!.decisionText).toContain('Keep the output contract.');
  expect(request!.decisionText).toContain('Move the unrelated rename.');
  expect(request!.decisionText).toContain(safeCut.searches[0]);
});

it.each([
  ['unsearched claim of disuse', { ...simplifyReport, findings: [{ ...safeCut, searches: [] }] }],
  ['absent safety evidence', { ...simplifyReport, findings: [{ ...safeCut, safety: '' }] }],
  ['reversed line range', { ...simplifyReport, findings: [{ ...safeCut, endLine: 0 }] }],
  ['missing core worth keeping', { ...simplifyReport, keep: [] }],
  ['incorrect estimated total', { ...simplifyReport, highConfidenceLines: 99 }],
])('refuses a simplification report with %s before judging or signing', async (_, report) => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [() => JSON.stringify(report)]);
  const result = await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, review: seat(reader, 'reader') } }), { cwd: f.cwd });
  statusOf(result).toBe('fail');
  expect(f.signoff).not.toHaveBeenCalled();
});

it('puts a missed requirement before a quality fix and a large cut, on a mixed review', async () => {
  const f = await fixture();
  const miss = { check: 'brief', issue: 'The requested header is missing.', path: 'result.txt', startLine: 1, endLine: 1,
    evidence: 'The brief requires a header. The output starts with a number.', fix: 'Write the header.' };
  const quality = { ...miss, check: 'quality', issue: 'Output varies by locale.', evidence: 'Identical input produces a different export.', fix: 'Use fixed formatting.' };
  const report = { ...simplifyReport, findings: [{ ...safeCut, linesRemoved: 2000 }, quality, miss], highConfidenceLines: 2000 };
  const clean = { ...simplifyReport, findings: [], highConfidenceLines: 0, wins: [] };
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify(n === 1 ? report : clean)]);
  const result = await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, review: seat(reader, 'reader') } }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(f.builder.calls).toHaveLength(2);
  expect(reader.calls).toHaveLength(2);
  const feedback = f.builder.calls[1]!.prompt;
  expect(feedback.indexOf(miss.issue)).toBeGreaterThan(-1);
  expect(feedback.indexOf(quality.issue)).toBeGreaterThan(feedback.indexOf(miss.issue));
  expect(feedback.indexOf(safeCut.cut)).toBeGreaterThan(feedback.indexOf(quality.issue));
});

it('sends command output back after a reviewer requested repairs', async () => {
  const f = await fixture();
  const check = "if(require('fs').readFileSync('result.txt','utf8')==='2'){console.error(['expected','header'].join(' '));process.exit(1)}";
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify({ findings: n === 1 ? ['Fix the export', 'Fix the last fault'] : [] })]);
  const result = await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, until: [{ command: process.execPath, args: ['-e', check] }],
      max: 3, review: seat(reader, 'reader') },
  }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(f.builder.calls[2]!.prompt).toContain('expected header');
  expect(f.builder.calls[1]!.prompt).toContain('Fix the last fault');
});

it('allows the first build to pass when max is one', async () => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [() => '{"findings":[]}']);
  const result = await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: seat(reader, 'reader'), max: 1 } }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(f.builder.calls).toHaveLength(1);
  expect(f.land).toHaveBeenCalledTimes(1);
});

it('charges a red command and a missed brief requirement to the same maximum', async () => {
  const f = await fixture();
  const miss = { check: 'brief', issue: 'Missing header', path: 'result.txt', startLine: 1, endLine: 1,
    evidence: 'The first line has no header.', fix: 'Write the header.' };
  const reader = scriptedEngine('reader', [() => JSON.stringify({ ...simplifyReport, findings: [miss], highConfidenceLines: 0 })]);
  const check = "if(require('fs').readFileSync('result.txt','utf8')==='1')process.exit(1)";
  const result = await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: {
    ...f.config.loop, review: seat(reader, 'reader'), until: [{ command: process.execPath, args: ['-e', check] }], max: 2,
  } }), { cwd: f.cwd });
  statusOf(result).not.toBe('pass');
  expect(f.builder.calls).toHaveLength(2);
  expect(reader.calls).toHaveLength(1);
  expect(f.land).not.toHaveBeenCalled();
});

it('requires max to be a positive safe whole number', async () => {
  const f = await fixture();
  expect(() => ticketDelivery({ ...f.config, loop: { ...f.config.loop, max: undefined } })).not.toThrow();
  for (const max of [0, -1, 1.3, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => ticketDelivery({ ...f.config, loop: { ...f.config.loop, max: max as number } })).toThrow(/max/);
  }
});

const reviewNames = ['simplify', 'standards', 'spec'] as const;
type ReviewName = typeof reviewNames[number];
const cleanReport = { findings: [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the public contract.'] };

async function panelFixture() {
  const f = await fixture();
  const path = f.dir;
  const files = { workflowUrl: pathToFileURL(join(path, 'workflow.ts')), build: 'write.md', approve: 'confirm.md' };
  await writeFile(join(path, files.build), 'Build {{brief}}\n{{feedback}}');
  await writeFile(join(path, files.approve), 'Approve {{tree}}? {{report}} {{held}}');
  for (const name of reviewNames) await writeFile(join(path, name + '.md'), 'Only ' + name + '\n{{diff}}');
  const calls: ReviewName[] = [];
  const responses: Record<ReviewName, unknown> = { spec: { findings: [] }, standards: { findings: [] }, simplify: cleanReport };
  const engine = scriptedEngine('panel', [async req => {
    const name = reviewNames.find(label => req.prompt.startsWith('Only ' + label))!;
    calls.push(name);
    return JSON.stringify(responses[name]);
  }]);
  const review = reviewNames.map(name => ({ name, seat: seat(engine, 'panel'), prompt: name + '.md' }));
  const config: TicketDeliveryConfig = { ...f.config, reviewKind: 'delivery', files, loop: { ...f.config.loop, review } };
  return { ...f, config, review, responses, calls, engine };
}

it('runs each saved panel prompt in a fresh call, in author order, and resumes only the failed read', async () => {
  const f = await panelFixture();
  f.responses.standards = { findings: [safeCut] };
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'run.jsonl') };
  statusOf(await run(ticketDelivery(f.config), options)).toBe('fail');
  expect(f.calls).toEqual(['simplify', 'standards']);
  expect(f.land).not.toHaveBeenCalled();
  await writeFile(join(f.dir, 'standards.md'), 'MUTATED {{missing}}');
  f.responses.standards = { findings: [] };
  statusOf(await run(ticketDelivery(f.config), { ...options, resume: true })).toBe('pass');
  expect(f.calls).toEqual(['simplify', 'standards', 'standards', 'spec']);
  expect(f.builder.calls).toHaveLength(1);
  expect(f.signoff.mock.calls[0]![1]).toContain('Keep the public contract.');
  const record = await readFile(options.recordTo, 'utf8');
  for (const role of reviewNames) expect(record).toContain(role + '.md');
  for (const call of f.engine.calls) {
    expect(call.workspaceMode).toBe('read');
    expect(call.prompt.match(/Only (?:simplify|standards|spec)/g)).toHaveLength(1);
  }
});

it('requires every panel seat to differ from the builder, and each check to be present exactly once', async () => {
  const f = await panelFixture();
  for (const review of [
    [...f.review.slice(0, 2), { ...f.review[2]!, seat: f.config.loop.body }],
    f.review.slice(0, 2), [f.review[0]!, f.review[1]!, f.review[1]!],
  ]) expect(() => ticketDelivery({ ...f.config, loop: { ...f.config.loop, review } })).toThrow(/family|panel/);
});

it('sends the brief miss back before all other panel findings', async () => {
  const f = await panelFixture();
  const location = { path: 'result.txt', startLine: 1, endLine: 1, evidence: 'Output differs.', fix: 'Repair it.' };
  const reports = {
    spec: { findings: [{ ...location, check: 'brief', issue: 'Missing brief requirement.' }] },
    standards: { findings: [{ ...location, check: 'quality', issue: 'Unexpected quality regression.' }] },
    simplify: { ...simplifyReport, findings: [safeCut] },
  };
  const engine = scriptedEngine('panel', [req => {
    const name = reviewNames.find(label => req.prompt.startsWith('Only ' + label))!;
    return JSON.stringify(f.builder.calls.length === 1 ? reports[name] : f.responses[name]);
  }]);
  const review = f.review.map(def => ({ ...def, seat: seat(engine, 'panel') }));
  statusOf(await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, review } }), { cwd: f.cwd })).toBe('pass');
  expect(engine.calls).toHaveLength(6);
  const feedback = f.builder.calls[1]!.prompt;
  expect(feedback).toMatch(/Missing brief requirement[\s\S]*Unexpected quality regression/);
  expect(feedback).toContain(safeCut.cut);
});

it('runs predicate checks with the builder outcome in declaration order and sends a false check back', async () => {
  const f = await fixture();
  const seen: string[] = [];
  const checks = [
    { kind: 'predicate', reason: 'expected second build', test: async (ctx, last) => {
      const content = await readFile(join(ctx.workspace.dir, 'result.txt'), 'utf8');
      seen.push(content + ':' + last?.status);
      return content === '2';
    } },
    { command: process.execPath, args: ['-e', 'require("node:fs").accessSync("result.txt")'] },
    { kind: 'predicate', reason: 'last check', test: () => { seen.push('last'); return true; } },
  ] satisfies TicketDeliveryConfig['loop']['until'];
  const reader = scriptedEngine('reader', [() => '{"findings":[]}']);
  const result = await run(ticketDelivery({ ...f.config, loop: {
    ...f.config.loop, until: checks, max: 2, review: seat(reader, 'reader'),
  } }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(f.builder.calls[1]!.prompt).toContain('expected second build');
  expect(seen).toEqual(['1:pass', '2:pass', 'last']);
  expect(reader.calls).toHaveLength(1);
});

it('places Curate rules in the rules slot even when the prompt omits the project log', async () => {
  const f = await panelFixture();
  await writeFile(join(f.dir, f.config.files!.build), 'Rules for this work: {{projectRules}}');
  const memory = vi.fn(async () => ({ log: 'Prior ticket history', rules: 'Protect the shared export.' }));
  statusOf(await run(ticketDelivery({ ...f.config, projectRules: 'Keep stable IDs.', memory }), { cwd: f.cwd })).toBe('pass');
  expect(f.builder.calls[0]!.prompt).toContain('Keep stable IDs.');
  expect(f.builder.calls[0]!.prompt).toContain('Protect the shared export.');
  expect(f.builder.calls[0]!.prompt).not.toContain('Prior ticket history');
  expect(memory).toHaveBeenCalledTimes(1);
});

function commitTree(f: Awaited<ReturnType<typeof fixture>>, tree: string, parents: string[]) {
  return f.git('-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit-tree', tree, ...parents.flatMap(id => ['-p', id]), '-m', 'Local review checkpoint');
}

it('runs the build block alone from a saved brief and returns its checked commit without asking to land', async () => {
  const f = await fixture();
  const { reviewedBuild } = await import('../src/ticket-delivery.js');
  const build = reviewedBuild({ ...f.config, loop: { ...f.config.loop, commit: true },
    checkpoint: async candidate => commitTree(f, candidate.tree, [candidate.base]),
  }, { cwd: f.cwd, recordTo: join(f.dir, 'build.jsonl') });
  const saved = JSON.stringify({ ticket: f.config.ticket, brief: f.config.brief });
  const reviewed = await build.run(JSON.parse(saved));
  expect(reviewed.candidate.tree).toBe(f.git('-C', f.cwd, 'rev-parse', reviewed.candidate.commit + '^{tree}'));
  expect(reviewed.brief).toBe(f.config.brief);
  expect(reviewed.checks).toHaveLength(1);
  expect(reviewed.evidence).toContain(reviewed.candidate.commit);
  expect(f.signoff).not.toHaveBeenCalled();
  expect(f.land).not.toHaveBeenCalled();
});

it.each([false,true])('resumes the same builder and leads with the saved owner instruction after a queued send-back (compacted %s)', async compacted => {
  const f = await fixture();
  const { dag } = await import('../src/ticket-project.js');
  const { reviewTicketOutcome } = await import('../src/ticket-session.js');
  const { ticketInbox } = await import('../src/ticket-inbox.js');
  const inbox = ticketInbox(join(f.dir, 'records'), 'private');
  const session = await inbox(f.config.ticket);
  const body = seat({ ...f.builder, async run(...args) {
    return { ...await f.builder.run(...args), sessionHandle: args[0].sessionHandle!, sessionContext: { usedTokens: 95, limitTokens: 100 } };
  } }, 'builder');
  const reviewer = scriptedEngine('reader', [() => '{"findings":[]}']);
  const job = ticketDelivery({ ...f.config, initialBuilderSession:'agreed-brief-session',
    outcomeBuilderSession: (candidate, instruction) => {
      expect(candidate.ticket).toBe(f.config.ticket);
      expect(instruction).toBe('Rename the output to match the brief.');
      return compacted ? 'outcome-from-builder-summary' : undefined;
    }, issue: ({ build, queueOutcome }) => dag(build, queueOutcome),
    loop: { ...f.config.loop, body, review: seat(reviewer, 'reader'), commit: true },
    checkpoint: async candidate => commitTree(f, candidate.tree, [candidate.base]),
    signoff: (candidate, evidence, ctx) => reviewTicketOutcome(candidate, evidence, 'outcome', ctx) });
  statusOf(await run(job, { ...session, cwd: f.cwd, onCallback: 'exit' })).toBe('paused');
  const [request] = await session.callbacks.listPending();
  const claim = await session.callbacks.claim(request!.requestId, 'owner');
  if (!claim.ok) throw Error('Could not claim outcome');
  const instructions = 'Rename the output to match the brief.';
  expect((await session.callbacks.submit(request!.requestId, claim.claimToken, 'owner', request!.digest,
    { decision: 'send_back', instructions })).ok).toBe(true);
  const restart = await inbox(f.config.ticket);
  statusOf(await run(job, { ...restart, cwd: f.cwd, onCallback: 'exit', resume: true })).toBe('paused');
  expect(f.builder.calls.map(request => request.sessionHandle)).toEqual(['agreed-brief-session', compacted ? 'outcome-from-builder-summary' : 'agreed-brief-session']);
  expect(f.builder.calls.every(request=>request.requireSessionContinuation)).toBe(true);
  const prompt = f.builder.calls[1]!.prompt;
  expect(prompt.indexOf(instructions)).toBeGreaterThanOrEqual(0);
  expect(prompt.indexOf(instructions)).toBeLessThan(prompt.indexOf('Work in the assigned worktree'));
  expect(reviewer.calls).toHaveLength(2);
  expect(reviewer.calls[1]!.prompt).toContain(instructions);
  expect((await restart.callbacks.listPending())[0]!.digest).not.toEqual(request!.digest);
  expect(f.land).not.toHaveBeenCalled();
});

it('creates one checkpoint after review convergence and reuses that commit after approval pauses', async () => {
  const f = await fixture();
  const checkpoint = vi.fn(async (candidate: TicketCandidate) => {
    expect(f.builder.calls).toHaveLength(2);
      const commit = commitTree(f, candidate.tree, [candidate.base]);
    f.git('-C', f.cwd, 'update-ref', 'refs/checkpoints/ticket', commit);
    return commit;
  });
  const config = { ...f.config, loop: { ...f.config.loop, commit: true }, checkpoint };
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'milestone.jsonl') };
  f.signoff.mockResolvedValueOnce({ status: 'paused' });
  statusOf(await run(ticketDelivery(config), options)).toBe('paused');
  const [approved, question] = f.signoff.mock.calls[0]!;
  expect(approved.commit).toBe(f.git('-C', f.cwd, 'rev-parse', 'refs/checkpoints/ticket'));
  expect(f.git('-C', f.cwd, 'rev-parse', 'HEAD')).toBe(approved.base);
  expect(question).toContain(approved.commit);
  expect(f.land).not.toHaveBeenCalled();
  statusOf(await run(ticketDelivery(config), { ...options, resume: true })).toBe('pass');
  expect(checkpoint).toHaveBeenCalledTimes(1);
  expect(f.signoff.mock.calls[1]![0]).toEqual(approved);
  expect(f.land.mock.calls[0]![0]).toEqual(approved);
});

it.each(['wrong tree', 'wrong parent', 'merge commit'])('blocks a checkpoint with %s before approval and landing', async fault => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [() => '{"findings":[]}']);
  const result = await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: seat(reader, 'reader'), commit: true },
    checkpoint: async candidate => {
      const unrelated = commitTree(f, candidate.tree, []);
      if (fault === 'wrong tree') return commitTree(f, f.git('-C', f.cwd, 'rev-parse', candidate.base + '^{tree}'), [candidate.base]);
      return commitTree(f, candidate.tree, fault === 'merge commit' ? [candidate.base, unrelated] : [unrelated]);
    },
  }), { cwd: f.cwd });
  statusOf(result).toBe('fail');
  expect(JSON.stringify(result.outcome)).toContain('Checkpoint must contain the reviewed tree');
  expect(f.signoff).not.toHaveBeenCalled();
  expect(f.land).not.toHaveBeenCalled();
});

it('creates no checkpoint while checks are red', async () => {
  const f = await fixture();
  const checkpoint = vi.fn();
  statusOf(await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, commit: true, max: 1,
    until: [{ command: process.execPath, args: ['-e', 'process.exit(1)'] }] }, checkpoint }), { cwd: f.cwd })).not.toBe('pass');
  expect(checkpoint).not.toHaveBeenCalled();
});

it.each([42, 43])('uses the saved operator check when the candidate and its own test both say %i', async value => {
  const f = await fixture();
  const operator = join(f.dir, 'operator');
  await cp(new URL('../assets/ticket/', import.meta.url), operator, { recursive: true });
  const writer = scriptedEngine('builder', [async request => {
    await writeFile(join(request.cwd!, 'output.cjs'), 'module.exports = ' + value);
    await writeFile(join(request.cwd!, 'check.cjs'), 'require("node:assert/strict").equal(require("./output.cjs"), ' + value + ')');
    // An operator editing the source mid-run must not change the check already captured for this ticket.
    await writeFile(join(operator, 'acceptance.cjs'), 'process.exit(0)');
    return 'built';
  }]);
  const reader = scriptedEngine('reader', [() => '{"findings":[]}']);
  const result = await run(ticketDelivery({ ...f.config, files: {
    workflowUrl: pathToFileURL(join(operator, 'workflow.ts')), build: './prompts/implement.md', review: correctnessReview,
    approve: './prompts/approve.md',
  }, loop: { ...f.config.loop, max: 1, body: seat(writer, 'builder'), review: seat(reader, 'reader'), until: [
    { command: process.execPath, args: ['check.cjs'] },
    { command: process.execPath, args: ['--eval'], script: './acceptance.cjs' },
  ] } }), { cwd: f.cwd });
  expect(() => execFileSync(process.execPath, ['check.cjs'], { cwd: f.cwd })).not.toThrow();
  statusOf(result).toBe(value === 42 ? 'pass' : 'fail');
  expect(f.signoff).toHaveBeenCalledTimes(value === 42 ? 1 : 0);
});

it('returns all named findings on a large change, including a zero-net cut, without contacting a decision engine', async () => {
  const f = await fixture();
  const large = 'line of checked output\n'.repeat(3_000);
  const builder = scriptedEngine('builder', [async (req, n) => { await writeFile(join(req.cwd!, 'result.txt'), large + n); return 'built'; }]);
  const location = { path: 'result.txt', startLine: 2, endLine: 2 };
  const issue = { ...location, evidence: 'The report has the old field.', fix: 'Restore the field.' };
  const noLines = { ...safeCut, cut: 'Consider dropping the old format.', linesRemoved: 0, startLine: undefined, endLine: undefined };
  const report = { ...simplifyReport, highConfidenceLines: 0, findings: [
    { ...issue, check: 'brief', issue: 'The required field is missing.', proof: 'expected output', evidence: large + 'End of first finding.' },
    { ...issue, check: 'quality', issue: 'The last finding is also actionable.', proof: 'other check' },
    { ...safeCut, ...location, linesRemoved: 0, cut: 'Remove the redundant argument.' }, noLines,
  ] };
  const reader = scriptedEngine('reader', [(req, n) => {
    expect(req.prompt.length).toBeGreaterThan(32_000);
    return JSON.stringify(n === 1 ? report : cleanReport);
  }]);
  const result = await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop,
    until: [{ kind: 'predicate', reason: 'expected output', test: () => true }],
    body: seat(builder, 'builder'), review: seat(reader, 'reader') } }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  const feedback = builder.calls[1]!.prompt;
  expect(feedback).toContain('The required field is missing.');
  expect(feedback).toContain('End of first finding.');
  expect(feedback).toMatch(/Check “expected output” passed on tree [a-f0-9]{40}/u);
  expect(feedback).not.toContain('Check “other check” passed');
  expect(feedback).toContain('The last finding is also actionable.');
  expect(feedback).toContain('Remove the redundant argument.');
  expect(feedback).not.toContain(noLines.cut);
  expect(f.signoff.mock.calls[0]![1]).toContain(noLines.cut);
});

it.each([[0.81, true], [0.8, false], [null, false], ['service failure', false]] as const)('compares one same-file pair at %s and records the decision', async (probability, drop) => {
  const f = await fixture();
  const later = { ...safeCut, cut: 'Remove the same wrapper from its definition.', searches: [{ command: 'rg wrapper', result: 'Declaration only' }] };
  const differentFile = { ...safeCut, path: 'other.ts', cut: 'Remove separate wrapper.' };
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify(n === 1
    ? { ...simplifyReport, findings: [safeCut, later, differentFile], highConfidenceLines: safeCut.linesRemoved * 3 } : cleanReport)]);
  const comparator = scriptedEngine('jev', [() => {
    if (probability === 'service failure') throw new Error('Service unavailable');
    return JSON.stringify({ 'finding-1:same': { type: 'noul', noul: probability } });
  }]);
  const binding = seat({ ...comparator, async run(...args) {
    const result = await comparator.run(...args);
    return { ...result, effective: { ...result.effective, model: 'jev-1.14.0' } };
  } }, 'jev');
  const recordTo = join(f.dir, 'record.jsonl');
  const result = await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop,
    review: seat(reader, 'reader'), sameChange: { ...binding, identity: { ...binding.identity, model: 'jev-1.14.0' } } } }), { cwd: f.cwd, recordTo });
  statusOf(result).toBe('pass');
  expect(comparator.calls).toHaveLength(1);
  const request = comparator.calls[0]!;
  expect(request.workspaceMode).toBe('none');
  expect(request.tools).toEqual([]);
  const { state, questions } = JSON.parse(request.prompt);
  expect(state.first.cut).toBe(safeCut.cut);
  expect(state.first.confidence).toBeUndefined();
  expect(state.second.cut).toBe(later.cut);
  expect(state.second.searches).toEqual(later.searches);
  expect(Object.keys(questions)).toEqual(['finding-1:same']);
  const feedback = f.builder.calls[1]!.prompt;
  expect(feedback).toContain(safeCut.cut);
  expect(feedback).toContain(differentFile.cut);
  expect(feedback.includes(later.cut)).toBe(!drop);
  expect(await readFile(recordTo, 'utf8')).toContain('sameChangeComparisons');
});

it.each(['result.txt:1-1', 'result.txt:1-500', 'missing:1-1'])('holds only a refutation that cites checked lines, then resumes approval (%s)', async evidence => {
  const f = await fixture();
  const verifier = scriptedEngine('verifier', [(_, call) => JSON.stringify({ ...verifierAnswer(call !== 1 ? 'send_back' : 'refuted', evidence + ': checked output'), reason: 'The output already contains that field.' })]);
  const wire = { ...f.config, loop: { ...f.config.loop, verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } };
  f.signoff.mockResolvedValueOnce({ status: 'paused', summary: 'Waiting' });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'record.jsonl') };
  statusOf(await run(ticketDelivery(wire), options)).toBe('paused');
  expect(verifier.calls).toHaveLength(2);
  expect(verifier.calls.every(call => call.workspaceMode === 'read' && !call.tools?.includes('edit'))).toBe(true);
  expect(verifier.calls[0]!.prompt).toMatch(/Checked tree [a-f0-9]{40}/u);
  expect(verifier.calls[0]!.prompt).toContain('pass: ' + process.execPath + ' -e require("fs").accessSync("result.txt")');
  expect(verifier.calls[0]!.prompt).toContain('First fault');
  expect(verifier.calls[0]!.prompt).not.toContain('Second fault');
  expect(f.builder.calls[1]!.prompt).toContain('Second fault');
  expect(f.builder.calls[1]!.prompt.includes('First fault')).toBe(evidence !== 'result.txt:1-1');
  if (evidence === 'result.txt:1-1') {
    expect(f.signoff.mock.calls[0]![1]).toContain('First fault');
    expect(f.signoff.mock.calls[0]![1]).toContain(evidence);
    expect(f.signoff.mock.calls[0]![1]).toContain('The output already contains that field.');
  }
  statusOf(await run(ticketDelivery(wire), { ...options, resume: true })).toBe('pass');
  expect(verifier.calls).toHaveLength(2);
  expect(await readFile(options.recordTo, 'utf8')).toContain('verifications');
});

it('rejects a verifier in any review family before a build', async () => {
  const f = await fixture();
  expect(() => ticketDelivery({ ...f.config, loop: { ...f.config.loop,
    verify: { seat: seat(f.reader, 'reader'), prompt: '../assets/ticket/prompts/verify-item.md' },
  } })).toThrow(/verifier.*different model family/);
  expect(f.builder.calls).toHaveLength(0);
});

it('stops if the verifier changes checked bytes during a read', async () => {
  const f = await fixture();
  const verifier = scriptedEngine('verifier', [async request => {
    await writeFile(join(request.cwd!, 'result.txt'), 'modified');
    return JSON.stringify({ confirmed: false, evidence: 'result.txt:1-1', reason: 'Changed' });
  }]);
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop,
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  statusOf(await run(job, { cwd: f.cwd })).not.toBe('pass');
  expect(verifier.calls).toHaveLength(1);
  expect(f.signoff).not.toHaveBeenCalled();
  expect(f.land).not.toHaveBeenCalled();
});

it('returns every unverified finding to the builder when the verifier cannot answer', async () => {
  const f = await fixture();
  const verifier = scriptedEngine('verifier', [() => { throw new Error('Verifier unavailable'); }]);
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop,
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  statusOf(await run(job, { cwd: f.cwd })).toBe('pass');
  expect(f.builder.calls[1]!.prompt).toContain('First fault');
  expect(f.builder.calls[1]!.prompt).toContain('Second fault');
});

it('keeps completed model reads and the same open repair question while stalled', async () => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify(n <= 3 ? { ...simplifyReport,
    highConfidenceLines: 0, findings: ['one', 'two'].map(name => ({ check: 'quality', path: 'result.txt', startLine: 1, endLine: 1,
      issue: name + n, evidence: 'Observed ' + name, fix: 'Repair ' + name + n })) } : cleanReport)]);
  const verifier = scriptedEngine('verifier', [() => JSON.stringify(verifierAnswer('send_back'))]);
  const comparator = scriptedEngine('jev', [() => JSON.stringify({ 'finding-1:same': { type: 'noul', noul: 0 } })]);
  const sameChange = seat({ ...comparator, async run(...args) {
    const result = await comparator.run(...args);
    return { ...result, effective: { ...result.effective, model: 'jev-1.14.0' } };
  } }, 'jev');
  const job = ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, max: 5, review: seat(reader, 'reader'),
    sameChange: { ...sameChange, identity: { ...sameChange.identity, model: 'jev-1.14.0' } },
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  const callbacks = createCallbackClient();
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'record.jsonl'), callbacks };
  statusOf(await run(job, options)).toBe('paused');
  const [question] = await callbacks.listPending();
  expect(verifier.calls).toHaveLength(6);
  expect(comparator.calls).toHaveLength(3);
  statusOf(await run(job, { ...options, resume: true })).toBe('paused');
  expect(verifier.calls).toHaveLength(6);
  expect(comparator.calls).toHaveLength(3);
  expect((await callbacks.listPending()).map(q => q.requestId)).toEqual([question!.requestId]);
});

function verifierAnswer(verdict: string, evidence = 'result.txt:1-1: checked output'): Record<string, unknown> {
  return { ...Object.fromEntries(['true_in_code','genuine_not_speculative','needed_for_brief','introduced_here','tangential','strong_case_here','effort','benefit','ship_without']
    .map(name => [name, { answer: name === 'effort' || name === 'benefit' ? 'small' : true, evidence }])),
    verdict, reason: 'Reason for ' + verdict };
}

it('keeps notes and refutations apart across a repair and approval restart, and sends malformed findings back', async () => {
  const f = await fixture();
  const review = scriptedEngine('reader', [(_, n) => JSON.stringify({ findings: n === 1 ? ['For later','Refuted issue','Fix now','Invalid answer'] : [] })]);
  const verifier = scriptedEngine('verifier', [(_, n) => {
    const answer = verifierAnswer(['note_for_later','refuted','send_back','refuted'][n-1]!);
    if (n === 4) delete answer.benefit;
    return JSON.stringify(answer);
  }]);
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: seat(review, 'reader'),
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  f.signoff.mockResolvedValueOnce({ status: 'paused' });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'record.jsonl') };
  statusOf(await run(job, options)).toBe('paused');
  expect(f.builder.calls[1]!.prompt).toContain('Invalid answer');
  expect(f.builder.calls[1]!.prompt).toContain('Fix now');
  expect(f.builder.calls[1]!.prompt).not.toContain('For later');
  expect(f.builder.calls[1]!.prompt).not.toContain('Refuted issue');
  expect(f.signoff.mock.calls[0]![1]).toContain('No commit message is available for this checked tree.');
  const question = f.signoff.mock.calls[0]![1];
  expect(question).toMatch(/Notes for another ticket[\s\S]*For later[\s\S]*Reason for note_for_later[\s\S]*Rejected by the verifier[\s\S]*Refuted issue[\s\S]*Reason for refuted/);
  expect(question).toContain('result.txt:1-1: checked output');
  statusOf(await run(job, { ...options, resume: true })).toBe('pass');
  expect(f.signoff.mock.calls[1]![1]).toBe(question);
  expect(verifier.calls).toHaveLength(4);
});

it('resumes with the saved boolean verifier prompt when the operator replaces its file', async () => {
  const f = await fixture();
  await cp(new URL('../assets/ticket', import.meta.url), join(f.dir, 'operator'), { recursive: true });
  const prompt = join(f.dir, 'operator', 'prompts', 'verify-finding.md');
  await writeFile(prompt, 'Original question about {{finding}}. Return {"confirmed":false,"evidence":"file:1","reason":"why"}.');
  const reviewer = seat({ ...f.reader, async run(...args) {
    const result = await f.reader.run(...args);
    const usage = { kind: 'reported' as const, inputTokens: 1, outputTokens: 0 };
    args[1]({ type: 'usage', usage, model: 'reader-model' });
    return { ...result, usage };
  } }, 'reader');
  const verifier = scriptedEngine('verifier', [() => JSON.stringify({ confirmed: false, evidence: 'result.txt:1', reason: 'Existing branch handles it.' })]);
  const files = { workflowUrl: pathToFileURL(join(f.dir, 'operator', 'workflow.ts')), build: './prompts/implement.md',
    review: correctnessReview, approve: './prompts/approve.md' };
  const job = ticketDelivery({ ...f.config, files, loop: { ...f.config.loop, review: reviewer, verify: { seat: seat(verifier, 'verifier'), prompt: './prompts/verify-finding.md' } } });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'record.jsonl'), budget: 1 };
  statusOf(await run(job, options)).toBe('paused');
  expect(verifier.calls).toHaveLength(0);
  await cp(new URL('../assets/ticket/prompts/verify-item.md', import.meta.url), prompt);
  statusOf(await run(job, { ...options, budget: 1000, resume: true })).toBe('pass');
  expect(verifier.calls).toHaveLength(2);
  expect(verifier.calls[0]!.prompt).toContain('Original question');
  expect(f.signoff.mock.calls[0]![1]).toContain('Existing branch handles it.');
  expect(f.builder.calls).toHaveLength(1);
});

it.each([false, true])('verifies each finding before comparing only the send-backs, without sending the builder description to the verifier (custom slots %s)', async custom => {
  const f = await fixture();
  const longReport = 'The report explains the change. '.repeat(18) + 'Preserve the recorded reason.';
  const builder = scriptedEngine('builder', [async (req, n) => {
    await writeFile(join(req.cwd!, 'result.txt'), 'output ' + n);
    f.git('-C', req.cwd!, 'add', 'result.txt');
    const tree = f.git('-C', req.cwd!, 'write-tree');
    const commit = f.git('-C', req.cwd!, '-c', 'user.name=Test', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', 'HEAD', '-m', 'Exact commit subject', '-m', 'The comment explains the chosen value.');
    return longReport + '\n' + commit;
  }]);
  const names = ['Earlier note', 'Required repair', 'Repeated repair', 'Ambiguous reply', 'Competing bare answer'];
  const reviewer = scriptedEngine('reader', [(_, n) => JSON.stringify(n === 1 ? { ...simplifyReport,
    findings: names.map(cut => ({ ...safeCut, cut })), highConfidenceLines: names.length } : cleanReport)]);
  const events: string[] = [];
  const verifier = scriptedEngine('verifier', [(_, n) => {
    events.push('verify');
    const json = JSON.stringify(verifierAnswer(n === 1 ? 'note_for_later' : 'send_back'));
    const fence = '```json\n' + json + '\n```';
    if (n === 4) return fence + '\n' + fence;
    if (n === 5) return fence + '\nAn alternate answer: ' + json;
    return 'I checked the source.\n' + fence + '\nOutside this finding: a related change belongs to another ticket.';
  }]);
  const comparator = scriptedEngine('jev', [req => {
    events.push('same');
    const pair = JSON.parse(req.prompt).state;
    expect([pair.first.cut, pair.second.cut]).toEqual(names.slice(1,3));
    return JSON.stringify({ 'finding-1:same': { type: 'noul', noul: 0.97 } });
  }]);
  const sameChange = seat({ ...comparator, async run(...args) {
    const result = await comparator.run(...args);
    return { ...result, effective: { ...result.effective, model: 'jev-1.14.0' } };
  } }, 'jev');
  let verifierPrompt = '../assets/ticket/prompts/verify-item.md';
  if (custom) {
    verifierPrompt = pathToFileURL(join(f.dir, 'verify.md')).href;
    await writeFile(new URL(verifierPrompt), 'Check {{finding}}. Return the verdict. Optional fields: {{builderReport}} {{commitMessage}}');
  }
  const job = ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, body: seat(builder, 'builder'), review: seat(reviewer, 'reader'),
    sameChange: { ...sameChange, identity: { ...sameChange.identity, model: 'jev-1.14.0' } },
    verify: { seat: seat(verifier, 'verifier'), prompt: verifierPrompt } } });
  statusOf(await run(job, { cwd: f.cwd })).toBe('pass');
  expect(events).toEqual(['verify', 'verify', 'verify', 'verify', 'verify', 'same']);
  for (const prompt of [reviewer.calls[0]!.prompt, f.signoff.mock.calls[0]![1]]) {
    expect(prompt).toContain(longReport);
    expect(prompt).toContain('The comment explains the chosen value.');
  }
  expect(verifier.calls[0]!.prompt).toContain('pass: ' + process.execPath + ' -e require("fs").accessSync("result.txt")');
  expect(verifier.calls[0]!.prompt).not.toContain(longReport);
  expect(verifier.calls[0]!.prompt).not.toContain('The comment explains the chosen value.');
  expect(builder.calls[1]!.prompt).toContain('Required repair');
  expect(builder.calls[1]!.prompt).toContain('Ambiguous reply');
  expect(builder.calls[1]!.prompt).toContain('Competing bare answer');
  expect(builder.calls[1]!.prompt).not.toContain('Earlier note');
  expect(builder.calls[1]!.prompt).not.toContain('Repeated repair');
});

it('checks acceptance criteria and reuses their evidence on restart even with zero reviewer findings', async () => {
  const f = await fixture();
  const reader = scriptedEngine('reader',[()=> '{"findings":[]}']);
  const verifyCriteria = vi.fn(async (candidate: TicketCandidate): Promise<Outcome> => ({
    status:'pass', summary:'All numbered requirements were checked on '+candidate.commit, data:{commit:candidate.commit},
  }));
  const job = ticketDelivery({...f.config, verifyCriteria,
    loop:{...f.config.loop,review:seat(reader,'reader'),commit:true},checkpoint:async c=>commitTree(f,c.tree,[c.base])});
  f.signoff.mockResolvedValueOnce({status:'paused'});
  const options={cwd:f.cwd,recordTo:join(f.dir,'criteria.jsonl')};
  statusOf(await run(job,options)).toBe('paused');
  expect(verifyCriteria).toHaveBeenCalledTimes(1);
  expect(verifyCriteria).toHaveBeenCalledWith(expect.anything(),expect.anything(),'built');
  expect(f.signoff.mock.calls[0]![1]).toContain('All numbered requirements were checked on '+f.signoff.mock.calls[0]![0].commit);
  statusOf(await run(job,{...options,resume:true})).toBe('pass');
  expect(verifyCriteria).toHaveBeenCalledTimes(1);
});

it('holds the second proposed send-back on the same file with both findings and the builder reply', async () => {
  const f = await fixture();
  const reader = scriptedEngine('reader', [(_,n) => JSON.stringify({ ...simplifyReport, highConfidenceLines:0, findings:[{
    check:'quality',path:'result.txt',startLine:1,endLine:1,
    issue:n===1?'Wrong format':'Formatting still violates this constraint',
    rule:'Use the approved `export.schema` format for all exports.',
    evidence:'observed problem '+n, fix:n===1?'Change the output format':'Keep the schema-compliant output',
  }] })]);
  const job=ticketDelivery({...f.config,reviewKind:'delivery',loop:{...f.config.loop,review:seat(reader,'reader')}});
  const callbacks=createCallbackClient();
  const options={cwd:f.cwd,callbacks,recordTo:join(f.dir,'repeat-review.jsonl'),onCallback:'exit' as const};
  statusOf(await run(job,options)).toBe('paused');
  expect(f.builder.calls).toHaveLength(2);
  expect(f.signoff).not.toHaveBeenCalled();
  const [request]=await callbacks.listPending();
  expect(request!.decisionText).toContain('observed problem 1');
  expect(request!.decisionText).toContain('observed problem 2');
  expect(request!.decisionText).toContain('built');
  statusOf(await run(job,{...options,resume:true})).toBe('paused');
  expect(await callbacks.listPending()).toHaveLength(1);
  expect(f.builder.calls).toHaveLength(2);
});

it('starts all custom reviewers together, saves the successful reads and synthesises only after the failed read recovers', async () => {
  const f=await fixture();
  let started=0, released=false;
  let release!:()=>void;
  const allStarted=new Promise<void>(resolve=>{release=resolve;});
  const calls=[0,0,0];
  const roles=['one','two','three'].map((name,index)=>({
    name,format:'findings' as const,prompt:'../assets/ticket/prompts/review-standards.md',
    seat:seat(scriptedEngine(name,[async()=>{
      calls[index]!++;
      if (++started===3) { released=true;release(); }
      await Promise.race([allStarted, new Promise<void>(resolve=>setTimeout(resolve, 3_000).unref())]);
      if (!released) throw Error('Peer reviewers did not start');
      if(index===1 && calls[index]===1) return 'invalid';
      return JSON.stringify({findings:[{check:'quality',issue:name,fix:name,evidence:name,path:'result.txt',startLine:1,endLine:1}]});
    }]),name),
  }));
  const synthesis=scriptedEngine('synth',[()=>JSON.stringify({items:roles.map(({name},i)=>({
    sources:['F'+(i+1)],title:name,check:'quality',path:'result.txt',startLine:1,endLine:1,issue:name,evidence:name,fix:name,contradicts:[],
  }))})]);
  const verifier=scriptedEngine('verifier',[()=>JSON.stringify(verifierAnswer('refuted'))]);
  const job=ticketDelivery({...f.config,reviewKind:'delivery',loop:{...f.config.loop,review:roles,
    synthesise:{seat:seat(synthesis,'synth'),prompt:'../assets/ticket/prompts/synthesise-findings.md'},
    verify:{seat:seat(verifier,'verifier'),prompt:'../assets/ticket/prompts/verify-item.md'}}});
  const options={cwd:f.cwd,recordTo:join(f.dir,'parallel.jsonl')};
  statusOf(await run(job,options)).toBe('fail');
  expect(released).toBe(true);
  expect(calls).toEqual([1,1,1]);
  expect(synthesis.calls).toHaveLength(0);
  statusOf(await run(job,{...options,resume:true})).toBe('pass');
  expect(calls).toEqual([1,2,1]);
  expect(synthesis.calls).toHaveLength(1);
  expect(verifier.calls).toHaveLength(3);
});

it('attributes verified findings and both sides of a contradiction to their custom reviewers', async () => {
  const f = await fixture();
  const names = ['delivery', 'language', 'design'];
  const reviewers = names.map((name, index) => ({
    name, format: 'findings' as const, prompt: '../assets/ticket/prompts/review-standards.md',
    seat: seat(scriptedEngine(name, [() => JSON.stringify({ findings: index < 2 ? [{ check: 'quality', path: 'result.txt', startLine: 1, endLine: 1, issue: name, evidence: 'At line one', fix: 'Requested by ' + name }] : [] })]), name),
  }));
  const synth = scriptedEngine('synth', [() => JSON.stringify({ items: names.slice(0,2).map((name,index) => ({
    sources: ['F' + (index + 1)], title: name, check: 'quality', path: 'result.txt', startLine: 1, endLine: 1,
    issue: name, evidence: 'At line one', fix: name, contradicts: ['F' + (2-index)],
  })) })]);
  const verifier = scriptedEngine('verifier', [(_, n) => JSON.stringify(verifierAnswer(n === 1 ? 'note_for_later' : 'refuted'))]);
  const recordTo = join(f.dir,'panel.jsonl');
  statusOf(await run(ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, review: reviewers,
    synthesise: {seat:seat(synth,'synth'),prompt:'../assets/ticket/prompts/synthesise-findings.md'},
    verify: {seat:seat(verifier,'verifier'),prompt:'../assets/ticket/prompts/verify-item.md'},
  } }), {cwd:f.cwd,recordTo})).toBe('pass');
  const events = (await readFile(recordTo,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const audit = events.find(event=>event.node==='route-findings' && event.phase==='done').outcome.data;
  expect(audit.reviewerVerdicts).toMatchObject({delivery:{note_for_later:1},language:{refuted:1},design:{send_back:0,note_for_later:0,refuted:0}});
  expect(f.signoff.mock.calls[0]![1]).toMatch(/F1 \(delivery\)[\s\S]*F2 \(language\)/);
});

it.each([0, 1, 2])('retries invalid synthesis, verifies every source, and saves contradictions (%s invalid replies)', async failures => {
  const f = await fixture();
  const synthesis = scriptedEngine('synth', [(_, n) => JSON.stringify({ items: ['First item', 'Other item'].map((title, i) => ({
    sources: [n <= failures ? 'F1' : 'F' + (i + 1)], title, check: 'quality', path: 'result.txt', startLine: 1, endLine: 1,
    issue: title, evidence: 'Evidence for ' + title, fix: 'Fix ' + title, contradicts: ['F' + (2-i)],
  })) })]);
  const verifier = scriptedEngine('verifier', [(_, n) => JSON.stringify(verifierAnswer(n === 1 ? 'send_back' : 'note_for_later'))]);
  const comparison = scriptedEngine('unused-comparison', [() => { throw new Error('Synthesis supersedes pairwise comparison'); }]);
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop, sameChange: seat(comparison, 'comparison'),
    synthesise: { seat: seat(synthesis, 'synth'), prompt: '../assets/ticket/prompts/synthesise-findings.md' },
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  f.signoff.mockResolvedValueOnce({ status: 'paused' });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'record.jsonl') };
  statusOf(await run(job, options)).toBe('paused');
  expect(comparison.calls).toHaveLength(0);
  expect(synthesis.calls).toHaveLength(Math.min(failures + 1, 2));
  expect(verifier.calls).toHaveLength(2);
  expect(verifier.calls[0]!.prompt).toContain(failures === 2 ? 'Second fault' : 'Other item');
  expect(f.builder.calls[1]!.prompt).toContain(failures === 2 ? 'First fault' : 'First item');
  const approval = f.signoff.mock.calls[0]![1];
  if (failures < 2) {
    expect(approval).toContain('Contradictions between reviewers');
    expect(approval).toContain('First item');
    expect(approval).toContain('Other item');
  }
  statusOf(await run(job, { ...options, resume: true })).toBe('pass');
  expect(verifier.calls).toHaveLength(2);
  expect(await readFile(options.recordTo, 'utf8')).toContain('F2');
});

it('assigns an unlocated review suggestion an ID and verifies it without invented coordinates on fallback', async () => {
  const f = await fixture();
  const loose = { ...safeCut, path: undefined, startLine: undefined, endLine: undefined };
  const reviewer = scriptedEngine('reader', [() => JSON.stringify({ ...simplifyReport, findings: [loose] })]);
  const synth = scriptedEngine('synth', [() => '{"items":[]}']);
  const verifier = scriptedEngine('verifier', [() => JSON.stringify(verifierAnswer('note_for_later'))]);
  const job = ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, review: seat(reviewer, 'reader'),
    synthesise: { seat: seat(synth, 'synth'), prompt: '../assets/ticket/prompts/synthesise-findings.md' },
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  statusOf(await run(job, { cwd: f.cwd })).toBe('pass');
  expect(synth.calls).toHaveLength(2);
  expect(synth.calls[0]!.prompt).toContain('"id": "F1"');
  expect(verifier.calls).toHaveLength(1);
  expect(verifier.calls[0]!.prompt).toContain('"startLine": null');
  expect(f.signoff.mock.calls[0]![1]).toContain(safeCut.cut);
});

it.each(['unique','ambiguous','short exact file'])('checks a shortened citation against only this item’s original source paths (%s)', async mode => {
  const f = await fixture();
  const builder = scriptedEngine('builder', [async (req, n) => {
    for (const name of ['left','right']) {
      await mkdir(join(req.cwd!, name), { recursive: true });
      await writeFile(join(req.cwd!, name, 'shared.ts'), 'first\nsecond ' + n);
    }
    if (mode === 'short exact file') await writeFile(join(req.cwd!, 'shared.ts'), 'one');
    await writeFile(join(req.cwd!, 'result.txt'), String(n));
    return 'Built';
  }]);
  const paths = mode === 'ambiguous' ? ['left/shared.ts','right/shared.ts'] : ['left/shared.ts'];
  const reviewer = scriptedEngine('reader', [(_, n) => JSON.stringify(n > 1 ? cleanReport : { ...simplifyReport, highConfidenceLines: paths.length,
    findings: paths.map(path => ({ ...safeCut, path })) })]);
  const synth = scriptedEngine('synth', [() => JSON.stringify({ items: [{ sources: paths.map((_, i) => 'F' + (i + 1)), check: 'cut',
    title: 'Merged cut', issue: 'Repeated source', evidence: 'See both sources', fix: 'Remove repetition',
    path: paths[0], startLine: 1, endLine: 2, contradicts: [] }] })]);
  const verifier = scriptedEngine('verifier', [() => JSON.stringify(verifierAnswer('refuted', 'shared.ts:2: Still needed.'))]);
  const job = ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, body: seat(builder, 'builder'), review: seat(reviewer, 'reader'),
    synthesise: { seat: seat(synth, 'synth'), prompt: '../assets/ticket/prompts/synthesise-findings.md' },
    verify: { seat: seat(verifier, 'verifier'), prompt: '../assets/ticket/prompts/verify-item.md' } } });
  statusOf(await run(job, { cwd: f.cwd })).toBe('pass');
  expect(builder.calls).toHaveLength(mode === 'unique' ? 1 : 2);
  expect(f.signoff.mock.calls[0]![1].includes('Rejected by the verifier')).toBe(mode === 'unique');
});

it.each([['reader-model', true], ['unrelated-model', false], [null, false]] as const)('checks the effective model when its CLI omits the family (%s)', async (model, works) => {
  const f = await fixture();
  const reviewer = seat({ ...f.reader, async run(...args) {
    const result = await f.reader.run(...args);
    return { ...result, effective: { ...result.effective, modelFamily: null, model } };
  } }, 'reader');
  const result = await run(ticketDelivery({ ...f.config, loop: { ...f.config.loop, review: reviewer } }), { cwd: f.cwd });
  expect(result.outcome.status === 'pass').toBe(works);
  expect(f.land.mock.calls.length).toBe(works ? 1 : 0);
});


it.each([false, true])('shows the full builder report to all three reviewers and the exact commit message to the person (builder noted commit %s)', async namedCommit => {
  const f = await fixture();
  const report = 'The builder claims checks were skipped. '.repeat(20) + 'This report ends here.';
  const writer = scriptedEngine('writer', [async req => {
    await writeFile(join(req.cwd!, 'result.txt'), 'verified');
    if (!namedCommit) return report;
    f.git('-C', req.cwd!, 'add', 'result.txt');
    const tree = f.git('-C', req.cwd!, 'write-tree');
    const oid = f.git('-C', req.cwd!, '-c', 'user.name=Test', '-c', 'user.email=example@example.com',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', 'HEAD', '-m', 'The builder explains the change');
    return report + '\n' + oid;
  }]);
  const readers = scriptedEngine('reader', [req => JSON.stringify(req.prompt.startsWith('# Simplify') ? cleanReport : { findings: [] })]);
  const review = reviewNames.map(name => ({ name, seat: seat(readers, 'reader'), prompt: '../assets/ticket/prompts/review-' + name + '.md' }));
  const job = ticketDelivery({ ...f.config, reviewKind: 'delivery', loop: { ...f.config.loop, body: seat(writer,'writer'), review, commit: true },
    checkpoint: async candidate => f.git('-C', f.cwd, '-c', 'user.name=Test', '-c', 'user.email=example@example.com',
      '-c', 'commit.gpgsign=false', 'commit-tree', candidate.tree, '-p', candidate.base, '-m', 'Retained checkpoint message') });
  statusOf(await run(job, { cwd: f.cwd })).toBe('pass');
  expect(readers.calls).toHaveLength(3);
  for (const call of readers.calls) {
    expect(call.prompt).toContain(report);
    expect(call.prompt).toContain('Checked tree ' + f.signoff.mock.calls[0]![0].tree);
    expect(call.prompt).toContain('pass: ' + process.execPath + ' -e require("fs").accessSync("result.txt")');
    expect(call.prompt).toContain(namedCommit ? 'The builder explains the change' : 'No commit message is available for this checked tree.');
  }
  expect(f.signoff.mock.calls[0]![1]).toContain(report);
  expect(f.signoff.mock.calls[0]![1]).toContain(namedCommit ? 'The builder explains the change' : 'Retained checkpoint message');
  if (namedCommit) expect(f.signoff.mock.calls[0]![1]).not.toContain('Retained checkpoint message');
});

it.each(['observe', 'enforce'] as const)('runs the authored review route in %s mode and reuses its answer on resume', async mode => {
  const f = await fixture();
  const routeEngine = scriptedEngine('route', [request => {
    const { state } = JSON.parse(request.prompt);
    expect(state.checks).toMatchObject({ status: 'pass' });
    expect(state.review.findings).toBeInstanceOf(Array);
    return JSON.stringify({ nextStep: {
      type: 'choice', choice: 'seek_approval', confidence: 0.99,
      probabilities: { send_back: 0.01, seek_approval: 0.99 },
    } });
  }]);
  const job = ticketDelivery({ ...f.config, decisions: { route: {
    name: 'route', seat: seat(routeEngine, 'route'), rule: 'verified findings',
    questions: { nextStep: { type: 'choice', question: 'Does this need repair?',
      levels: { send_back: 'Repair first', seek_approval: 'Ask for approval' }, mode, bar: 0.7 } },
    facts: { checks: { kind: 'fact', name: 'checks' }, review: { kind: 'fact', name: 'review' } },
    on: { property: 'nextStep', branches: { seek_approval: 'done', send_back: 'progress' } },
  } } });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'route.jsonl') };
  f.signoff.mockResolvedValueOnce({ status: 'paused' });
  statusOf(await run(job, options)).toBe('paused');
  expect(f.builder.calls).toHaveLength(mode === 'observe' ? 2 : 1);
  expect(routeEngine.calls).toHaveLength(mode === 'observe' ? 2 : 1);
  if (mode === 'enforce') expect(f.signoff.mock.calls[0]![1]).toContain('First fault');
  statusOf(await run(job, { ...options, resume: true })).toBe('pass');
  expect(routeEngine.calls).toHaveLength(mode === 'observe' ? 2 : 1);
  expect(f.land).toHaveBeenCalledTimes(1);
});

it('keeps a failed check binding even with an active review route', async () => {
  const f = await fixture();
  const engine = scriptedEngine('route', [() => { throw new Error('Review route must wait for green checks'); }]);
  const result = await run(ticketDelivery({ ...f.config, decisions: { route: {
    name: 'route', seat: seat(engine, 'route'),
    questions: { nextStep: { type: 'choice', question: 'Repair?', levels: { send_back: 'Repair', seek_approval: 'Approval' }, mode: 'enforce', bar: 0.8 } },
    facts: { checks: { kind: 'fact', name: 'checks' } },
    on: { property: 'nextStep', branches: { seek_approval: 'done', send_back: 'progress' } },
  } }, loop: { ...f.config.loop, max: 1, until: [{ command: process.execPath, args: ['-e', 'process.exit(1)'] }] } }), { cwd: f.cwd });
  statusOf(result).not.toBe('pass');
  expect(engine.calls).toHaveLength(0);
  expect(f.signoff).not.toHaveBeenCalled();
});

it('keeps the progress budget fact and the human request stable after the model spent tokens', async () => {
  const f = await fixture();
  const track = <Binding extends ReturnType<typeof seat>>(binding: Binding): Binding => ({
    ...binding, engine: { ...binding.engine, async run(...args) {
      return { ...await binding.engine.run(...args), usage: { kind: 'reported', inputTokens: 2, outputTokens: 1 } };
    } },
  });
  const engine = scriptedEngine('progress', [request => {
    expect(JSON.parse(request.prompt).state.budget).toMatchObject({ limit: 1_000, spent: 6, remaining: 994 });
    return JSON.stringify({ improving: { type: 'noul', noul: 0.5 } });
  }]);
  const job = ticketDelivery({ ...f.config, loop: {
    ...f.config.loop, body: track(seat(f.builder, 'builder')), review: track(seat(f.reader, 'reader')),
  }, decisions: { progress: {
    name: 'progress', seat: track(seat(engine, 'progress')),
    questions: { improving: { type: 'noul', question: 'Are repairs improving?',
      levels: { true: 'Continue', false: 'Pause' }, mode: 'enforce', bar: 0.9 } },
    facts: { budget: { kind: 'fact', name: 'budget' } },
    on: { property: 'improving', branches: { true: 'repeat', false: 'pause' } },
  } } });
  const callbacks = createCallbackClient();
  const options = { cwd: f.cwd, budget: 1_000, callbacks, recordTo: join(f.dir, 'progress.jsonl') };
  statusOf(await run(job, options)).toBe('paused');
  const [asked] = await callbacks.listPending();
  expect(asked).toBeDefined();
  statusOf(await run(job, { ...options, resume: true })).toBe('paused');
  expect(engine.calls).toHaveLength(1);
  expect((await callbacks.listPending()).map(request => request.requestId)).toEqual([asked!.requestId]);
  const claim = await callbacks.claim(asked!.requestId, 'operator');
  expect(claim.ok).toBe(true);
  if (!claim.ok) throw new Error(claim.kind);
  expect((await callbacks.submit(asked!.requestId, claim.claimToken, 'operator', asked!.digest, { improving: true })).ok).toBe(true);
  statusOf(await run(job, { ...options, resume: true })).toBe('pass');
  expect(engine.calls).toHaveLength(1);
  expect(f.builder.calls).toHaveLength(2);
});

it.each(['continue', 'fresh', 'near context', 'missing', 'effective model alias'] as const)('records the builder session policy for %s', async policy => {
  const f = await fixture();
  let attempt = 0;
  const body = seat({ ...f.builder, async run(...args) {
    const result = await f.builder.run(...args);
    attempt++;
    return { ...result, sessionHandle: 'builder-session-' + attempt,
      ...(policy === 'effective model alias' && { effective: { ...result.effective, model: 'builder-model-dated' } }),
      ...(policy === 'near context' && attempt === 1 && { sessionContext: { usedTokens: 95, limitTokens: 100 } }),
      ...(policy === 'missing' && attempt === 2 && { sessionFallback: 'missing' as const }),
      usage: { kind: 'reported', inputTokens: 3, outputTokens: 2 } as const,
    };
  } }, 'builder');
  const recordTo = join(f.dir, 'sessions.jsonl');
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop, body, ...(policy === 'fresh' && { session: 'fresh' }) } });
  statusOf(await run(job, { cwd: f.cwd, recordTo })).toBe('pass');
  const sent = f.builder.calls.map(request => request.sessionHandle);
  expect(sent).toEqual(policy === 'fresh' ? [undefined, undefined] :
    policy === 'near context' ? [null, null] : [null, 'builder-session-1']);
  expect(f.reader.calls.map(request => request.sessionHandle)).toEqual([undefined, undefined]);
  const builds = (await readFile(recordTo, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
    .filter(event => event.kind === 'dag:node' && event.node === 'build' && event.phase === 'done')
    .map(event => event.outcome.data.builderAttempt);
  expect(builds[0]).toMatchObject({ mode: 'fresh', elapsedMs: expect.any(Number), usage: { kind: 'reported', inputTokens: 3, outputTokens: 2 } });
  expect(builds[1]).toMatchObject({ mode: policy === 'continue' || policy === 'effective model alias' ? 'continued' : 'fresh',
    reason: { continue: 'repair', 'effective model alias': 'repair', fresh: 'configured', 'near context': 'near-context', missing: 'missing' }[policy] });
});

it('tries one fresh builder on a stalled repair streak before asking a person', async () => {
  const f = await fixture();
  let count = 0;
  const body = seat({ ...f.builder, async run(...args) {
    const result = await f.builder.run(...args);
    return { ...result, sessionHandle: 'builder-' + ++count };
  } }, 'builder');
  const reader = scriptedEngine('reader', [(_, n) => JSON.stringify({ findings: ['Unresolved fault ' + n] })]);
  const callbacks = createCallbackClient();
  const ticket = ticketDelivery({ ...f.config,
    loop: { ...f.config.loop, body, max: 7, review: seat(reader, 'reader') } });
  statusOf(await run(ticket, { cwd: f.cwd, callbacks })).toBe('paused');
  expect(f.builder.calls.map(request => request.sessionHandle)).toEqual([null, 'builder-1', 'builder-2', null]);
  expect((await callbacks.listPending())[0]?.decisionText).toContain('Defects did not reach a new low');
  expect(f.signoff).not.toHaveBeenCalled();
});

it('reuses the first builder session from the saved round after a reviewer retry', async () => {
  const f = await fixture();
  const builder = (name: string) => {
    const engine = scriptedEngine('builder', [async request => {
      await writeFile(join(request.cwd!, 'result.txt'), name);
      return name;
    }]);
    return { engine, body: seat({ ...engine, async run(...args) {
      return { ...await engine.run(...args), sessionHandle: name + '-session' };
    } }, 'builder') };
  };
  const first = builder('first');
  const next = builder('second');
  const reader = scriptedEngine('reader', [(_, count) => {
    if (count === 1) throw new Error('Reviewer unavailable');
    return JSON.stringify({ findings: count === 2 ? ['One fault'] : [] });
  }]);
  const job = (body: typeof first.body) => ticketDelivery({ ...f.config,
    loop: { ...f.config.loop, body, review: seat(reader, 'reader') } });
  const options = { cwd: f.cwd, recordTo: join(f.dir, 'resume-session.jsonl') };
  statusOf(await run(job(first.body), options)).toBe('fail');
  expect(next.engine.calls).toHaveLength(0);
  statusOf(await run(job(next.body), { ...options, resume: true })).toBe('pass');
  expect(next.engine.calls.map(request => request.sessionHandle)).toEqual(['first-session']);
  expect(reader.calls.every(request => request.sessionHandle === undefined)).toBe(true);
});

it('starts fresh once for a repeatedly failing check while keeping review and landing closed', async () => {
  const f = await fixture();
  let count = 0;
  const body = seat({ ...f.builder, async run(...args) {
    return { ...await f.builder.run(...args), sessionHandle: 'builder-' + ++count,
      usage: { kind: 'reported', inputTokens: 1, outputTokens: 1 } as const };
  } }, 'builder');
  const callbacks = createCallbackClient();
  const ticket = ticketDelivery({ ...f.config, loop: {
    ...f.config.loop, body, max: undefined,
    until: [{ kind: 'predicate', reason: 'Acceptance check', test: () => false }],
  } });
  statusOf(await run(ticket, { cwd: f.cwd, callbacks, budget: 1_000 })).toBe('paused');
  expect(f.builder.calls.map(request => request.sessionHandle)).toEqual([null, 'builder-1', 'builder-2', null]);
  expect((await callbacks.listPending())[0]?.decisionText).toContain('The same check failed after two repairs');
  expect(f.reader.calls).toHaveLength(0);
  expect(f.signoff).not.toHaveBeenCalled();
});

it('keeps a substituted builder fresh and counts both providers in the repair', async () => {
  const f = await fixture();
  const { fallbackEngine } = await import('@obversa/runtime');
  let primaryCalls = 0;
  const primary = {
    ...f.builder,
    async run(...args: Parameters<typeof f.builder.run>) {
      if (++primaryCalls === 2) {
        args[1]({
          type: 'usage',
          model: 'builder-model',
          usage: { kind: 'reported', inputTokens: 2, outputTokens: 1 },
        });
        throw Error('Credit balance too low');
      }
      return { ...(await f.builder.run(...args)), sessionHandle: 'primary-session' };
    },
  };
  const secondary = scriptedEngine('builder', [
    async (request, i) => {
      await writeFile(join(request.cwd!, 'result.txt'), 'substitute ' + i);
      return 'done';
    },
  ]);
  const backup = {
    ...secondary,
    async run(...args: Parameters<typeof secondary.run>) {
      const result = await secondary.run(...args);
      return {
        ...result,
        effective: { ...result.effective, provider: 'backup' },
        sessionHandle: 'secondary-session',
        usage: { kind: 'reported' as const, inputTokens: 5, outputTokens: 3 },
      };
    },
  };
  const body = { ...seat(f.builder, 'builder'), engine: fallbackEngine([primary, backup]) };
  const reader = scriptedEngine('reader', [
    (_, i) => JSON.stringify({ findings: i < 3 ? ['fault ' + i] : [] }),
  ]);
  const recordTo = join(f.dir, 'fallback.jsonl');
  statusOf(
    await run(
      ticketDelivery({ ...f.config, loop: { ...f.config.loop, body, review: seat(reader, 'reader') } }),
      { cwd: f.cwd, recordTo }
    )
  ).toBe('pass');
  expect(secondary.calls.map((call) => call.sessionHandle)).toEqual([null, null]);
  const builds = (await readFile(recordTo, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((event) => event.kind === 'dag:node' && event.node === 'build' && event.phase === 'done')
    .map((event) => event.outcome.data.builderAttempt);
  expect(builds[1]).toMatchObject({
    mode: 'fresh',
    reason: 'substitute',
    engine: { provider: 'backup', model: 'builder-model' },
    usage: { kind: 'reported', inputTokens: 7, outputTokens: 4 },
  });
  expect(builds[2]).toMatchObject({
    mode: 'fresh',
    reason: 'substitute',
    usage: { kind: 'reported', inputTokens: 5, outputTokens: 3 },
  });
  expect(reader.calls.every((call) => !Object.hasOwn(call, 'sessionHandle'))).toBe(true);
});

it.each(['local','broader','new file','existing file','incomplete answer'] as const)('uses the previous full review for a repair and widens when needed (%s)',async mode=>{
  const f=await fixture();
  if(mode==='existing file') {
    await writeFile(join(f.cwd,'untouched.txt'),'base');
    f.git('-C',f.cwd,'add','untouched.txt');
    f.git('-C',f.cwd,'-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-qm','base file');
  }
  const builder=scriptedEngine('builder',[async (req,call)=>{
    if(mode==='existing file' && call===2) await writeFile(join(req.cwd!,'untouched.txt'),'wider change');
    await writeFile(join(req.cwd!,'result.txt'),call===1?'old line':'repaired line');
    if(mode==='new file' && call===2) await writeFile(join(req.cwd!,'extra.txt'),'extra');
    return 'built';
  }]);
  const reviewRepair=vi.fn<NonNullable<TicketDeliveryConfig['reviewRepair']>>(async input=>{
    expect(input.diff).toContain('-old line');
    expect(input.diff).toContain('+repaired line');
    expect(input.findings.map(f=>f.text)).toEqual(['First fault','Second fault']);
    expect(input.brief).toContain('Write the result.');
    return {status:'pass',data:{scope:mode==='broader'?'full':'local',resolved:mode==='incomplete answer'?[]:input.findings.map(f=>f.id),unresolved:[],blockers:[],notes:['Clarify the example later.']}};
  });
  const config={...f.config,reviewRepair,loop:{...f.config.loop,body:seat(builder,'builder')}};
  f.signoff.mockResolvedValueOnce({status:'paused'});
  const options={cwd:f.cwd,recordTo:join(f.dir,'scoped.jsonl')};
  statusOf(await run(ticketDelivery(config),options)).toBe('paused');
  statusOf(await run(ticketDelivery(config),{...options,resume:true})).toBe('pass');
  expect(builder.calls.length).toBe(2);
  expect(reviewRepair.mock.calls.length).toBe(mode==='new file'||mode==='existing file'?0:1);
  expect(f.reader.calls.length).toBe(mode==='local'?1:2);
  if(mode==='local') expect(f.signoff.mock.calls[1]![1]).toContain('Clarify the example later.');
});

it('resumes the second scoped repair against the original full panel tree',async()=>{
  const f=await fixture();
  let paused=false;
  const reviewRepair=vi.fn<NonNullable<TicketDeliveryConfig['reviewRepair']>>(async input=>{
    const ids=input.findings.map(f=>f.id);
    if(input.findings.length===2) return {status:'pass',data:{scope:'local',resolved:[ids[0]],unresolved:[ids[1]],blockers:[],notes:['First repair note.']}};
    if(!paused) {paused=true; return {status:'paused',summary:'Verifier unavailable'};}
    return {status:'pass',data:{scope:'local',resolved:ids,unresolved:[],blockers:[],notes:['Final repair note.']}};
  });
  const config={...f.config,reviewRepair};
  const opts={cwd:f.cwd,recordTo:join(f.dir,'repair.jsonl')};
  statusOf(await run(ticketDelivery(config),opts)).toBe('paused');
  statusOf(await run(ticketDelivery(config),{...opts,resume:true})).toBe('pass');
  const calls=reviewRepair.mock.calls.map(([input])=>input);
  expect(calls.map(c=>c.lastFullTree)).toEqual([calls[0]!.lastFullTree,calls[0]!.lastFullTree,calls[0]!.lastFullTree]);
  expect(calls[1]).toEqual(calls[2]);
  expect(calls[2]!.diff).toContain('-1');
  expect(calls[2]!.diff).toContain('+3');
  expect(f.builder.calls).toHaveLength(3);
  expect(f.reader.calls).toHaveLength(1);
  for(const note of ['First repair note.','Final repair note.']) expect(f.signoff.mock.calls[0]![1]).toContain(note);
});

it('runs the three seats once and carries the panel summary and scoped notes into signoff',async()=>{
  const f=await panelFixture();
  f.responses.simplify={...simplifyReport,keep:cleanReport.keep};
  const config:TicketDeliveryConfig={...f.config,reviewRepair:async input=>({status:'pass',
    data:{scope:'local',resolved:input.findings.map(f=>f.id),unresolved:[],blockers:[],notes:['Minor wording note.']}})};
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd})).toBe('pass');
  expect(f.calls).toEqual(reviewNames);
  expect(f.builder.calls.length).toBe(2);
  expect(f.signoff.mock.calls[0]![1]).toContain('Minor wording note.');
  expect(f.signoff.mock.calls[0]![1]).toContain('Keep the public contract.');
});

it.each(['handoff','different note','different tree','decline'] as const)('binds an operator handoff to the saved review pause (%s)', async action=>{
  const f=await fixture();
  const callbacks=createCallbackClient();
  const options={cwd:f.cwd,callbacks,recordTo:join(f.dir,'handoff.jsonl')};
  const reader=scriptedEngine('reader',[()=>JSON.stringify(simplifyReport)]);
  const criteria=vi.fn(async ():Promise<Outcome>=>({status:'pass'}));
  const checkpoint=vi.fn(async (c:TicketCandidate)=>commitTree(f,c.tree,[c.base]));
  const config:TicketDeliveryConfig={...f.config,reviewKind:'delivery',loop:{...f.config.loop,commit:true,review:seat(reader,'reader')},
    checkpoint,verifyCriteria:criteria, signoff:(candidate,question,ctx)=>approval('final owner approval',{question,input:{...candidate}})(ctx)};
  statusOf(await run(ticketDelivery(config),options)).toBe('paused');
  const [gate]=await callbacks.listPending();
  expect(gate!.gateId).toBe('continue ticket repairs');
  const checkedTree=(gate!.input as {tree:string}).tree;
  const counts=[f.builder.calls.length,reader.calls.length];
  const claimed=await callbacks.claim(gate!.requestId,'operator');
  if(!claimed.ok) throw Error(claimed.kind);
  const response={approved:action!=='decline',note:action==='different note'?'Retry the repair.':'Hand this checked candidate to its owner with the remaining review findings.'};
  expect((await callbacks.submit(gate!.requestId,claimed.claimToken,'operator',gate!.digest,response)).ok).toBe(true);
  const confirm=vi.fn(async(candidate:{tree:string;ticket:string})=>candidate.tree===checkedTree && candidate.ticket===config.ticket && action!=='different tree');
  const resumed=await run(ticketDelivery({...config,approveReviewHandoff:confirm}),{...options,resume:true});
  if(action==='handoff'){
    statusOf(resumed).toBe('paused');
    expect([f.builder.calls.length,reader.calls.length]).toEqual(counts);
    expect(checkpoint).toHaveBeenCalledOnce();expect(criteria).toHaveBeenCalledOnce();
    const [final]=await callbacks.listPending();
    expect(final!.gateId).toBe('final owner approval');
    expect(final!.requestId).not.toBe(gate!.requestId);
    expect(final!.decisionText).toContain(safeCut.cut);
    expect((final!.input as {tree:string}).tree).toBe(checkedTree);
  }else{
    expect(checkpoint).not.toHaveBeenCalled();expect(criteria).not.toHaveBeenCalled();
    if(action==='decline') {statusOf(resumed).toBe('fail');expect(confirm).not.toHaveBeenCalled();}
    else expect(f.builder.calls.length).toBeGreaterThan(counts[0]!);
  }
  expect(f.land).not.toHaveBeenCalled();
});

it.each([false,true])('puts a final review in front of the owner before any further build (blocker %s)',async blocker=>{
  const f=await fixture();
  const callbacks=createCallbackClient();
  const options={cwd:f.cwd,callbacks,recordTo:join(f.dir,'final-review.jsonl')};
  const finalReview=vi.fn<NonNullable<TicketDeliveryConfig['finalReview']>>(async ({findings})=>{
    expect(findings).toEqual(['First fault','Second fault']);
    return {blockers:blocker?['AC-1 requires an export. The change removes that export.']:[],notes:['The remaining observation was unverified.']};
  });
  const signoff:TicketDeliveryConfig['signoff']=(c,q,ctx)=>approval('confirm delivery',{question:q,input:{...c}})(ctx);
  const config={...f.config,finalReview,signoff};
  statusOf(await run(ticketDelivery(config),options)).toBe('paused');
  const [asked]=await callbacks.listPending();
  expect(asked!.gateId).toBe(blocker?'continue ticket repairs':'confirm delivery');
  expect(asked!.decisionText).toContain('The remaining observation was unverified.');
  expect(asked!.decisionText).toContain(blocker?'AC-1 requires an export':'Second fault');
  statusOf(await run(ticketDelivery(config),{...options,resume:true})).toBe('paused');
  expect((await callbacks.listPending())[0]!.requestId).toBe(asked!.requestId);
  expect(finalReview).toHaveBeenCalledOnce();expect(f.builder.calls).toHaveLength(1);expect(f.reader.calls).toHaveLength(1);
  expect(f.land).not.toHaveBeenCalled();
});

it.each([false,true])('discovers before repairing and ends with measured obligations (unfixable %s)',async stuck=>{
  const f=await fixture();
  const order:string[]=[];
  const reader=scriptedEngine('reader',[()=>{order.push('panel');return '{"findings":["inspect the documented scenarios"]}';}]);
  const review:NonNullable<TicketDeliveryConfig['obligationReview']>={
    async doneList(){order.push('done');return [{id:'scenario',text:'Cover the missing scenario'},{id:'release',text:'Add the release note'}];},
    async assess(input){
      order.push(input.phase);
      const tree=(id:string)=>({id,evidence:'Missing '+id+' on tree '+input.tree});
      if(input.phase==='discovery')return {defects:order.filter(s=>s==='discovery').length===1?[tree('scenario')]:[tree('release')],notes:[]};
      return {defects:stuck?[tree('release')]:[],evidence:{scenario:['positive scenario test'],release:['release notes']},notes:['Unrelated wording stays with the owner.']};
    }
  };
  const body=seat({...f.builder,async run(...args){return {...await f.builder.run(...args),sessionHandle:'builder-'+f.builder.calls.length};}},'builder');
  const config={...f.config,obligationReview:review,loop:{...f.config.loop,body,review:seat(reader,'reader'),max:undefined}};
  const opts={cwd:f.cwd,budget:10000,recordTo:join(f.dir,'obligations.jsonl')};
  f.signoff.mockResolvedValueOnce({status:'paused'});
  statusOf(await run(ticketDelivery(config),opts)).toBe('paused');
  const count=stuck?4:2;
  expect(f.builder.calls.length).toBe(count);
  expect(reader.calls.length).toBe(3);
  expect(order.slice(0,7)).toEqual(['done','panel','discovery','panel','discovery','panel','discovery']);
  expect(f.builder.calls[0]!.prompt).toContain('Cover the missing scenario');
  expect(f.builder.calls[1]!.prompt).toContain('Missing scenario');
  expect(f.builder.calls[1]!.prompt).toContain('Missing release');
  if(stuck)expect(f.builder.calls.map(c=>c.sessionHandle)).toEqual([null,'builder-1','builder-2',null]);
  expect(f.signoff.mock.calls[0]![1].split('\n')[0]).toBe(stuck?'1 obligation unresolved':'All obligations met in 1 repair round');
  expect(f.signoff.mock.calls[0]![1]).toContain('Unrelated wording');
  statusOf(await run(ticketDelivery(config),{...opts,resume:true})).toBe('pass');
  expect(f.builder.calls.length).toBe(count);
  expect(reader.calls.length).toBe(3);
});

it('charges a regressed green check and reports the last failure beside unresolved independent proof',async()=>{
  const f=await fixture();
  const verifyCriteria=vi.fn(async():Promise<Outcome>=>kickback('build','AC-1 is missing its receipt'));
  const job=ticketDelivery({...f.config,verifyCriteria,obligationReview:{
    async doneList(){return [{id:'AC-1',text:'Provide an export'}];},
    async assess(input){return {defects: input.phase==='discovery'?[{id:'AC-1',evidence:'Missing export'}]:[],evidence:{'AC-1':['Export present']},notes:[]};}},
    loop:{...f.config.loop,until:[{command:process.execPath,args:['-e','process.exit(Number(require("node:fs").readFileSync("result.txt"))===1 ? 0 : 1)']}]}
  });
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(job,{cwd:f.cwd,budget:50000})).toBe('paused');
  expect(verifyCriteria).toHaveBeenCalledOnce();
  expect(f.builder.calls).toHaveLength(5);
  const question=f.signoff.mock.calls[0]![1];
  expect(question.split('\n')[0]).toBe('2 obligations unresolved');
  expect(question).toContain(' failed');
  expect(question).toContain('AC-1 is missing its receipt');
});

it('asks for missing proof three times before sending it to the owner',async()=>{
  const f=await fixture();
  const job=ticketDelivery({...f.config,obligationReview:{async doneList(){return [{id:'release',text:'For each reading, supply a receipt or mark the mapping unproved.\nProof parts: [{"part":"Supply proof or mark the mapping unproved","report":true}]'}];},
    async assess(){return {defects:[],notes:[],examined:['release'],missingEvidence:[{id:'release',evidence:'Two readings have no receipt'}]};}}});
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(job,{cwd:f.cwd})).toBe('paused');
  expect(f.builder.calls).toHaveLength(4);
  expect(f.builder.calls[1]!.prompt.split('\n').filter(line=>line.startsWith('Written alternative:'))).toEqual(['Written alternative: mark the mapping unproved.']);
  expect(f.builder.calls[1]!.prompt).toContain('Quote the required passages in your report, name each required entry, and give the record paths.');
  const [checked,question]=f.signoff.mock.calls[0]!;
  expect(question.split('\n')[0]).toBe('1 obligation unresolved');
  expect(question).toContain('Missing evidence on tree '+checked.tree);
});

it('refuses a prepared list missing an agreed criterion before any build',async()=>{
  const f=await fixture();
  const config={...f.config,obligationReview:{expectedCriteria:2,async doneList(){return [{id:'AC-1',text:'First'},{id:'rules:1',text:'Use the project conventions'}];},async assess(){throw Error('unexpected read');}}};
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd})).toBe('fail');
  expect(f.builder.calls).toHaveLength(0);
});

it('recovers a discovery pass without replaying its panel or previous assessment',async()=>{
  const f=await fixture();
  const reader=scriptedEngine('reader',[()=> '{"findings":[]}']);
  let stopped=false;
  const assess=vi.fn<NonNullable<TicketDeliveryConfig['obligationReview']>['assess']>(async input=>{
    if(input.phase==='discovery' && input.open['AC-1'] && !stopped){stopped=true;throw Error('provider unavailable');}
    return {defects:input.phase==='discovery'?[{id:'AC-1',evidence:'Scenario pending'}]:[],notes:[],evidence:{'AC-1':['Scenario passed']}};
  });
  const config={...f.config,obligationReview:{expectedCriteria:1,async doneList(){return [{id:'AC-1',text:'Test the scenario'}];},assess},
    loop:{...f.config.loop,review:seat(reader,'reader')}};
  const opts={cwd:f.cwd,recordTo:join(f.dir,'discover.jsonl')};
  statusOf(await run(ticketDelivery(config),opts)).toBe('fail');
  expect(reader.calls).toHaveLength(2);
  statusOf(await run(ticketDelivery(config),{...opts,resume:true})).toBe('pass');
  expect(reader.calls).toHaveLength(2);
  expect(f.builder.calls).toHaveLength(2);
  expect(assess.mock.calls.map(([input])=>input.phase)).toEqual(['discovery','discovery','discovery','repair']);
});

it('runs all three actual panel turns on every discovery pass before any repair starts',async()=>{
  const f=await panelFixture();
  const turns:string[]=[];
  const config={...f.config,obligationReview:{async doneList(){return [{id:'AC-1',text:'Provide scenario'}];},
    async assess(input:Parameters<NonNullable<TicketDeliveryConfig['obligationReview']>['assess']>[0]){
      turns.push(input.phase+':'+f.calls.length+':'+f.builder.calls.length);
      return {defects:input.phase==='discovery'?[{id:'AC-1',evidence:'Tracked scenario is pending.'}]:[],notes:[],evidence:{'AC-1':['Scenario now passes.']}};
    }}};
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd})).toBe('pass');
  expect(f.calls).toEqual([...reviewNames,...reviewNames]);
  expect(turns).toEqual(['discovery:3:1','discovery:6:1','repair:6:2']);
});

it('queues a persistent initial check failure without suggesting a green tree existed',async()=>{
  const f=await fixture();
  await writeFile(join(f.dir,'failed-check.cjs'),"require('node:fs').writeFileSync(1,'@repo/api:test:  FAIL  src/pipeline.spec.ts > honors retry cap\\n@repo/api:test: AssertionError: expected 1 to be 3\\n'+'ordinary test output\\n'.repeat(110000)); process.exit(1)");
  const job=ticketDelivery({...f.config,obligationReview:{async doneList(){return [{id:'AC-1',text:'Working build'}];},checkBuilderReport(){return [{id:'AC-1',reason:'Report needs a named test for AC-1'}];},async assess(){throw Error('No green tree');}},
    loop:{...f.config.loop,until:[{command:process.execPath,args:[join(f.dir,'failed-check.cjs')]}]}
  });
  f.signoff.mockResolvedValue({status:'paused'});
  const lines:string[]=[];
  const progress=ticketProgress('test','implement',line=>lines.push(line));
  statusOf(await run(job,{cwd:f.cwd,recordTo:join(f.dir,'run.jsonl'),onEvent:event=>progress.observe(event)})).toBe('paused');
  expect(lines.filter(line=>line.endsWith('Checks · 1 check failed'))).toHaveLength(4);
  expect(lines.some(line=>line.endsWith('Checks · passed'))).toBe(false);
  expect(f.builder.calls).toHaveLength(4);
  for (const receipt of [f.builder.calls[1]!.prompt,f.signoff.mock.calls[0]![1]]) {
    expect(receipt).toContain('src/pipeline.spec.ts > honors retry cap');
    expect(receipt).toContain('AssertionError: expected 1 to be 3');
    expect(receipt).toContain('the whole output is in ');
    expect(receipt.length).toBeLessThan(25_000);
  }
  expect(f.builder.calls[1]!.prompt).not.toContain('Report needs a named test for AC-1');
  expect(f.reader.calls).toHaveLength(0);
  expect(f.signoff.mock.calls[0]![1]).toMatch(/^2 obligations unresolved\nNo first green tree/);
});

it('charges unchanged repair attempts and queues an external witness the builder cannot supply',async()=>{
  const f=await fixture();
  const body=scriptedEngine('builder',[async(req,n)=>{if(n===1)await writeFile(join(req.cwd!,'result.txt'),'one checked change');return 'The external witness is unavailable.';}]);
  const treeIds:string[]=[];
  const config={...f.config,loop:{...f.config.loop,body:seat(body,'builder')},obligationReview:{
    async doneList(){return [{id:'AC-1',text:'Provide the independent witness'}];},
    async assess(input:Parameters<NonNullable<TicketDeliveryConfig['obligationReview']>['assess']>[0]){
      treeIds.push(input.tree);return {defects:[{id:'AC-1',evidence:'The required witness is absent on '+input.tree}],notes:[]};}
  }};
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd})).toBe('paused');
  expect(body.calls).toHaveLength(4);
  expect(new Set(treeIds).size).toBe(1);
  expect(f.signoff.mock.calls[0]![1]).toMatch(/^1 obligation unresolved/);
});

it('normalizes before checks, compares to the last green tree, then proves the exact signoff tree once',async()=>{
  const f=await fixture();
  const bases:string[]=[],checkBases:string[]=[],green:string[]=[];
  const wide=vi.fn<NonNullable<TicketDeliveryConfig['finalWideCheck']>>(async(c,ctx)=>{
    expect(await readFile(join(ctx.workspace.dir,'generated.txt'),'utf8')).toBe('normalized 3');
    expect(c.tree).toBe(green.at(-1));return {status:'pass',summary:'Boundary lint ran; tooling cache hit.'};
  });
  const config:TicketDeliveryConfig={...f.config,normalizeWorktree:async(ctx,base)=>{
    bases.push(base);
    const content=await readFile(join(ctx.workspace.dir,'result.txt'),'utf8');
    await writeFile(join(ctx.workspace.dir,'generated.txt'),'normalized '+content);
    return {status:'pass',summary:'Generated the derived file.'};
  },checkEnvironment:base=>{checkBases.push(base);return {CHECK_BASE:base};},finalWideCheck:wide,
  loop:{...f.config.loop,until:[{command:process.execPath,args:['-e','const fs=require("fs");process.exit(!process.env.CHECK_BASE || fs.readFileSync("generated.txt","utf8")==="normalized 2"?1:0)']}]},
  obligationReview:{async doneList(){return [{id:'AC-1',text:'Provide an export'}];},async assess(input){
    if(input.checks.every(c=>c.status==='pass')) green.push(input.tree);
    return {defects:input.phase==='discovery'?[{id:'AC-1',evidence:'Missing export'}]:[],notes:[],evidence:{'AC-1':['Export present']}};
  }}};
  const opts={cwd:f.cwd,recordTo:join(f.dir,'normalization.jsonl')};
  f.signoff.mockResolvedValueOnce({status:'paused'});
  statusOf(await run(ticketDelivery(config),opts)).toBe('paused');
  statusOf(await run(ticketDelivery(config),{...opts,resume:true})).toBe('pass');
  expect(bases).toEqual([f.git('-C',f.cwd,'rev-parse','HEAD'),green[0],green[0]]);
  expect(checkBases).toEqual(bases);
  expect(wide).toHaveBeenCalledOnce();
  expect(f.signoff.mock.calls[0]![1]).toContain('Boundary lint ran; tooling cache hit.');
  expect(f.signoff.mock.calls[0]![1]).toContain('Generated or formatted: generated.txt');
  expect(f.signoff.mock.calls[0]![0].tree).toBe(wide.mock.calls[0]![0].tree);
});

it.each(['failed','missing','modified'] as const)('keeps final check evidence honest (%s)',async mode=>{
  const f=await fixture();
  const config:TicketDeliveryConfig={...f.config,obligationReview:{async doneList(){return [{id:'AC-1',text:'Expose value'}];},
    async assess(){return {defects:[],notes:[],evidence:{'AC-1':['The export exists.']}};}},
    finalWideCheck:async(_candidate,ctx)=>{
      if(mode==='modified') await writeFile(join(ctx.workspace.dir,'after-check.txt'),'different');
      return mode==='failed'?{status:'fail',summary:'Repository boundary test failed.'}:{status:'pass'};
    }};
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd})).toBe(mode==='modified'?'fail':'paused');
  if(mode==='modified')expect(f.signoff).not.toHaveBeenCalled();
  else expect(f.signoff.mock.calls[0]![1].split('\n').slice(0,2)).toEqual(['1 obligation unresolved',
    'Final checks unresolved: '+(mode==='failed'?'Repository boundary test failed.':'No proof returned.')]);
});

it.each([false,true])('resumes completed discovery roles in declaration order (serial %s)',async serialReviews=>{
  const f=await panelFixture();
  const started:string[]=[];
  let active=0,peak=0,broken=true;
  const roles=f.review.map(role=>{
    const engine=scriptedEngine('panel',[async()=>{
      started.push(role.name);
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setTimeout(resolve,100));
      active--;
      if(broken && role.name==='standards') return 'invalid report';
      return JSON.stringify({findings:[{check:'quality',issue:role.name+' finding',path:'result.txt',startLine:1,endLine:1,evidence:'Observed',fix:'Address it'}]});
    }]);
    return {...role,seat:seat(engine,'panel'),format:'findings' as const};
  });
  const assess=vi.fn(async()=>({defects:[],evidence:{'AC-1':['Checked.']},notes:[]}));
  const cfg={...f.config,serialReviews,loop:{...f.config.loop,review:roles},
    obligationReview:{async doneList(){return [{id:'AC-1',text:'Check scenario'}];},assess}};
  const opts={cwd:f.cwd,recordTo:join(f.dir,'overlap.jsonl')};
  statusOf(await run(ticketDelivery(cfg),opts)).toBe('fail');
  expect(peak).toBe(serialReviews?1:3);
  broken=false;
  statusOf(await run(ticketDelivery(cfg),{...opts,resume:true})).toBe('pass');
  expect(started.filter(role=>role==='simplify')).toHaveLength(1);
  expect(started.filter(role=>role==='spec')).toHaveLength(1);
  expect(started.filter(role=>role==='standards')).toHaveLength(2);
  expect(assess).toHaveBeenCalledWith(expect.objectContaining({findings:reviewNames.map(role=>expect.stringContaining(role+': '))}),expect.anything());
});

it('batches ten missing proofs and keeps the allowance when evidence changes kind or reopens',async()=>{
  const f=await fixture();
  const ids=[...Array.from({length:8},(_,i)=>'AC-'+(i+1)),'rules:9','rules:10'];
  const opens:string[][]=[];
  let checks=0;
  const body=seat({...f.builder,async run(...args){return {...await f.builder.run(...args),sessionHandle:'session-'+f.builder.calls.length};}},'builder');
  const job=ticketDelivery({...f.config,loop:{...f.config.loop,body},obligationReview:{
    expectedCriteria:8,
    async doneList(){return ids.map(id=>({id,text:'Provide evidence for '+id}));},
    checkBuilderReport(_report,obligations){checks++;expect(obligations.map(o=>o.id)).toEqual(ids);return [];},
    async assess(input){
      opens.push(Object.keys(input.open));
      const n=opens.length;
      const evidence=Object.fromEntries(ids.filter(id=>n>1 || id==='rules:10').map(id=>[id,['Proof '+id]]));
      const missingEvidence=(n===1?ids.slice(0,9):n===3?['AC-1','AC-2']:[]).map(id=>({id,evidence:'Missing witness '+n+' '+id}));
      missingEvidence.push({id:'rules:10',evidence:'Missing actual witness for rules:10'});
      return {examined:ids,defects:n===2||n===4?[{id:'AC-1',evidence:'Observed AC-1 on '+input.tree}]:[],missingEvidence,evidence,notes:[]};
    }
  }});
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(job,{cwd:f.cwd})).toBe('paused');
  expect(opens[1]).toEqual(expect.arrayContaining(ids));
  expect(checks).toBe(4);
  expect(f.builder.calls.map(req=>req.sessionHandle)).toEqual([null,'session-1','session-2',null]);
  const question=f.signoff.mock.calls[0]![1];
  expect(question.split('\n')[0]).toBe('2 obligations unresolved');
  expect(question).toContain('Missing actual witness for rules:10');
  expect(question).toContain('1 discovery pass, 3 post-discovery repair rounds');
});

it.each(['valid','invalid','different model'] as const)('corrects only the table in the same builder session without losing proven obligations (%s)',async mode=>{
  const f=await fixture();
  const validTable='requirement-evidence: AC-1, AC-2';
  const malformed='[{"id":"AC-1","type":"test","refs":["case title"]}]';
  let writes=0;
  const engine=scriptedEngine('builder',[async req=>{
    if(req.workspaceMode==='read') return mode==='invalid'?malformed:validTable;
    await writeFile(join(req.cwd!,'result.txt'),String(++writes));
    return writes===1?validTable:malformed;
  }]);
  const body=seat({...engine,async run(...args){
    const answer=await engine.run(...args);
    const model=mode==='different model' && args[0].workspaceMode==='read'?'different-pinned-build':'writer-pinned-build';
    return {...answer,effective:{...answer.effective,model},sessionHandle:'writer-session'};
  }},'builder');
  const reports:string[]=[];
  const config={...f.config,loop:{...f.config.loop,body},obligationReview:{
    reportCorrectionPrompt:'Return the edited table alone.',
    async doneList(){return [{id:'AC-1',text:'Keep export'},{id:'AC-2',text:'Add witness'}];},
    checkBuilderReport(report:string){return report===validTable?[]:[{id:'AC-2',reason:'Use the test and evidence fields; refs is invalid.'}];},
    async assess(input:Parameters<NonNullable<TicketDeliveryConfig['obligationReview']>['assess']>[0]){
      reports.push(input.builderReport);
      return input.phase==='discovery'?{defects:[],notes:[],missingEvidence:[{id:'AC-2',evidence:'Witness absent'}],evidence:Object.fromEntries([['AC-1',['export present']]]),examined:['AC-2']}
        :{defects:[],notes:[],evidence:Object.fromEntries([['AC-2',['witness present']]]),examined:['AC-2']};
    }
  }};
  const recordTo=join(f.dir,'table.jsonl');
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd,recordTo})).toBe('pass');
  expect(engine.calls.map(c=>c.workspaceMode)).toEqual(['write','write','read']);
  const correction=engine.calls[2]!;
  expect(correction.sessionHandle).toBe('writer-session');
  expect(correction.requireSessionContinuation).toBe(true);
  expect(correction.tools).toEqual(['read']);
  expect(correction.prompt).toContain('Return the edited table alone.');
  expect(correction.prompt).toContain('refs is invalid');
  expect(correction.prompt).toContain('AC-1');
  expect(reports).toEqual([validTable,mode==='valid'?validTable:'']);
  const events=(await readFile(recordTo,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(events.filter(e=>e.kind==='job:end'&&e.label==='checks')).toHaveLength(2);
  const ledger=events.filter(e=>e.kind==='job:end'&&e.label==='review the frozen obligations').at(-1).outcome.data.history.obligations;
  expect(ledger.attempts['AC-2']??0).toBe(0);
  expect(ledger.evidence).toEqual({'AC-1':['export present']});
  expect(ledger.currentEvidence).toEqual({'AC-1':['export present'],'AC-2':['witness present']});
  expect(f.signoff.mock.calls[0]![1]).toMatch(/^All obligations met in 1 repair round/);
});

it('records a skipped independent repair examination without charging a repair or reopening a proven ID',async()=>{
  const f=await fixture();
  const recordTo=join(f.dir,'unexamined.jsonl');
  const job=ticketDelivery({...f.config,obligationReview:{
    async doneList(){return [{id:'AC-1',text:'Real export'},{id:'AC-2',text:'Named proof'}];},
    async assess(input){return input.phase==='discovery'
      ?{defects:[],examined:['AC-1','AC-2'],evidence:Object.fromEntries([['AC-1',['Real export verified']]]),missingEvidence:[{id:'AC-2',evidence:'Absent named proof'}],notes:[]}
      :{defects:[],examined:[],missingEvidence:[{id:'AC-1',evidence:'Did not revisit'},{id:'AC-2',evidence:'Independent examination unavailable'}],notes:[]};}
  }});
  statusOf(await run(job,{cwd:f.cwd,recordTo})).toBe('pass');
  const events=(await readFile(recordTo,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const ledger=events.filter(e=>e.kind==='job:end'&&e.label==='review the frozen obligations').at(-1).outcome.data.history.obligations;
  expect(ledger.attempts).toEqual({});
  expect(Object.keys(ledger.missing)).toEqual(['AC-2']);
  expect(f.builder.calls).toHaveLength(2);
  expect(f.signoff.mock.calls[0]![1]).toContain('Independent examination unavailable');
});

it('bounds repair batches when each repair clears its target but reopens a different obligation',async()=>{
  const f=await fixture();
  let round=0;
  const job=ticketDelivery({...f.config,obligationReview:{
    async doneList(){return [{id:'A',text:'First check'},{id:'B',text:'Second check'}];},
    async assess(input){
      if(input.phase==='repair' && ++round>9) throw Error('A tenth repair exceeds the nine-batch bound.');
      const open=round%2===0?'A':'B'; const clear=open==='A'?'B':'A';
      return {defects:[{id:open,evidence:'Observed '+open+' regression on '+input.tree}],notes:[],examined:[open,clear],evidence:{[clear]:['Verified '+clear]}};
    }
  }});
  const recordTo=join(f.dir,'alternating.jsonl');
  f.signoff.mockResolvedValue({status:'paused'});
  statusOf(await run(job,{cwd:f.cwd,recordTo,budget:500})).toBe('paused');
  expect(f.builder.calls).toHaveLength(10); // Three batches for each of two authored obligations and one check.
  expect(f.signoff.mock.calls[0]![1]).toContain('Repair batch limit reached');
  const events=(await readFile(recordTo,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const ledger=events.filter(e=>e.kind==='job:end'&&e.label==='review the frozen obligations').at(-1).outcome.data.history.obligations;
  expect(Object.values(ledger.attempts).every(count=>count===0)).toBe(true);
});

it.each(['host','assertion','different errors','transient'] as const)('routes a repeated check on one candidate without blaming an unrelated path (%s)',async failure=>{
  const f=await fixture();
  const counter=join(f.dir,'count');
  const script=join(f.dir,'verify.cjs');
  await writeFile(script,`const fs=require('fs'),file=${JSON.stringify(counter)};
    const n=fs.existsSync(file)?Number(fs.readFileSync(file))+1:1;fs.writeFileSync(file,String(n));
    if (n<=${failure==='transient'?1:2}) {
      console.error(${failure==='assertion'?"'FAIL unchanged/downstream.spec.ts: expected new export, got undefined'":failure==='different errors'?"(n===1?'EACCES':'ECONNREFUSED')+' installation unavailable'":"'EACCES installation unavailable'"}+' elapsed='+n);
      process.exitCode=1;
    }`);
  const diagnoses:string[]=[];
  const config:TicketDeliveryConfig={...f.config,loop:{...f.config.loop,until:[{command:process.execPath,args:[script]}]},
    obligationReview:{async doneList(){return [{id:'AC-1',text:'Working export'}];},async assess(){return {defects:[],evidence:{'AC-1':['Export verified']},notes:[]};}},
    async classifyCheckFailure(candidate,receipt){
      diagnoses.push(candidate.tree);
      const fingerprint=receipt.output.match(/EACCES|ECONNREFUSED/)?.[0];
      return fingerprint?{fingerprint,action:'Restore the host installation and restart this ticket.'}:undefined;
    }};
  const recordTo=join(f.dir,'host.jsonl');
  const lines:string[]=[];
  const progress=ticketProgress('ticket','implement',line=>lines.push(line));
  const first=await run(ticketDelivery(config),{cwd:f.cwd,recordTo,onEvent:event=>progress.observe(event)});
  statusOf(first).toBe(failure==='host'?'paused':'pass');
  if(failure==='host'){
    expect(f.builder.calls).toHaveLength(1);
    expect(f.reader.calls).toHaveLength(0);
    expect(await readFile(counter,'utf8')).toBe('2');
    expect(lines).toContain('ticket · build 1 · Checks · Host check stopped: Restore the host installation and restart this ticket.');
    expect(diagnoses).toHaveLength(2);
    expect(diagnoses[0]).toBe(diagnoses[1]);
    expect(first.outcome.summary).toContain('Restore the host installation and restart this ticket.');
    const events=(await readFile(recordTo,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
    expect(events.some(e=>e.kind==='dag:kickback')).toBe(false);
    statusOf(await run(ticketDelivery(config),{cwd:f.cwd,recordTo,resume:true})).toBe('pass');
    expect(f.builder.calls).toHaveLength(1);
  }else{
    expect(f.builder.calls).toHaveLength(failure==='transient'?1:2);
    if(failure==='assertion')expect(f.builder.calls[1]!.prompt).toContain('unchanged/downstream.spec.ts');
  }
});

it.each(['backend','verified','unavailable','partial','selector failure','stale','stale after repair','introduced','reverted'] as const)('verifies only the affected UI on the exact tree (%s)',async mode=>{
  const f=await fixture();
  const trees:string[]=[];
  const paths:string[]=[];
  const body=scriptedEngine('builder',[async(req,n)=>{
    await writeFile(join(req.cwd!,'result.txt'),String(n));
    const screen=join(req.cwd!,'screen.html');
    const affected=mode!=='backend' && !(mode==='introduced'&&n===1) && !(mode==='reverted'&&n>1);
    if(affected)await writeFile(screen,'<button>Save</button>');
    else await rm(screen,{force:true});
    return 'Built the ticket.';
  }]);
  const verification:NonNullable<TicketDeliveryConfig['browserVerification']>={
    async affected(c){if(mode==='selector failure')throw Error('Turbo graph incomplete');return f.git('-C',f.cwd,'diff','--name-only',c.base,c.tree).split('\n').includes('screen.html');},
    async verify(c){
      trees.push(c.tree);
      const screenshot='records/screenshots/'+c.tree+'/save.png';paths.push(screenshot);
      if(mode==='partial')return {tree:c.tree,status:'unavailable',reason:'Second app requires the backend',screenshots:[screenshot],observations:['First app saved successfully']};
      if(mode==='unavailable')return {tree:c.tree,status:'unavailable',reason:'Local app requires a sign-in service'};
      return {tree:mode==='stale'?c.base:mode==='stale after repair'?trees[0]!:c.tree,status:mode==='reverted'?'defect':'verified',observations:['Clicked Save and saw confirmation'],screenshots:[screenshot]};
    },
  };
  const config:TicketDeliveryConfig={...f.config,loop:{...f.config.loop,body:seat(body,'builder')},browserVerification:verification,obligationReview:{
    async doneList(){return [{id:'AC-1',text:'Provide export'}];},
    async assess(input){return (mode==='introduced'||mode==='stale after repair')&&input.phase==='discovery'?{defects:[{id:'AC-1',evidence:'Export missing'}],notes:[]}
      :{defects:[],evidence:{'AC-1':['Export present']},notes:[]};}
  }};
  const recordTo=join(f.dir,'browser.jsonl');f.signoff.mockResolvedValueOnce({status:'paused'});
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd,recordTo})).toBe('paused');
  const [candidate,question]=f.signoff.mock.calls[0]!;
  expect(trees).toHaveLength(mode==='backend'||mode==='selector failure'?0:mode==='stale after repair'?2:1);
  expect(body.calls).toHaveLength(mode==='introduced'||mode==='reverted'||mode==='stale after repair'?2:1);
  if(mode==='unavailable'||mode==='partial'||mode==='selector failure'||mode==='stale'||mode==='stale after repair'){
    expect(question.split('\n')[0]).toBe('1 obligation unresolved');
    expect(question).toContain(mode==='unavailable'?'Local app requires a sign-in service':mode==='partial'?'Second app requires the backend':mode==='selector failure'?'Turbo graph incomplete':'different tree');
    if(mode==='partial'){expect(question).toContain(paths[0]);expect(question).toContain('First app saved successfully');}
  }else{
    expect(question).toMatch(/^All obligations met/);
    if(mode==='verified'||mode==='introduced'){
      expect(trees).toEqual([candidate.tree]);expect(question).toContain(paths[0]);expect(question).toContain('Clicked Save');
    }else expect(question).not.toContain('screenshots/');
  }
  statusOf(await run(ticketDelivery(config),{cwd:f.cwd,recordTo,resume:true})).toBe('pass');
  expect(trees).toHaveLength(mode==='backend'||mode==='selector failure'?0:mode==='stale after repair'?2:1);
});

it('freezes the proof parts once, repairs an omitted report entry and resumes the same checked approval',async()=>{
  const {obligationProofReview}=await import('../src/obligation-proof.js');
  const f=await fixture();
  const body=scriptedEngine('writer',[async(req,round)=>{
    await writeFile(join(req.cwd!,'result.txt'),'ready '+round);
    return round===1?'Checked mail.':'Checked mail and pickup.';
  }]);
  const doneList=vi.fn(async()=>[{id:'AC-1',text:'Show supported methods and save a result.',parts:[
    {id:'result',kind:'source' as const,description:'The result is ready.',paths:['result.txt']},
    {id:'methods',kind:'report' as const,description:'Name the checked methods.',names:['mail','pickup']},
  ]}]);
  const review=obligationProofReview({doneList,expectedCriteria:1,inspect:async input=>[{verdict:'met',id:'AC-1',parts:{
    result:{kind:'source',path:'result.txt',quote:'ready'},methods:{kind:'report',quote:input.builderReport},
  }}]});
  const options={cwd:f.cwd,recordTo:join(f.dir,'record.jsonl')};
  const config={...f.config,loop:{...f.config.loop,body:seat(body,'writer')},obligationReview:review};
  f.signoff.mockResolvedValueOnce({status:'paused'});
  statusOf(await run(ticketDelivery(config),options)).toBe('paused');
  expect(body.calls).toHaveLength(2);
  expect(body.calls[1]!.prompt).toContain('pickup');
  expect(f.signoff.mock.calls[0]![1]).toContain('All obligations met in 1 repair round');
  expect(await readFile(options.recordTo,'utf8')).toContain('Name the checked methods.');
  statusOf(await run(ticketDelivery(config),{...options,resume:true})).toBe('pass');
  expect(doneList).toHaveBeenCalledOnce();expect(body.calls).toHaveLength(2);
});

it('runs checks and independent review again when the owner approves code edited in the outcome conversation',async()=>{
  const f=await fixture();
  const {reviewTicketOutcome}=await import('../src/ticket-session.js');
  const {ticketInbox}=await import('../src/ticket-inbox.js');
  const inbox=ticketInbox(join(f.dir,'records'),'editable');
  const session=await inbox(f.config.ticket);
  const reader=scriptedEngine('reader',[()=> '{"findings":[]}']);
  const job=ticketDelivery({...f.config,outcomeBuilderSession:()=>undefined,
    loop:{...f.config.loop,review:seat(reader,'reader'),commit:true},
    checkpoint:async candidate=>commitTree(f,candidate.tree,[candidate.base]),
    signoff:(candidate,evidence,ctx)=>reviewTicketOutcome(candidate,evidence,'outcome',ctx)});
  statusOf(await run(job,{...session,cwd:f.cwd,onCallback:'exit'})).toBe('paused');
  const [old]=await session.callbacks.listPending();
  await writeFile(join(f.cwd,'owner-edit.txt'),'Keep the owner’s change.');
  const claim=await session.callbacks.claim(old!.requestId,'owner');
  if(!claim.ok)throw Error('Could not claim the outcome');
  expect((await session.callbacks.submit(old!.requestId,claim.claimToken,'owner',old!.digest,{decision:'approve'})).ok).toBe(true);
  statusOf(await run(job,{...await inbox(f.config.ticket),cwd:f.cwd,onCallback:'exit',resume:true})).toBe('paused');
  const [fresh]=await session.callbacks.listPending();
  expect(fresh!.digest).not.toBe(old!.digest);
  expect(reader.calls).toHaveLength(2);
  expect(f.git('-C',f.cwd,'show',(fresh!.input as {tree:string}).tree+':owner-edit.txt')).toBe('Keep the owner’s change.');
  expect(f.land).not.toHaveBeenCalled();
});

it.each([true,false])('reviews brief-session edits only when their saved tree matches (matches %s)',async matches=>{
 const f=await fixture();
 await writeFile(join(f.cwd,'from-brief.txt'),'agreed edit');
 const {workspaceTree}=await import('@obversa/runtime');
 const tree=await workspaceTree({cwd:f.cwd});if(!tree)throw Error('Missing fixture tree.');
 const initialBuilderTree={base:f.git('-C',f.cwd,'rev-parse','HEAD'),tree};
 if(!matches)await writeFile(join(f.cwd,'from-brief.txt'),'different edit');
 const result=await run(ticketDelivery({...f.config,initialBuilderTree}),{cwd:f.cwd});
 if(!matches){expect(result.outcome.status).toBe('fail');expect(f.builder.calls).toHaveLength(0);return;}
 statusOf(result).toBe('pass');
 const candidate=f.land.mock.calls[0]![0];
 expect(f.git('-C',f.cwd,'show',candidate.tree+':from-brief.txt')).toBe('agreed edit');
 expect(f.reader.calls.length).toBeGreaterThan(0);
});
