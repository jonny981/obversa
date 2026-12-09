import { open } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface RunHistoryOptions {
  readonly build?: { readonly label: string; readonly node: string };
  readonly outcome?: { readonly node: string; readonly requestKind: string };
  readonly finished?: string;
}

interface DailyUsage { tokens: number; incomplete: boolean }

/** Dates come from recorded events. Spent counts uncached input and output tokens. */
export interface RunHistory {
  readonly startedAt?: string;
  readonly outcomeAt?: string;
  readonly finishedAt?: string;
  readonly builds: readonly string[];
  readonly spent: number;
  readonly daily: Readonly<Record<string, Readonly<DailyUsage>>>;
}

type History = { startedAt?: string; outcomeAt?: string; finishedAt?: string; builds: string[]; spent: number; daily: Record<string, DailyUsage> };
interface RecordState {
  readonly dev: number;
  readonly ino: number;
  size: number;
  time: number;
  result: RunHistory;
  tail: Buffer;
}
interface HistoryEvent {
  ts?: number;
  kind?: string;
  label?: string;
  path?: unknown;
  node?: string;
  phase?: string;
  outcome?: { status?: string; data?: { input?: { kind?: string } } };
  usage?: { kind?: string; inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number };
}

const states = new Map<string, RecordState>();
const reading = new Map<string, Promise<RunHistory>>();
const tokenCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function fold(result: History, event: HistoryEvent, selects: RunHistoryOptions) {
  const date = new Date(event.ts ?? NaN);
  if (!Number.isFinite(date.getTime())) return;
  if (event.kind === 'run:start') result.startedAt ??= date.toISOString();
  if (event.kind === 'job:start' && selects.build && event.label === selects.build.label
    && Array.isArray(event.path) && event.path.at(-1) === selects.build.node) result.builds.push(date.toISOString());
  if (event.kind === 'dag:node' && event.phase === 'done') {
    if (selects.outcome && event.node === selects.outcome.node && event.outcome?.data?.input?.kind === selects.outcome.requestKind)
      result.outcomeAt ??= date.toISOString();
    if (selects.finished && event.node === selects.finished && event.outcome?.status === 'pass') result.finishedAt ??= date.toISOString();
  }
  if (event.kind !== 'engine:usage') return;
  const key = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const day = result.daily[key] ??= { tokens: 0, incomplete: false };
  const usage = event.usage;
  const cached = usage?.cacheReadInputTokens === undefined ? 0 : usage.cacheReadInputTokens;
  if (usage?.kind !== 'reported' || !tokenCount(usage.inputTokens) || !tokenCount(usage.outputTokens) || !tokenCount(cached)) {
    day.incomplete = true;
    return;
  }
  const tokens = Math.max(0, usage.inputTokens - cached) + usage.outputTokens;
  result.spent += tokens;
  day.tokens += tokens;
}

/** Read JSON lines from an append-only run record without sharing a mutable snapshot across callers.
 * An unfinished final line is read on the next call after a newline arrives. Damaged complete lines throw. */
export function readRunHistory(path: string, options: RunHistoryOptions = {}): Promise<RunHistory> {
  path = resolve(path);
  const key = JSON.stringify([path, options.build?.label, options.build?.node, options.outcome?.node, options.outcome?.requestKind, options.finished]);
  const pending = reading.get(key);
  if (pending) return pending;
  const next = readHistory(path, key, options).finally(() => reading.delete(key));
  reading.set(key, next);
  return next;
}

async function readHistory(path: string, key: string, options: RunHistoryOptions): Promise<RunHistory> {
  const file = await open(path);
  try {
    const info = await file.stat();
    let saved = states.get(key);
    if (!saved || saved.ino !== info.ino || saved.dev !== info.dev || info.size < saved.size ||
      (info.size === saved.size && info.mtimeMs !== saved.time)) {
      saved = { dev: info.dev, ino: info.ino, size: 0, time: info.mtimeMs, result: { builds: [], spent: 0, daily: {} }, tail: Buffer.alloc(0) };
    }
    states.delete(key);
    states.set(key, saved);
    if (states.size > 128) states.delete(states.keys().next().value!);
    if (info.size === saved.size) return saved.result;
    const { result: previous } = saved;
    const result: History = { ...previous, builds: [...previous.builds],
      daily: Object.fromEntries(Object.entries(previous.daily).map(([date, usage]) => [date, { ...usage }])) };
    let tail = saved.tail;
    for await (const chunk of file.createReadStream({ start: saved.size, end: info.size - 1, autoClose: false })) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk as Buffer;
      let start = 0;
      for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
        const line = data.toString('utf8', start, end);
        start = end + 1;
        if (line.trim()) fold(result, JSON.parse(line) as HistoryEvent, options);
      }
      tail = data.subarray(start);
    }
    saved.tail = Buffer.from(tail);
    saved.size = info.size;
    saved.time = info.mtimeMs;
    saved.result = Object.freeze({ ...result, builds: Object.freeze(result.builds),
      daily: Object.freeze(Object.fromEntries(Object.entries(result.daily).map(([date, usage]) => [date, Object.freeze(usage)]))) });
    return saved.result;
  } catch (error) {
    states.delete(key);
    throw error;
  } finally {
    await file.close();
  }
}
