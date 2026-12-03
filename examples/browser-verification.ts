import { browserVerificationFor, playwrightBrowserSession, type BrowserAction } from '@obversa/builtin-workflows';
import { fnJob, run } from '@obversa/runtime';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The public runner works with a browser launched by the project's own driver.
type FixtureBrowser = Parameters<typeof playwrightBrowserSession>[0] & {
  close(): Promise<void>;
  newPage(): Promise<{ evaluate<T>(read: (encoded: string) => Promise<T>, encoded: string): Promise<T> }>;
};
const { chromium }: { chromium: { executablePath(): string; launch(options: { executablePath: string }): Promise<FixtureBrowser> } } =
  createRequire(import.meta.url)('playwright-core');
const executablePath = process.env.OBVERSA_CHROMIUM ?? [chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => existsSync(path));
if (!executablePath && process.env.OBVERSA_BROWSER_REQUIRED === '1') throw Error('Install Chromium with playwright-core install chromium or set OBVERSA_CHROMIUM.');
const records = await mkdtemp(join(tmpdir(), 'obversa-browser-example-'));
const cwd = join(records, 'checkout');
const server = createServer(async (_request, response) => response.end(await readFile(join(cwd, 'panel.html'))));
try {
  await mkdir(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(cwd, 'panel.html'), '<button>Previous colour</button>');
  git('add', 'panel.html');
  const base = git('write-tree');
  await writeFile(join(cwd, 'panel.html'), '<button autofocus onclick="document.body.style.background=\'red\'">Change colour</button>');
  git('add', 'panel.html');
  const tree = git('write-tree');
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Fixture has no port');
  const baseURL = 'http://127.0.0.1:' + address.port;
  const browser = executablePath ? await chromium.launch({ executablePath }) : undefined;
  try {
    const imageReader = await browser?.newPage();
    const verification = browserVerificationFor({
      records, brief: 'Activating the button turns the page red.',
      select: paths => paths.includes('panel.html') ? [{ name: 'colour panel', paths: ['/'] }] : [],
      open: async () => {
        if (!browser) throw Error('Chromium is missing from the fixture.');
        return playwrightBrowserSession(browser, baseURL);
      },
      async inspect({ png, observations }): Promise<BrowserAction> {
        // A visual reader receives these same PNG bytes. This fixture reads one known pixel.
        const red = await imageReader!.evaluate(async encoded => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + encoded;
          await image.decode();
          const context = document.createElement('canvas').getContext('2d')!;
          context.drawImage(image, 0, 0);
          return Array.from(context.getImageData(250, 120, 1, 1).data).join(',') === '255,0,0,255';
        }, Buffer.from(png).toString('base64'));
        if (!observations.length) return { action: 'press', value: 'Enter', observation: 'The page is ready.' };
        return red ? { action: 'verified', observation: 'The page turned red.' } : { action: 'defect', observation: 'The page stayed white.' };
      },
    });
    const candidate = { ticket: 'DEMO-1', base, tree, destination: 'main' };
    const result = await run(fnJob('Exercise the changed screen', async ctx => {
      assert.equal(await verification.affected(candidate, ctx), true);
      const proof = await verification.verify(candidate, ctx);
      assert.equal(proof.status, browser ? 'verified' : 'unavailable');
      if (browser) assert.equal(proof.screenshots?.length, 2);
      return { status: 'pass' };
    }), { cwd });
    assert.equal(result.outcome.status, 'pass', result.outcome.summary);
    console.log(JSON.stringify({ status: browser ? 'verified' : 'unavailable' }));
  } finally { await browser?.close(); }
} finally {
  server.close();
  await rm(records, { recursive: true, force: true });
}
