import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectProject } from '../assets/ticket/operator-bindings.js';

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ticket-operator-'));
  const bins = join(folder, 'bin');
  await mkdir(bins);
  for (const executable of ['claude', 'codex']) await writeFile(join(bins, executable), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(bins, 'curate'), `#!/usr/bin/env node
const fs = require('node:fs');
const [flag, path, task] = process.argv.slice(2);
if (flag !== '--sources') process.exit(9);
const config = JSON.parse(fs.readFileSync(path));
if (process.env.GITHUB_TOKEN || process.env.LINEAR_API_KEY || process.env.TYPESAFE_API_KEY !== 'fixture') process.exit(10);
if (task !== '--check') console.log(JSON.stringify({ config, task, cwd:process.cwd() }));
`, { mode: 0o700 });
  vi.stubEnv('PATH', bins + ':' + process.env.PATH);
  vi.stubEnv('TYPESAFE_API_KEY', 'fixture');
  vi.stubEnv('TYPESAFE_ENDPOINT', undefined);
  vi.stubEnv('GITHUB_TOKEN', 'github-fixture');
  vi.stubEnv('LINEAR_API_KEY', 'linear-fixture');
  execFileSync('git', ['init', '-q', '-b', 'main', folder]);
  execFileSync('git', ['-C', folder, 'config', 'user.name', 'Fixture']);
  execFileSync('git', ['-C', folder, 'config', 'user.email', 'fixture@example.invalid']);
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(folder, { recursive: true, force: true }); });

it('connects the shipped adapters and asks Curate about the local project only', async () => {
  const records = join(folder, 'records');
  const bindings = await connectProject({ records, worktrees: join(folder, 'worktrees'), engines: {}, tokenBudget: 500, workerTimeoutMs: 5000 },
    'https://github.com/org/project/tree/main', folder);
  expect((await bindings.engines['claude-cli']!('chosen-claude')).identity.modelFamily).toBe('claude');
  expect((await bindings.engines['codex-cli']!('chosen-codex')).identity.modelFamily).toBe('gpt');
  expect((await bindings.engines['jev-api']!('jev-1.14.0')).identity.model).toBe('jev-1.14.0');
  const { log } = await bindings.curate.recall('Review cache misses', { signal: new AbortController().signal });
  const reply = JSON.parse(log);
  expect(reply.config.sources).toEqual([{ type: 'git', path: reply.cwd }]);
  expect(reply.cwd).toMatch(/ticket-operator-/);
  expect(reply.task).toContain('Review cache misses');
  expect(typeof bindings.approvals).toBe('function');
});

it('answers the real stored inbox with the repository name and no service credentials', async () => {
  const { storedApprovals } = await import('../assets/ticket/operator-bindings.js');
  const { githubLinearBindings } = await import('../assets/ticket/project-bindings.js');
  const { projectMain } = await import('../src/ticket-project-start.js');
  const { createCallbackGate } = await import('@obversa/runtime');
  const settings = {
    records: join(folder, 'records'), worktrees: join(folder, 'worktrees'), engines: {}, workerTimeoutMs: 5000, tokenBudget: 500,
    bindings: githubLinearBindings({
      github: { repository: 'org/project', branch: 'main', token: '', requiredChecks: [] },
      linear: { apiKey: '', deliveredStateId: '' }, connect: async () => { throw Error('Worker unavailable'); }, approvals: storedApprovals,
    }),
  };
  const inbox = await storedApprovals(settings, 'https://github.com/org/project/tree/main', 'A');
  const request = createCallbackGate({ gateId: 'approve', gateVersion: 1, decisionText: 'Land this commit?',
    responseSchema: { type: 'object', properties: { approved: { type: 'boolean' } }, required: ['approved'] }, input: { ticket: 'A' } });
  await inbox.post(request);
  const sessions = await import('../src/ticket-session.js');
  const session = vi.spyOn(sessions, 'joinTicketSession').mockImplementation(async (_dir, _question, finish) => finish({ decision: 'approve' }));
  try {
    expect(await projectMain(new URL('file://' + join(folder, 'workflow.ts')), {} as Parameters<typeof projectMain>[1], settings, ['session', 'join', 'A', request.requestId])).toBe(0);
  } finally { session.mockRestore(); }
  expect(await inbox.listPending()).toEqual([]);
});

it('names the Curate key with other missing values only for the shipped connection', async () => {
  vi.stubEnv('TYPESAFE_API_KEY', '');
  const { githubLinearBindings } = await import('../assets/ticket/project-bindings.js');
  const deployment = {
    github: { repository: '', branch: 'main', token: '', requiredChecks: [{ name: 'ci', appId: 1 }] },
    linear: { apiKey: '', deliveredStateId: '' }, connect: connectProject,
  };
  expect(githubLinearBindings(deployment).setupIssues?.join('\n')).toMatch(/LINEAR_API_KEY[\s\S]*TYPESAFE_API_KEY/);
  const independent = githubLinearBindings({ ...deployment, connect: async () => { throw Error('unneeded'); } });
  expect(independent.setupIssues?.join('\n')).not.toContain('TYPESAFE_API_KEY');
});
