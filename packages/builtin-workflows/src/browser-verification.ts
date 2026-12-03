import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { workspaceTree, type JobContext } from '@obversa/runtime';
import { assertBudget } from '@obversa/runtime/workflow-support';
import type { BrowserProof } from './obligation-review.js';
import type { TicketCandidate } from './ticket-issue.js';

export type BrowserAction = { observation: string } & (
  | { action: 'click'; x: number; y: number }
  | { action: 'type' | 'open' | 'press'; value: string }
  | { action: 'wait' | 'verified' | 'defect' | 'unavailable' }
);
export interface BrowserSession {
  capture(): Promise<{ png: Uint8Array; pathname: string }>;
  act(action: BrowserAction): Promise<void>;
  close(): Promise<void>;
}
// Structural subset lets the host use its own installed Playwright.
interface Browser {
  newContext(options: { viewport: { width: number; height: number }; serviceWorkers: 'block' }): Promise<{
    route(pattern: string, handler: (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => Promise<void>): Promise<void>;
    routeWebSocket(pattern: string, handler: (socket: { close(): Promise<void> }) => Promise<void>): Promise<void>;
    newPage(): Promise<{
      goto(url: string, options: { waitUntil: 'domcontentloaded' }): Promise<{ status(): number } | null>;
      url(): string;
      screenshot(options: { type: 'png'; animations: 'disabled' }): Promise<Uint8Array>;
      mouse: { click(x: number, y: number): Promise<void> };
      keyboard: { press(key: string): Promise<void>; insertText(text: string): Promise<void> };
    }>;
    close(): Promise<void>;
  }>;
}

/** The host starts its application and browser. This session owns a fresh, local-only context. */
export async function playwrightBrowserSession(browser: Browser, baseURL: string, initialPath = '/'): Promise<BrowserSession> {
  const base = new URL(baseURL);
  if (!['http:', 'https:'].includes(base.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || base.username || base.password)
    throw Error('Browser verification requires a local fixture URL.');
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, serviceWorkers: 'block' });
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', socket => socket.close());
    const page = await context.newPage();
    async function open(path: string) {
      const url = new URL(path, base);
      if (!path.startsWith('/') || url.origin !== base.origin) throw Error('Navigation must stay on the local fixture origin.');
      const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' });
      if (!response || response.status() >= 400) throw Error('The local screen ' + url.pathname + ' returned ' + (response?.status() ?? 'no HTTP response') + '.');
    }
    await open(initialPath);
    return {
      async capture() {
        const url = new URL(page.url());
        if (url.origin !== base.origin) throw Error('The page left the local fixture.');
        return { pathname: url.pathname, png: await page.screenshot({ type: 'png', animations: 'disabled' }) };
      },
      async act(action) {
        switch (action.action) {
          case 'click':
            if (!Number.isInteger(action.x) || !Number.isInteger(action.y) || action.x < 0 || action.x >= 1000 || action.y < 0 || action.y >= 700)
              throw Error('Click lies outside the screenshot.');
            return page.mouse.click(action.x, action.y);
          case 'press':
            if (!['Enter', 'Escape', 'Tab', 'ArrowDown'].includes(action.value)) throw Error('Unsupported key.');
            return page.keyboard.press(action.value);
          case 'type':
            if (typeof action.value !== 'string' || action.value.length > 500) throw Error('Invalid fixture text.');
            return page.keyboard.insertText(action.value);
          case 'open': return open(action.value);
          case 'wait': await delay(500); return;
          default: throw Error('Expected an interaction.');
        }
      },
      close: () => context.close(),
    };
  } catch (error) { await context.close(); throw error; }
}

export interface BrowserScreen { name: string; /** Concrete URL paths which require interaction. */ paths: readonly string[] }
export interface BrowserVerificationOptions {
  records: string;
  brief: string;
  select(changedPaths: readonly string[], candidate: TicketCandidate, ctx: JobContext): readonly BrowserScreen[] | Promise<readonly BrowserScreen[]>;
  /** Start the isolated app and browser. The session's close must release both. Honor the supplied signal. */
  open(screen: BrowserScreen, candidate: TicketCandidate, ctx: JobContext): Promise<BrowserSession>;
  /** Pass the PNG itself to the reader. Providers report their engine usage through ctx. */
  inspect(input: { brief: string; screen: BrowserScreen; pathname: string; pending: readonly string[]; png: Uint8Array; observations: readonly string[] }, ctx: JobContext): Promise<BrowserAction>;
}

const git = promisify(execFile);
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function throwIfInterrupted(error: unknown, ctx: JobContext) {
  ctx.signal.throwIfAborted();
  if (error instanceof Error && 'code' in error && error.code === 'BUDGET') throw error;
}
export function browserVerificationFor(options: BrowserVerificationOptions) {
  async function screens(candidate: TicketCandidate, ctx: JobContext) {
    if (!oid.test(candidate.base) || !oid.test(candidate.tree)) throw Error('Browser verification requires Git object IDs.');
    const { stdout } = await git('git', ['diff', '--name-only', '-z', candidate.base, candidate.tree, '--'], { cwd: ctx.workspace.dir, signal: ctx.signal });
    return options.select(stdout.split('\0').filter(Boolean), candidate, ctx);
  }
  return {
    async affected(candidate: TicketCandidate, ctx: JobContext) { return (await screens(candidate, ctx)).length > 0; },
    async verify(candidate: TicketCandidate, ctx: JobContext): Promise<BrowserProof> {
      const { ticket, tree } = candidate;
      const sameTree = async () => {
        if (await workspaceTree({ cwd: ctx.workspace.dir, signal: ctx.signal, excludePaths: [...ctx.fingerprintExcludePaths ?? []] }) !== tree)
          throw Error('The worktree differs from the reviewed tree.');
      };
      try {
        if (!/^[\w-]+$/.test(ticket)) throw Error('Invalid ticket name.');
        const selected = await screens(candidate, ctx);
        if (!selected.length) throw Error('No screens were selected.');
        await sameTree();
        const issue = join(options.records, ticket), parent = join(issue, 'browser', tree);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        const dir = await mkdtemp(join(parent, 'run-'));
        const screenshots: string[] = [], observations: string[] = [], unavailable: string[] = [];
        let defect = false;
        for (const screen of selected) {
          let session: BrowserSession | undefined;
          try {
            const runCtx = { ...ctx, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(480_000)]) };
            session = await options.open(screen, candidate, runCtx);
            let acted = false;
            const pending = new Set(screen.paths);
            const notes: string[] = [];
            for (let turn = 0; ; turn++) {
              if (turn === 12) throw Error('Twelve browser turns ended without a verdict.');
              runCtx.signal.throwIfAborted();
              const { png, pathname } = await session.capture();
              const path = join(dir, String(screenshots.length + 1).padStart(3, '0') + '.png');
              await writeFile(path, png, { flag: 'wx', mode: 0o600 });
              screenshots.push(relative(issue, path));
              assertBudget(ctx);
              const action = await options.inspect({ brief: options.brief, screen, pathname, pending: [...pending], png, observations: [...notes] }, runCtx);
              runCtx.signal.throwIfAborted();
              if (!action?.observation?.trim()) throw Error('No screenshot observation was supplied.');
              await appendFile(join(dir, 'actions.jsonl'), JSON.stringify({ screen: screen.name, pathname, screenshot: relative(issue, path), sha256: createHash('sha256').update(png).digest('hex'), action }) + '\n', { mode: 0o600 });
              notes.push(action.action + ' — ' + action.observation);
              observations.push(screen.name + ': ' + notes.at(-1));
              if (action.action === 'unavailable') throw Error(action.observation);
              if (action.action === 'verified' || action.action === 'defect') {
                if (!acted) throw Error('The reader reported a result before any interaction.');
                if (action.action === 'verified' && pending.size) throw Error('Routes still need interaction: ' + [...pending].join(', '));
                if (action.action === 'defect') defect = true;
                break;
              }
              await session.act(action);
              if (['click', 'type', 'press'].includes(action.action)) { acted = true; pending.delete(pathname); }
            }
          } catch (error) { throwIfInterrupted(error, ctx); unavailable.push(screen.name + ': ' + String(error)); }
          finally { await session?.close(); }
        }
        await sameTree();
        const result: BrowserProof = unavailable.length && !defect ? { tree, status: 'unavailable', reason: unavailable.join('\n'), screenshots, observations } :
          { tree, status: defect ? 'defect' : 'verified', screenshots, observations: [...observations, ...unavailable] };
        await writeFile(join(dir, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
        return result;
      } catch (error) { throwIfInterrupted(error, ctx); return { tree, status: 'unavailable', reason: String(error) }; }
    },
  };
}
