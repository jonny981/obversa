import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { createBriefSessions, type BriefFinish } from '../src/brief-session.js';
import { serveOwnerQueue } from '../src/owner-queue-server.js';
import { agreedChanges, type ProjectChange } from '../src/project-plan.js';

const executablePath = [process.env.OBVERSA_CHROMIUM, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find(path => path && existsSync(path));
const browserTest = it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED);

browserTest('reviews saved plan proposals individually and asks again only when one proposal changes', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'plan-browser-'));
  const proof = process.env.OBVERSA_PLAN_BROWSER_PROOF;
  if (proof) await mkdir(proof, { recursive: true });
  const artifactPath = join(cwd, 'plan.json');
  const proposals: ProjectChange[] = [
    { kind: 'revise', id: 'LAB-21', title: 'Export dates', brief: 'Show the local date.', reason: 'Date detail is missing.', evidence: 'Example reports have dates.' },
    { kind: 'new', title: 'Export labels', brief: 'Keep the source labels.', reason: 'Labels are customer-facing.', evidence: 'The finished export includes labels.' },
    { kind: 'drop', id: 'LAB-22', reason: 'The export already has a download step.', evidence: 'The delivered export includes a download action.' },
  ];
  let saved: BriefFinish | undefined;
  const sessions = createBriefSessions({
    directory: join(cwd, 'sessions'),
    async load(key) {
      if (key === 'plan') return { kind: 'plan', proposals, proposalDestination: 'the local project plan', proposalBefore: [{ title: 'Export dates', brief: 'Show the date.' }, null, null], proposalLabels: ['LAB-21 · Existing date display', null, 'LAB-22 · Add download action'], cwd, artifactPath, initialArtifact: JSON.stringify(proposals, null, 2),
        issueId: 'LAB-20', title: 'Export project plan', instructions: '', questions: [] };
    },
    async turn(_input, emit) {
      await writeFile(artifactPath, JSON.stringify(proposals.map((proposal, index) =>
        index === 0 ? { ...proposal, brief: 'Show the UTC date.' } : proposal), null, 2));
      emit({ type: 'text', text: 'The date proposal now says UTC.' });
    },
    async finish(input) { saved = input; },
  });
  const server = await serveOwnerQueue({
    list: async () => saved ? [] : [{ id: 'LAB-20', key: 'plan', kind: 'plan', status: 'waiting', title: 'Export project plan', questions: 3, since: new Date().toISOString() }],
    open: async () => { throw Error('Unexpected terminal launch'); }, planSession: sessions,
  }, { port: 0 });
  const browser = await chromium.launch({ executablePath });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected loopback address');
    const origin = 'http://127.0.0.1:' + address.port;
    const context = await browser.newContext({
      viewport: { width: 1200, height: 1250 },
      ...(proof && { recordVideo: { dir: cwd, size: { width: 1200, height: 1250 } } }),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const capture = async (name: string) => {
      if (!proof) return;
      await page.evaluate(async () => {
        await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})));
      });
      await page.screenshot({ path: join(proof, name + '.png') });
    };
    const themes = async (state: string) => {
      if (!proof) return;
      await page.locator('.brief-pages').evaluate(node => { node.scrollTop = 0; });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await capture(state + '-' + colorScheme);
      }
      await page.emulateMedia({ colorScheme: 'light' });
    };
    const choices = async () => (await (await sessions('plan'))?.snapshot())?.plan?.choices;
    await page.goto(origin);
    await page.getByRole('button', { name: 'Open Plan change for LAB-20' }).click();
    await page.waitForURL('**/session/plan');
    const cards = page.locator('#plan-proposals fieldset');
    await cards.nth(0).getByText(/Date detail is missing\./).waitFor();
    await cards.nth(2).getByText(/The delivered export includes a download action\./).waitFor();
    await cards.nth(0).getByRole('heading', { name: 'Revise LAB-21: Export dates', exact: true }).waitFor();
    await cards.nth(1).getByRole('heading', { name: 'New issue: Export labels', exact: true }).waitFor();
    await cards.nth(2).getByRole('heading', { name: 'Drop LAB-22: Add download action', exact: true }).waitFor();
    expect(await cards.count()).toBe(3);
    expect(await cards.getByText('Undecided', { exact: true }).count()).toBe(3);
    const revise = cards.nth(0);
    await revise.locator('del').filter({ hasText: 'Show the date.' }).waitFor();
    await revise.locator('ins').filter({ hasText: 'Show the local date.' }).waitFor();
    await themes('undecided');
    expect(await page.getByRole('button', { name: 'Agree and continue', exact: true }).isDisabled()).toBe(true);
    await cards.nth(0).getByRole('button', { name: 'Accept', exact: true }).click();
    await expect.poll(choices).toEqual({ '1': { decision: 'agree' } });
    await cards.nth(0).getByText('✓ Accepted', { exact: true }).waitFor();
    await cards.nth(1).getByText('Next', { exact: true }).waitFor();
    expect(await cards.getByText('Undecided', { exact: true }).count()).toBe(1);
    expect(await cards.nth(0).getByRole('button', { name: 'Accept', exact: true }).getAttribute('aria-pressed')).toBe('true');
    await cards.nth(2).getByRole('button', { name: 'Reject', exact: true }).click();
    await cards.nth(2).getByText('× Rejected', { exact: true }).waitFor();
    expect(await cards.getByText('Undecided', { exact: true }).count()).toBe(0);
    await themes('mixed');
    await cards.nth(0).getByRole('button', { name: 'Reject', exact: true }).click();
    await cards.nth(0).getByText('× Rejected', { exact: true }).waitFor();
    expect((await choices())?.['1']).toEqual({ decision: 'reject' });
    await cards.nth(0).getByRole('button', { name: 'Accept', exact: true }).click();
    await cards.nth(0).getByText('✓ Accepted', { exact: true }).waitFor();
    await cards.nth(1).getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Preserve export labels');
    await page.getByRole('textbox', { name: 'Brief', exact: true }).fill('Preserve the exact source labels.');
    await page.getByRole('button', { name: 'Save edit', exact: true }).click();
    await expect.poll(choices).toEqual({
      '1': { decision: 'agree' }, '2': { decision: 'edit', title: 'Preserve export labels', brief: 'Preserve the exact source labels.' }, '3': { decision: 'reject' },
    });
    await page.reload();
    await cards.nth(1).getByRole('heading', { name: 'New issue: Preserve export labels', exact: true }).waitFor();
    await cards.nth(1).getByText('✓ Edited and accepted', { exact: true }).waitFor();
    await cards.nth(2).getByText('× Rejected', { exact: true }).waitFor();
    await cards.nth(2).getByText(/LAB-22 stays as written/).waitFor();
    const selectedFill = (index: number) => cards.nth(index).locator('[aria-pressed="true"]').evaluate(button => getComputedStyle(button).backgroundColor);
    expect(await selectedFill(2)).not.toBe(await selectedFill(0));
    await themes('fully-decided');
    await cards.nth(1).getByText(/original/i).first().click();
    await cards.nth(1).getByText('Keep the source labels.', { exact: true }).waitFor();
    await capture('edited-original-open');
    expect(await page.getByRole('button', { name: 'Agree and continue', exact: true }).isEnabled()).toBe(true);
    await cards.nth(1).getByRole('button', { name: 'Edit', exact: true }).click();
    await cards.nth(1).getByLabel('Title', { exact: true }).fill('Discard this edit');
    await cards.nth(1).getByRole('button', { name: 'Cancel' }).click();
    expect((await choices())?.['2']).toEqual({decision:'edit',title:'Preserve export labels',brief:'Preserve the exact source labels.'});
    await page.getByRole('button', { name: 'Agree and continue', exact: true }).click();
    const confirmation = page.getByRole('dialog');
    const summary=page.getByText('2 accepted, 1 rejected. Agreeing creates 1 issue and rewords 1 in the local project plan.', { exact: true });
    expect(await summary.count()).toBe(2);
    expect(await confirmation.innerText()).not.toMatch(/[—–]/u);
    await confirmation.getByText(/LAB-22 stays as written/).waitFor();
    await confirmation.getByText(/reword LAB-21.*Export dates/i).waitFor();
    await confirmation.getByText(/create.*Preserve export labels/i).waitFor();
    expect(await confirmation.getByText(/close LAB-22|drop LAB-22/i).count()).toBe(0);
    await capture('exact-tracker-writes');
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture('exact-tracker-writes-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await confirmation.getByRole('button', { name: 'Keep talking' }).click();
    expect(saved).toBeUndefined();
    await capture('02-choices-after-reload');
    const input = page.getByRole('textbox', { name: 'Message' });
    await input.fill('Clarify that only the first proposal should use UTC.');
    await input.press('Enter');
    await cards.nth(0).getByText('Show the UTC date.', { exact: true }).waitFor();
    await expect.poll(choices).toEqual({
      '2': { decision: 'edit', title: 'Preserve export labels', brief: 'Preserve the exact source labels.' }, '3': { decision: 'reject' },
    });
    expect(await page.getByRole('button', { name: 'Agree and continue', exact: true }).isDisabled()).toBe(true);
    await capture('03-only-changed-proposal-needs-review');
    await cards.nth(0).getByRole('button', { name: 'Accept', exact: true }).click();
    await page.getByRole('button', { name: 'Agree and continue', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Agree and continue', exact: true }).click();
    await page.waitForURL(origin + '/');
    expect(saved?.planAnswers).toEqual({
      '1': { decision: 'edit', title: 'Export dates', brief: 'Show the UTC date.' },
      '2': { decision: 'edit', title: 'Preserve export labels', brief: 'Preserve the exact source labels.' },
      '3': { decision: 'reject' },
    });
    expect(agreedChanges(proposals, saved?.planAnswers).map(({ change }) => [change.kind, 'title' in change && change.title]))
      .toEqual([['revise', 'Export dates'], ['new', 'Preserve export labels']]);
    await page.locator('#brief-session').waitFor({ state: 'hidden' });
    await capture('04-return-to-queue');
    if (proof) await writeFile(join(proof, 'plan-decisions.json'), JSON.stringify(saved?.planAnswers, null, 2));
    const video = page.video();
    await context.close();
    if (proof && video) await video.saveAs(join(proof, 'plan-session.webm'));
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
