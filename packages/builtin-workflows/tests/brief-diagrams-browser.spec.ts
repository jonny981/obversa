import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { createBriefSessions } from '../src/brief-session.js';
import { serveOwnerQueue } from '../src/owner-queue-server.js';

const executablePath = [process.env.OBVERSA_CHROMIUM, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find(path => path && existsSync(path));
const browserTest = it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED);

const originTrap = 'https://example.invalid/diagram';
const initialFlowchart = 'flowchart LR\n  Request --> Queue\n  click Request "' + originTrap + '"';
const editedFlowchart = 'flowchart LR\n  Request --> Review --> Queue --> Build --> Verify --> Approve --> Export';
const viewerEdit = editedFlowchart.replace(' --> Export', ' --> Deliver');
const brokenFlowchart = 'flowchart LR\n  Request --> [';
const sequence = 'sequenceDiagram\n  participant Customer\n  participant Service\n  Customer->>Service: Request an export';
const architecture = 'architecture-beta\n  group internal(cloud)[Internal]\n  service cache(database)[Cache] in internal\n  service api(server)[API] in internal\n  api:R -- L:cache';

function brief(flowchart: string) {
  return '# Export request\n\nThe workflow uses these three views.\n\n' + [
    ['Request flow', flowchart], ['Customer request', sequence], ['Export services', architecture],
  ].map(([heading, chart]) => '## ' + heading + '\n\n```mermaid\n' + chart + '\n```\n').join('\n');
}

browserTest('renders three diagram types, recovers after an edit, and agrees to the exact Markdown', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'brief-diagrams-'));
  const artifactPath = join(cwd, 'brief.md');
  const agreement = join(cwd, 'agreed.md');
  const proof = process.env.OBVERSA_BRIEF_DIAGRAM_PROOF;
  if (proof) await mkdir(proof, { recursive: true });
  await writeFile(artifactPath, brief(initialFlowchart));
  const sessions = createBriefSessions({
    directory: join(cwd, 'sessions'),
    async load(key) {
      if (key === 'diagrams') return { cwd, artifactPath, issueId: 'LAB-19', title: 'Export request', instructions: '', questions: [] };
    },
    async turn({ text }, emit) {
      await writeFile(artifactPath, brief(text === 'Make an invalid edit' ? brokenFlowchart : text === 'Update the final node while the viewer is open' ? viewerEdit : editedFlowchart));
      emit({ type: 'text', text: 'The draft diagram has been updated.' });
    },
    async finish({ artifact }) { await writeFile(agreement, artifact); },
  });
  const server = await serveOwnerQueue({
    list: async () => [{ id: 'LAB-19', key: 'diagrams', kind: 'brief', status: 'waiting', title: 'Export request', questions: 0, since: new Date().toISOString() }],
    open: async () => { throw Error('Unexpected terminal launch'); }, briefSession: sessions,
  }, { port: 0 });
  const browser = await chromium.launch({ executablePath });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected loopback address');
    const origin = 'http://127.0.0.1:' + address.port;
    const context = await browser.newContext({
      viewport: { width: 1100, height: 800 },
      ...(proof && { recordVideo: { dir: cwd, size: { width: 1100, height: 800 } } }),
    });
    const external: string[] = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      if (new URL(url).origin === origin) return route.continue();
      external.push(url);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const paper = page.locator('#brief-document');
    const frames = paper.locator('iframe.diagram');
    const rendered = (index: number) => frames.nth(index).contentFrame().locator('#diagram > svg');
    const capture = async (name: string) => {
      if (proof) await page.screenshot({ path: join(proof, name + '.png') });
    };
    await page.goto(origin);
    await page.getByRole('button', { name: 'Open Brief for LAB-19' }).click();
    await expect.poll(() => frames.count()).toBe(3);
    for (const [index, label] of ['Queue', 'Customer', 'Cache'].entries()) {
      await rendered(index).filter({ hasText: label }).waitFor().catch(async error => {
        throw Error('Expected diagram containing ' + label + '. ' + await paper.innerText(), { cause: error });
      });
      expect(await frames.nth(index).getAttribute('title')).toBe('Mermaid diagram');
      expect(await frames.nth(index).getAttribute('sandbox')).toBe('allow-scripts');
    }
    expect(await rendered(0).locator('a[href],a[xlink\\:href]').count()).toBe(0);
    expect(await page.getByText('0 of 0 settled', { exact: true }).isVisible()).toBe(false);
    const colour = () => rendered(0).locator('.node rect').first().evaluate(node => getComputedStyle(node).fill);
    const lightColour = await colour();
    const expand = paper.locator('figure').first().getByRole('button', { name: 'Expand diagram' });
    const viewer = page.getByRole('dialog', { name: 'Expanded diagram' });
    await expand.click();
    await viewer.waitFor();
    await expect.poll(() => viewer.getByRole('button', { name: 'Close', exact: true }).evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await expect.poll(() => expand.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    const source = paper.locator('figure').first();
    await source.getByText('Diagram source', { exact: true }).focus();
    await page.keyboard.press('Enter');
    expect(await source.locator('details').getAttribute('open')).not.toBeNull();
    expect(await source.locator('code').textContent()).toBe(initialFlowchart);
    await page.keyboard.press('Enter');
    await capture('01-flowchart');
    const input = page.getByRole('textbox', { name: 'Message' });
    const send = async (text: string) => { await input.fill(text); await input.press('Enter'); };
    await send('Make an invalid edit');
    await paper.locator('.diagram-error').first().filter({ hasText: /\S/ }).waitFor();
    expect(await paper.locator('figure').first().locator('details').getAttribute('open')).not.toBeNull();
    await rendered(1).filter({ hasText: 'Customer' }).waitFor();
    await capture('02-syntax-error');
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 320, height: 740 });
    await page.getByRole('tab', { name: 'Conversation' }).click();
    await send('Add review before placing a request on the queue');
    await page.getByText('The draft diagram has been updated.', { exact: true }).last().waitFor();
    await page.getByRole('tab', { name: 'Brief' }).click();
    await rendered(0).filter({ hasText: 'Review' }).waitFor();
    await expect.poll(() => frames.count()).toBe(3);
    await capture('03-edited-flowchart');
    const mobile = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }));
    expect(mobile.page).toBe(mobile.viewport);
    for (const index of [0, 1, 2]) {
      await expect.poll(() => rendered(index).evaluate(svg => window.getComputedStyle(svg.ownerDocument.documentElement).colorScheme)).toBe('dark');
    }
    await expect.poll(colour).not.toBe(lightColour);
    const inlineScroll = paper.locator('figure').first().locator('.diagram-scroll');
    const inlineOverflow = await inlineScroll.evaluate(node => ({ width: node.clientWidth, chart: node.scrollWidth }));
    expect(inlineOverflow.chart).toBeGreaterThan(inlineOverflow.width);
    await inlineScroll.evaluate(node => { node.scrollLeft = 45; });
    expect(await inlineScroll.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    await expand.focus();
    await page.keyboard.press('Enter');
    await viewer.waitFor();
    await expect.poll(() => viewer.locator('iframe').evaluate(node => getComputedStyle(node).opacity)).toBe('1');
    const zoom = viewer.getByRole('button', { name: 'Zoom in' });
    await zoom.click();
    await viewer.getByText('125%', { exact: true }).waitFor();
    const canvas = viewer.locator('.diagram-canvas');
    await expect.poll(() => canvas.evaluate(node => node.scrollWidth - node.clientWidth)).toBeGreaterThan(50);
    const bounds = await canvas.boundingBox();
    if (!bounds) throw Error('Expected diagram canvas');
    await page.mouse.move(bounds.x + bounds.width * .75, bounds.y + 45);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width * .25, bounds.y + 45, { steps: 5 });
    await page.mouse.up();
    expect(await canvas.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
    await capture('06-expanded-zoomed-and-panned');
    const second = await context.newPage();
    await second.goto(page.url());
    const secondInput = second.getByRole('textbox', { name: 'Message' });
    await secondInput.fill('Update the final node while the viewer is open');
    await secondInput.press('Enter');
    await viewer.locator('iframe').contentFrame().locator('#diagram > svg').filter({ hasText: 'Deliver' }).waitFor();
    await viewer.getByText('125%', { exact: true }).waitFor();
    await second.close();
    await page.setViewportSize({ width: 1100, height: 800 });
    await canvas.evaluate(node => { node.scrollLeft = node.scrollWidth; });
    await capture('07-expanded-live-edit');
    await page.setViewportSize({ width: 320, height: 740 });
    await expand.waitFor();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await expect.poll(() => expand.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await page.getByRole('heading', { name: 'Customer request' }).scrollIntoViewIfNeeded();
    await capture('04-sequence-phone-dark');
    await frames.nth(2).scrollIntoViewIfNeeded();
    await capture('05-architecture-phone-dark');
    const axeSource = process.env.OBVERSA_AXE_SOURCE;
    let axe: { passes: number; violations: unknown[] } | undefined;
    if (axeSource) {
      await page.evaluate(await readFile(axeSource, 'utf8'));
      axe = await page.evaluate('axe.run(document,{runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","best-practice"]}}).then(r=>({passes:r.passes.length,violations:r.violations.map(v=>({id:v.id,nodes:v.nodes.map(n=>n.target)}))}))');
      expect(axe?.violations).toEqual([]);
    }
    await page.getByRole('button', { name: 'Agree and continue', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Agree and continue' }).click();
    await page.waitForURL(origin + '/');
    const saved = await readFile(agreement, 'utf8');
    expect(saved).toBe(brief(viewerEdit));
    expect(external).toEqual([]);
    if (proof) await writeFile(join(proof, 'browser-check.json'), JSON.stringify({ external, mobile, inlineOverflow, axe, saved }, null, 2));
    const video = page.video();
    await context.close();
    if (proof && video) await video.saveAs(join(proof, 'diagram-session.webm'));
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
