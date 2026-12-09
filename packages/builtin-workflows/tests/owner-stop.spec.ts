import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createOwnerStopController } from '../src/index.js';

it('keeps one undo deadline across a restart and runs the host stop once it expires', async () => {
  const root = await mkdtemp(join(tmpdir(), 'owner-stop-'));
  const file = join(root, 'decision.json');
  let now = 1_000, calls = 0;
  const make = () => createOwnerStopController<string>({
    file: () => file, now: () => now, canStop: async () => true,
    stop: async () => { calls++; return 'stopped'; },
  });
  const first = make(), second = make();
  try {
    const saved = await first.schedule('issue');
    expect(saved).toEqual({ state: 'scheduled', at: 11_000 });
    now += 500;
    expect(await first.schedule('issue')).toEqual(saved);
    first.close();
    await second.recover(['issue']);
    expect(calls).toBe(0);
    await second.undo('issue');
    expect(await second.read('issue')).toBeUndefined();
    const next = await second.schedule('issue');
    now = next.at;
    await expect(second.undo('issue')).rejects.toThrow('Undo period');
    await Promise.all([second.recover(['issue']), second.recover(['issue'])]);
    expect(calls).toBe(1);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ state: 'stopped', at: next.at });
  } finally { first.close(); second.close(); await rm(root, { recursive: true, force: true }); }
});

it('recovers existing stopping records and records a host refusal without retrying', async () => {
  const root = await mkdtemp(join(tmpdir(), 'owner-stop-'));
  const file = join(root, 'stop.json');
  let calls = 0;
  const controller = createOwnerStopController<string>({
    file: () => file, canStop: async () => false,
    stop: async () => { calls++; throw Error('The worker identity has changed.'); },
  });
  try {
    await expect(controller.schedule('issue')).rejects.toThrow('already finished');
    await writeFile(file, JSON.stringify({ state: 'stopping', at: 1200 }));
    await controller.recover(['issue']);
    expect(await controller.read('issue')).toEqual({
      state: 'failed', at: 1200, reason: 'The worker identity has changed.',
    });
    await controller.recover(['issue']);
    expect(calls).toBe(1);
  } finally { controller.close(); await rm(root, { recursive: true, force: true }); }
});
