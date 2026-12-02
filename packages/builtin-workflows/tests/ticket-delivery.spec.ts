import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createCallbackClient, run, type Outcome } from '@obversa/runtime';
import { ticketDelivery, type TicketCandidate, type TicketDeliveryConfig } from '../src/ticket-delivery.js';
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

it('stops red checks before review, signoff and landing', async () => {
  const f = await fixture();
  const job = ticketDelivery({ ...f.config, loop: { ...f.config.loop, until: [{ command: process.execPath, args: ['-e', 'process.exit(1)'] }], max: 1 } });
  statusOf(await run(job, { cwd: f.cwd })).not.toBe('pass');
  expect(f.builder.calls).toHaveLength(1);
  expect(f.reader.calls).toHaveLength(0);
  expect(f.signoff).not.toHaveBeenCalled();
  expect(f.land).not.toHaveBeenCalled();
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
  const result = await run(ticketDelivery({ ...config, projectRules: 'Keep input validation.', openItems: 'Check the exported name.',
    loop: { ...f.config.loop, review: seat(reader, 'reader') },
  }), { cwd: f.cwd });
  statusOf(result).toBe('pass');
  expect(reader.calls[0]!.prompt).toContain('Keep input validation.');
  expect(reader.calls[0]!.prompt).toContain('Check the exported name.');
  expect(f.builder.calls[1]!.prompt).toContain(safeCut.safety);
  expect(f.signoff.mock.calls[0]![1]).toContain('Keep the output contract.');
  expect(f.signoff.mock.calls[0]![1]).toContain('Move the unrelated rename.');
  expect(f.signoff.mock.calls[0]![1]).toContain(safeCut.searches[0]);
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

it('resumes the same builder and leads with the saved owner instruction after a queued send-back', async () => {
  const f = await fixture();
  const { dag } = await import('../src/ticket-project.js');
  const { reviewTicketOutcome } = await import('../src/ticket-session.js');
  const { ticketInbox } = await import('../src/ticket-inbox.js');
  const inbox = ticketInbox(join(f.dir, 'records'), 'private');
  const session = await inbox(f.config.ticket);
  const body = seat({ ...f.builder, async run(...args) {
    return { ...await f.builder.run(...args), sessionHandle: 'saved-ticket-session' };
  } }, 'builder');
  const reviewer = scriptedEngine('reader', [() => '{"findings":[]}']);
  const job = ticketDelivery({ ...f.config, issue: ({ build, queueOutcome }) => dag(build, queueOutcome),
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
  expect(f.builder.calls.map(request => request.sessionHandle)).toEqual([null, 'saved-ticket-session']);
  const prompt = f.builder.calls[1]!.prompt;
  expect(prompt.indexOf(instructions)).toBeGreaterThanOrEqual(0);
  expect(prompt.indexOf(instructions)).toBeLessThan(prompt.indexOf('Work in the assigned worktree'));
  expect(reviewer.calls).toHaveLength(2);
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
  expect(verifier.calls[0]!.prompt).not.toContain(longReport);
  expect(verifier.calls[0]!.prompt).not.toContain('The comment explains the chosen value.');
  expect(builder.calls[1]!.prompt).toContain('Required repair');
  expect(builder.calls[1]!.prompt).toContain('Ambiguous reply');
  expect(builder.calls[1]!.prompt).toContain('Competing bare answer');
  expect(builder.calls[1]!.prompt).not.toContain('Earlier note');
  expect(builder.calls[1]!.prompt).not.toContain('Repeated repair');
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
  const report = 'Keep the public contract. '.repeat(20) + 'This report ends here.';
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
