import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { JobContext } from '@obversa/runtime';
import { expect, it } from 'vitest';
import { browserVerificationFor, playwrightBrowserSession, type BrowserAction, type BrowserSession } from '../src/browser-verification.js';

async function fixture(test: (root: string, candidate: Candidate, ctx: JobContext) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'browser-proof-'));
  const cwd = join(root, 'repo');
  try {
    await mkdir(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git('init', '-q');
    await writeFile(join(cwd, 'screen'), 'first');
    git('add', '.');
    const base = git('write-tree');
    await writeFile(join(cwd, 'screen'), 'second');
    git('add', '.');
    const tree = git('write-tree');
    await test(root, { ticket: 'TASK-1', base, tree, destination: 'main' }, {
      workspace: { dir: cwd }, signal: new AbortController().signal, path: [], log() {},
    } as unknown as JobContext);
  } finally { await rm(root, { recursive: true, force: true }); }
}
type Candidate = { ticket: string; tree: string; base: string; destination: string };

it('keeps the first screenshot when the reader claims success without interacting', async () => {
  await fixture(async (records, candidate, ctx) => {
    let closed = false;
    const session: BrowserSession = {
      capture: async () => ({ png: Buffer.from('frame'), pathname: '/' }),
      act: async () => { throw Error('unexpected'); },
      close: async () => { closed = true; },
    };
    const check = browserVerificationFor({
      records, brief: 'Use the button', select: () => [{ name: 'main', paths: ['/'] }],
      open: async () => session, inspect: async () => ({ action: 'verified', observation: 'It looks fine.' }),
    });
    expect(await check.affected(candidate, ctx)).toBe(true);
    const result = await check.verify(candidate, ctx);
    expect(result).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('interaction') });
    expect(result.screenshots).toHaveLength(1);
    expect(closed).toBe(true);
  });
});

const executablePath = process.env.OBVERSA_CHROMIUM ?? [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)('drives a real button, inspects both captured images and rejects remote navigation', async () => {
  if (!executablePath || !existsSync(executablePath)) throw Error('Install Chromium with playwright-core install chromium or set OBVERSA_CHROMIUM to the executable.');
  const browser = await chromium.launch({ executablePath, headless: true });
  const server = createServer((_req, res) => res.end('<button style="width:200px;height:100px" onclick="document.body.style.background=\'red\'">Change colour</button>'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Fixture did not bind');
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    const imageReader = await browser.newPage();
    await fixture(async (records, candidate, ctx) => {
      const images: Buffer[] = [];
      const check = browserVerificationFor({
        records, brief: 'Click Change colour.', select: () => [{ name: 'colour', paths: ['/'] }],
        open: () => playwrightBrowserSession(browser, origin),
        inspect: async ({ png }): Promise<BrowserAction> => {
          images.push(Buffer.from(png));
          const pixel = await imageReader.evaluate(async data => {
            const image = new Image();
            image.src = 'data:image/png;base64,' + data;
            await image.decode();
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d')!;
            context.drawImage(image, 0, 0);
            return Array.from(context.getImageData(250, 120, 1, 1).data);
          }, Buffer.from(png).toString('base64'));
          expect(pixel).toEqual(images.length === 1 ? [255, 255, 255, 255] : [255, 0, 0, 255]);
          return images.length === 1 ? { action: 'click', x: 40, y: 35, observation: 'Button displayed.' } :
            { action: 'verified', observation: 'The page changed colour.' };
        },
      });
      const result = await check.verify(candidate, ctx);
      expect(result.status).toBe('verified');
      expect(images[0]!.equals(images[1]!)).toBe(false);
      for (const [i, path] of result.screenshots!.entries())
        expect(await readFile(join(records, candidate.ticket, path))).toEqual(images[i]);
      const session = await playwrightBrowserSession(browser, origin);
      try { await expect(session.act({ action: 'open', value: '//example.invalid', observation: 'navigate' })).rejects.toThrow(/origin|local/); }
      finally { await session.close(); }
    });
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
}, 60_000); // a real browser start is slow on a cold machine

it('preserves the observed defect when another screen cannot start', async () => {
  await fixture(async (records, candidate, ctx) => {
    let interactions = 0;
    const check = browserVerificationFor({
      records, brief: 'Both screens should work.',
      select: changed => { expect(changed).toEqual(['screen']); return [{ name: 'working fixture', paths: ['/'] }, { name: 'offline fixture', paths: ['/'] }]; },
      open: async screen => {
        if (screen.name === 'offline fixture') throw Error('Fixture service unavailable');
        return { capture: async () => ({ pathname: '/', png: Buffer.from('frame') }), act: async () => { interactions++; }, close: async () => {} };
      },
      inspect: async () => interactions ? { action: 'defect', observation: 'The error is visible.' } : { action: 'press', value: 'Enter', observation: 'Submitted.' },
    });
    const result = await check.verify(candidate, ctx);
    expect(result).toMatchObject({ status: 'defect', observations: expect.arrayContaining(['working fixture: defect — The error is visible.', expect.stringContaining('Fixture service unavailable')]) });
    expect(result.screenshots).toHaveLength(2);
    await writeFile(join(ctx.workspace.dir, 'screen'), 'different tree');
    expect(await check.verify(candidate, ctx)).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('differs') });
    expect(interactions).toBe(1);
  });
});
