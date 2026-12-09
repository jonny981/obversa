import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallbackClient, run } from '@obversa/runtime';
import { expect, it, vi } from 'vitest';
import { finishOutcome, launchOwnerSession, openTicketSession, reviewTicketOutcome } from '../src/ticket-session.js';

it('keeps approval, a repair instruction and stopping distinct', () => {
  expect(finishOutcome('/finish approve')).toEqual({ decision: 'approve' });
  expect(finishOutcome('/finish stop')).toEqual({ decision: 'stop' });
  expect(finishOutcome('/finish send-back Keep archived rows.')).toEqual({ decision: 'send_back', instructions: 'Keep archived rows.' });
  expect(() => finishOutcome('/finish send-back')).toThrow(/instructions/);
  expect(() => finishOutcome('looks good')).toThrow(/finish/);
});

it('keeps the reviewed commit waiting until the operator gives usable repair instructions', async () => {
  const callbacks = createCallbackClient();
  const candidate = { ticket: 'ONE', destination: 'main', commit: 'pinned', base: 'start', tree: 'checked' };
  const review = () => run(ctx => reviewTicketOutcome(candidate, 'Check passed', 'outcome', ctx), { callbacks });
  expect((await review()).outcome.status).toBe('paused');
  const [request] = await callbacks.listPending();
  const claim = await callbacks.claim(request!.requestId, 'owner');
  if (!claim.ok) throw Error('Expected a pending review');
  const submit = (instructions: string) => callbacks.submit(request!.requestId, claim.claimToken, 'owner', request!.digest, { decision: 'send_back', instructions });
  expect((await submit('   ')).ok).toBe(false);
  expect((await submit('Keep archived rows.')).ok).toBe(true);
  expect((await review()).outcome).toMatchObject({ summary: 'Keep archived rows.' });
});

it('reopens the saved review pane and can print the join command for an ordinary terminal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-session-'));
  const calls = join(root, 'calls');
  const pane = 'cafebabe-1234-4000-8000-123456789abc';
  try {
    await writeFile(join(root, 'cmux'), '#!/bin/sh\necho "$*" >> "$CMUX_TEST_LOG"\ncase "$*" in *new-split*) echo "OK ' + pane + '";; esac\n', { mode: 0o700 });
    vi.stubEnv('CMUX_TEST_LOG', calls);
    vi.stubEnv('CMUX_SURFACE_ID', 'parent');
    vi.stubEnv('PATH', root + ':' + process.env.PATH);
    const directory = join(root, 'ticket-one');
    expect(await openTicketSession('join-one', directory)).toContain('opened in ' + pane);
    expect(await openTicketSession('join-one', directory)).toContain('Reopened');
    expect(await openTicketSession('join-one', directory, 'terminal')).toContain('terminal:\njoin-one');
    const cwd = join(root, "quoted project's path");
    expect(await launchOwnerSession({ command: ['./factory', 'session', 'join', 'ONE-12', 'request; with spaces'], cwd,
      directory: join(root, 'ticket-two') })).toContain('opened in ' + pane);
    const log = await readFile(calls, 'utf8');
    expect(log.match(/new-split/g)).toHaveLength(2);
    expect(log).toContain("'./factory' 'session' 'join' 'ONE-12' 'request; with spaces'");
    expect(log).toContain("project'\\''s path'");
    expect(log).toContain('focus-panel --panel ' + pane);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it('reads one finish command for mixed project choices, including an edited multi-line brief',async()=>{
  const {finishPlan}=await import('../src/ticket-session.js');
  const expected={'1':{decision:'agree'},'2':{decision:'edit',title:'Date handling',brief:'Store UTC.\nKeep the original offset.'},'3':{decision:'reject'}};
  expect(finishPlan('1 agree; 2 edit Date handling | Store UTC.\nKeep the original offset.; 3 reject',3)).toEqual(expected);
  expect(finishPlan(JSON.stringify(expected),3)).toEqual(expected);
  expect(()=>finishPlan('1 agree; 1 reject',2)).toThrow();
  expect(()=>finishPlan('1 agree',2)).toThrow();
  expect(()=>finishPlan('1 edit Title',1)).toThrow();
});

it('reports early exit and genuinely missing live session as different states', async () => {
  const { ownerSessionState } = await import('../src/ticket-session.js');
  const root = await mkdtemp(join(tmpdir(), 'owner-session-state-'));
  try {
    const options = { command: ['./factory', 'riff-join', 'LAB-1'] as const, cwd: root, directory: root };
    const status = join(root, 'owner-session.json');
    await writeFile(status, JSON.stringify({ token: 'fixture', state: 'opening', at: Date.now() - 2_500 }));
    expect(await ownerSessionState(options)).toMatchObject({ state: 'launch-failed', command: expect.stringContaining("'riff-join' 'LAB-1'") });
    await writeFile(status, JSON.stringify({ token: 'fixture', state: 'open', pid: 2_147_483_647, at: Date.now() }));
    expect(await ownerSessionState(options)).toMatchObject({ state: 'crashed' });
    await writeFile(status, JSON.stringify({ token: 'fixture', state: 'unfinished', at: Date.now() }));
    expect(await ownerSessionState(options)).toMatchObject({ state: 'unfinished' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('keeps terminal state across queue readers and marks an unfinished window close', async () => {
  const { ownerSessionState } = await import('../src/ticket-session.js');
  const root = await mkdtemp(join(tmpdir(), 'owner-session-wrapper-'));
  const receipt = join(root, 'owner-session.json');
  const token = 'wrapper-test';
  const options = { command: ['./factory', 'riff-join', 'LAB-1'] as const, cwd: root, directory: root };
  await writeFile(receipt, JSON.stringify({ token, state: 'opening', at: Date.now() }));
  const wrapper = fileURLToPath(new URL('../assets/runtime/owner-session.mjs', import.meta.url));
  const child = spawn(process.execPath, [wrapper, receipt, token, process.execPath, '-e', 'setInterval(() => {}, 1000)'], { cwd: root, stdio: 'ignore' });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  try {
    await expect.poll(async () => (await ownerSessionState(options))?.state).toBe('open');
    expect(await ownerSessionState(options)).toMatchObject({ state: 'open' });
    child.kill('SIGHUP');
    await closed;
    expect(await ownerSessionState(options)).toMatchObject({ state: 'unfinished' });
  } finally { child.kill('SIGTERM'); await closed; await rm(root, { recursive: true, force: true }); }
});
