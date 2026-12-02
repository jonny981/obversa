import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface Ticket {
  id: string; brief: string; declaration?: string;
  decisionOutputs?: Readonly<Record<string, Readonly<Record<string, string | number | boolean | null>>>>;
}
export interface TicketProjectRecord {
  readonly completed: ReadonlySet<string>;
  readonly pending: ReadonlyMap<string, Ticket>;
  start(ticket: Ticket): Promise<void>;
  finish(id: string): Promise<void>;
}

async function read(path: string): Promise<string | undefined> {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error('Invalid project worker PID');
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return false;
  }
}

// A dead worker leaves its slot behind. Contenders use the same next slot and never unlink a successor's lock.
async function claim(prefix: string) {
  const token = randomUUID();
  const temporary = prefix + '.' + token;
  await writeFile(temporary, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
  let slot = prefix + '.lock';
  try {
    for (;;) {
      try { await link(temporary, slot); return slot; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const owner = await read(slot);
      if (owner === undefined) continue;
      const { pid, token: previous } = JSON.parse(owner);
      if (typeof previous !== 'string' || !/^[0-9a-f-]{36}$/i.test(previous)) throw Error('Invalid project worker record');
      const successor = prefix + '.lock-' + previous;
      if (await read(successor + '.abandoned') === undefined) {
        if (alive(pid)) throw Error('The project is already running (PID ' + pid + ')');
        if (await read(slot) !== owner) continue;
        // Remember the observed exit even if the OS later gives the PID to another process.
        await writeFile(successor + '.abandoned', '', { mode: 0o600 });
      }
      slot = successor;
    }
  } finally { await rm(temporary); }
}

export async function withTicketProjectRecord<T>(
  directory: string, key: string, work: (record: TicketProjectRecord) => Promise<T>,
): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const prefix = join(directory, 'project-' + createHash('sha256').update(key).digest('hex'));
  const slot = await claim(prefix);
  const path = prefix + '.json';
  const temporary = prefix + '.' + randomUUID() + '.tmp';
  try {
    const saved = await read(path);
    const state = saved === undefined ? { completed: [] } : JSON.parse(saved);
    // Older ledgers could hold only one unfinished ticket.
    const unfinished: Ticket[] = state.unfinished ?? (state.pending === undefined ? [] : [state.pending]);
    if (!Array.isArray(state.completed) || !state.completed.every((id: unknown) => typeof id === 'string') ||
        !Array.isArray(unfinished) || !unfinished.every(ticket => ticket && typeof ticket.id === 'string' &&
          typeof ticket.brief === 'string' && (ticket.declaration === undefined || typeof ticket.declaration === 'string'))) {
      throw Error('Invalid project record in ' + path);
    }
    const completed = new Set<string>(state.completed);
    const pending = new Map(unfinished.map(ticket => [ticket.id, ticket]));
    const save = async () => {
      await writeFile(temporary, JSON.stringify({ completed: [...completed], unfinished: [...pending.values()] }) + '\n', { mode: 0o600 });
      await rename(temporary, path);
    };
    return await work({
      completed, pending,
      async start(ticket) {
        if (pending.has(ticket.id) || completed.has(ticket.id)) throw Error('The ticket cannot be started twice');
        pending.set(ticket.id, { ...ticket });
        await save();
      },
      async finish(id) {
        if (!pending.delete(id)) throw Error('The completed ticket must match the pending ticket');
        completed.add(id);
        await save();
      },
    });
  } finally {
    try { await rm(temporary, { force: true }); } finally { await rm(slot); }
  }
}
