import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

export interface OwnerStopReceipt {
  at: number;
  state: 'scheduled' | 'stopping' | 'stopped' | 'failed';
  reason?: string;
}

/** The host owns the target, verifies the worker and rechecks landing before interrupting it.
 * A host recovering a 'stopping' receipt must also handle a worker that already stopped. */
export function createOwnerStopController<T>(options: {
  file(target: T): string;
  canStop(target: T): Promise<boolean>;
  stop(target: T): Promise<'stopped' | 'finished'>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pending = new Map<string, Promise<unknown>>();

  async function read(target: T): Promise<OwnerStopReceipt | undefined> {
    try { return JSON.parse(await readFile(options.file(target), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async function save(target: T, value: OwnerStopReceipt) {
    const file = options.file(target), temp = file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(value) + '\n', { mode: 0o600 });
    await rename(temp, file);
  }

  async function serial<R>(target: T, work: () => Promise<R>) {
    const key = options.file(target);
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    pending.set(key, next);
    try { return await next; }
    finally { if (pending.get(key) === next) pending.delete(key); }
  }

  function wake(target: T, at: number) {
    const file = options.file(target);
    if (timers.has(file)) return;
    const timer = setTimeout(() => {
      timers.delete(file);
      void recover([target]).catch(error => console.error('Could not finish the scheduled stop', error));
    }, Math.max(0, at - now()));
    timer.unref();
    timers.set(file, timer);
  }

  async function recover(targets: readonly T[]) {
    for (const target of targets) await serial(target, async () => {
      const stop = await read(target);
      if (!stop || stop.state === 'stopped' || stop.state === 'failed') return;
      if (stop.state === 'scheduled' && now() < stop.at) { wake(target, stop.at); return; }
      try {
        if (stop.state === 'scheduled') await save(target, { ...stop, state: 'stopping' });
        const result = await options.stop(target);
        if (result === 'finished') await rm(options.file(target), { force: true });
        else await save(target, { ...stop, state: 'stopped' });
      } catch (error) {
        await save(target, { ...stop, state: 'failed', reason: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  return {
    read, recover,
    schedule: (target: T) => serial(target, async () => {
      if (!await options.canStop(target)) throw Error('This issue already finished.');
      const previous = await read(target);
      if (previous?.state === 'stopping' || previous?.state === 'stopped') throw Error('This issue is already stopped or stopping.');
      if (previous?.state === 'scheduled') { wake(target, previous.at); return previous; }
      const stop: OwnerStopReceipt = { at: now() + 10_000, state: 'scheduled' };
      await save(target, stop);
      wake(target, stop.at);
      return stop;
    }),
    undo: (target: T) => serial(target, async () => {
      const stop = await read(target);
      if (stop?.state !== 'scheduled' || now() >= stop.at) throw Error('The Undo period has ended.');
      const file = options.file(target);
      clearTimeout(timers.get(file)); timers.delete(file);
      await rm(file);
    }),
    restart: (target: T, start: () => Promise<void>) => serial(target, async () => {
      if ((await read(target))?.state === 'scheduled') throw Error('Undo the pending stop first.');
      await start();
    }),
    close() { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); },
  };
}
