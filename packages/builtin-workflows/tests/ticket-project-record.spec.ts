import { fork } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { withTicketProjectRecord } from '../src/ticket-project-record.js';

it('resumes a saved ticket after a killed worker and refuses a second live worker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'obversa-project-record-'));
  const source = new URL('../src/ticket-project-record.ts', import.meta.url).href;
  const childFile = join(directory, 'worker.mjs');
  await writeFile(childFile, `
    import { withTicketProjectRecord } from ${JSON.stringify(source)};
    await withTicketProjectRecord(process.argv[2], 'outer', async record => {
      await record.start({ id: 'one', brief: 'First' });
      process.send('saved');
      await new Promise(() => setInterval(() => {}, 1_000));
    });
  `);
  const child = fork(childFile, [directory], { execArgv: ['--import', import.meta.resolve('tsx')], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  try {
    await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => { throw Error('The first worker exited before saving'); }),
    ]);
    await expect(withTicketProjectRecord(directory, 'outer', async () => {})).rejects.toThrow(/already running/);
    const stopped = once(child, 'exit');
    child.kill('SIGKILL');
    await stopped;
    await withTicketProjectRecord(directory, 'outer', async record => {
      expect(record.pending.get('one')).toEqual({ id: 'one', brief: 'First' });
      await record.finish('one');
    });
    await withTicketProjectRecord(directory, 'outer', async record => {
      expect(record.pending.size).toBe(0);
      expect([...record.completed]).toEqual(['one']);
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps older single-ticket records when another ticket pauses and either is finished first', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'obversa-project-ledger-'));
  const pending = { id: 'first', brief: 'First ticket', declaration: 'original declaration' };
  try {
    await withTicketProjectRecord(directory, 'queue', async record => { await record.start(pending); });
    const [file] = await readdir(directory);
    await writeFile(join(directory, file!), JSON.stringify({ completed: ['delivered'], pending }));
    await withTicketProjectRecord(directory, 'queue', async record => {
      expect(record.pending.get('first')).toEqual(pending);
      await record.start({ id: 'second', brief: 'Second ticket' });
      await record.finish('second');
    });
    const saved = JSON.parse(await readFile(join(directory, file!), 'utf8'));
    expect(saved).toEqual({ completed: ['delivered', 'second'], unfinished: [pending] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps a landed issue and its plan review together until the review finishes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'project-handoff-'));
  const delivery = { id: 'A', title: 'First', outcome: 'Shipped', decisions: [], files: ['a.ts'] };
  const prompt = { path: './review.md', source: 'review', sha256: 'hash' };
  const plan = { declaration: 'd', cwd: directory, delivery, snapshot: { goal: 'Demo', description: '', issues: [] },
    planPrompt: prompt, agreePrompt: prompt };
  try {
    await withTicketProjectRecord(directory, 'project', async record => {
      await record.start({ id: 'A', brief: 'First' });
      await record.finish('A', delivery, plan);
    });
    await withTicketProjectRecord(directory, 'project', async record => {
      expect(record.deliveries).toEqual([delivery]);
      expect(record.plans.get('A')).toEqual(plan);
      await record.finishPlan('A');
    });
    await withTicketProjectRecord(directory, 'project', async record => {
      expect(record.plans.size).toBe(0);
      expect(record.deliveries).toEqual([delivery]);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
