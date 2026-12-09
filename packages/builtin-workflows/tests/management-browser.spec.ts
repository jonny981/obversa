import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { createConversationSettings } from '../src/conversation-settings.js';
import { createBriefSessions } from '../src/brief-session.js';
import { createManagementSession } from '../src/management-session.js';
import { serveOwnerQueue } from '../src/owner-queue-server.js';

const executablePath = [process.env.OBVERSA_CHROMIUM, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find(path => path && existsSync(path));
const browserTest = it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED);

browserTest('opens and resizes management without obscuring the queue, and returns to the queue on a phone', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'management-layout-'));
  const browser = await chromium.launch({ executablePath });
  const management = createManagementSession({ directory: cwd, instructions: '', read: async () => ({ sources: [] }), turn: async () => {} });
  const server = await serveOwnerQueue({
    list: async () => [{ id: 'LAB-401', key: 'lab-401', kind: 'brief', status: 'waiting', title: 'Confirm the export format', questions: 1, since: new Date().toISOString() }],
    open: async () => { throw Error('A layout check must not open a terminal'); }, management: async () => management,
  }, { port: 0 });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a local port');
    const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
    page.setDefaultTimeout(8000);
    await page.goto('http://127.0.0.1:' + address.port);
    const toggle = page.getByRole('button', { name: 'Management', exact: true });
    const pane = page.getByRole('complementary', { name: 'Factory management' });
    const queue = page.getByRole('heading', { name: /Waiting for you/ });
    await queue.waitFor();
    await toggle.click();
    await pane.waitFor();
    expect(await toggle.getAttribute('aria-expanded')).toBe('true');
    const desktop = async () => {
      const left = await pane.boundingBox(), right = await queue.boundingBox();
      if (!left || !right) throw Error('Expected both management and queue to be visible');
      expect(left.x + left.width).toBeLessThanOrEqual(right.x);
      return left.width;
    };
    const originalWidth = await desktop();
    const divider = page.getByRole('separator', { name: /management/i });
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(desktop).toBeGreaterThan(originalWidth);
    const afterKeyboard = await desktop();
    const split = await divider.boundingBox();
    if (!split) throw Error('Expected divider');
    await page.mouse.move(split.x + split.width / 2, split.y + 70);
    await page.mouse.down();
    await page.mouse.move(split.x + 55, split.y + 70, { steps: 4 });
    await page.mouse.up();
    await expect.poll(desktop).toBeGreaterThan(afterKeyboard);
    const savedWidth = await desktop();
    await page.reload();
    await pane.waitFor();
    expect(await desktop()).toBe(savedWidth);
    await toggle.click();
    await pane.waitFor({ state: 'hidden' });
    expect(await toggle.getAttribute('aria-expanded')).toBe('false');
    await page.keyboard.press('m');
    await pane.waitFor();
    await page.setViewportSize({ width: 360, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    expect(await queue.isVisible()).toBe(false);
    await page.keyboard.press('Escape');
    await pane.waitFor({ state: 'hidden' });
    await queue.waitFor();
    expect(await queue.getAttribute('id')).toBe('waiting-heading');
    expect(await toggle.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    await toggle.click();
    await pane.getByRole('button', { name: 'What needs me?', exact: true }).click();
    await pane.locator('#management-messages').getByText('What needs me?', { exact: true }).waitFor();
    await pane.getByRole('button', { name: 'Close management' }).click();
    await pane.waitFor({ state: 'hidden' });
    await page.reload();
    expect(await pane.isVisible()).toBe(false);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}, 35_000);

browserTest('streams and restores management chat, follows verified records, and confirms only a current harmless suggestion', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'management-browser-'));
  const proof = process.env.OBVERSA_MANAGEMENT_BROWSER_PROOF;
  if (proof) await mkdir(proof, { recursive: true });
  const artifactPath = join(cwd, 'brief.md');
  const brief = createBriefSessions({
    directory: join(cwd, 'brief'), async load(key) {
      if (key === 'lab-401') return { cwd, artifactPath, issueId: 'LAB-401', title: 'Confirm the export format',
        initialArtifact: '# Export format\n\nKeep the source labels.', instructions: '', questions: [] };
    },
    turn: async () => { throw Error('The named brief should only be opened'); },
    finish: async () => { throw Error('The named brief should never be decided by management'); },
  });
  let record = 'LAB-401 is waiting for a brief.';
  let sessionAvailable = true;
  const sessions: { sessionId: string; resume: boolean }[] = [];
  let release: () => void = () => {};
  const remainder = new Promise<void>(resolve => { release = resolve; });
  const binding = () => {
    const management = createManagementSession({
      directory: join(cwd, 'management'), instructions: 'Explain the factory from these fixture records.',
      read: async () => ({ sources: [{ id: 'lab-401', title: 'LAB-401 factory record', text: record, ...(sessionAvailable && { sessionKey: 'lab-401' }) }] }),
      async turn(input, emit) {
        sessions.push({ sessionId: input.sessionId, resume: input.resume });
        emit({ type: 'started' });
        if (sessions.length === 1) {
          emit({ type: 'text', text: 'The export format needs a **brief**.' });
          await remainder;
        }
        emit({ type: 'text', text: '\n\n- Keep the `source labels`. [record:lab-401]\n- Ask who will approve them.\n[[propose:pin:lab-401]]\n[[propose:stop:lab-401]]\n[[open-session:lab-401]]' });
      },
    });
    return {
      list: async () => [{ id: 'LAB-401', key: 'lab-401', kind: 'brief' as const, status: 'waiting' as const,
        title: 'Confirm the export format', questions: 1, since: new Date().toISOString() }],
      open: async () => { throw Error('Unexpected terminal launch'); },
      briefSession: brief, management: async () => management,
    };
  };
  let server = await serveOwnerQueue(binding(), { port: 0 });
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  };
  const browser = await chromium.launch({ executablePath });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a local port');
    const origin = 'http://127.0.0.1:' + address.port;
    const context = await browser.newContext({
      viewport: { width: 1250, height: 900 },
      ...(proof && { recordVideo: { dir: cwd, size: { width: 1250, height: 900 } } }),
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const capture = async (name: string) => { if (proof) await page.screenshot({ path: join(proof, name + '.png') }); };
    const state = async () => (await page.request.get(origin + '/api/management')).json();
    const send = async (message: string) => {
      const input = page.getByRole('textbox', { name: 'Message' });
      await input.fill(message);
      await expect.poll(()=>page.locator('#management-send').isEnabled(),{timeout:8000}).toBe(true);
      await input.press('Enter');
    };
    await page.goto(origin);
    await page.getByRole('button', { name: 'Management', exact: true }).click();
    const pane = page.getByRole('complementary', { name: 'Factory management' });
    await send('What is waiting, and why?');
    await pane.getByText('The export format needs a brief.', { exact: true }).waitFor();
    await pane.locator('#management-messages p strong').getByText('brief', { exact: true }).waitFor();
    await capture('01-streaming-beside-queue');
    await page.reload();
    await pane.getByText('The export format needs a brief.', { exact: true }).waitFor();
    expect((await state()).status).toBe('working');
    release();
    await expect.poll(async () => (await state()).status).toBe('idle');
    await close();
    server = await serveOwnerQueue(binding(), { port: address.port });
    await page.reload();
    await pane.getByText('What is waiting, and why?', { exact: true }).waitFor();
    await capture('02-restored-after-service-restart');
    const messages = pane.locator('#management-messages');
    const citation = messages.getByRole('button', { name: /LAB-401 factory record/i }).first();
    await messages.locator('li code').getByText('source labels', { exact: true }).waitFor();
    expect(await citation.evaluate(node => node.closest('li')?.querySelector('code')?.textContent)).toBe('source labels');
    await citation.click();
    const dialog = page.getByRole('dialog', { name: 'Factory record' });
    await dialog.getByText(record, { exact: true }).waitFor();
    await capture('03-source-record');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    const offered = (await state()).proposals;
    const firstPin = offered.find((proposal: { action: string }) => /pin/i.test(proposal.action));
    expect(firstPin).toBeDefined();
    record = 'LAB-401 is still waiting for a brief after a new record.';
    await pane.getByRole('button', { name: /^Pin/ }).first().click();
    await expect.poll(async () => (await state()).proposals.find((proposal: { id: string }) => proposal.id === firstPin.id)?.status).toBe('stale');
    expect((await state()).pinnedSources).toEqual([]);
    await pane.getByRole('button', { name: 'Not now', exact: true }).last().click();
    await expect.poll(async () => (await state()).proposals.map((proposal: { status: string }) => proposal.status)).toContain('rejected');
    await capture('04-stale-and-rejected');
    await send('Show the latest reading and suggest pinning it again.');
    await expect.poll(async () => (await state()).status).toBe('idle');
    await expect.poll(()=>sessions.length).toBe(2);
    expect(sessions[1]).toEqual({ sessionId: sessions[0]!.sessionId, resume: true });
    await pane.getByRole('button', { name: /^Pin/ }).first().click();
    await expect.poll(async () => (await state()).pinnedSources).toEqual(['lab-401']);
    await capture('05-confirmed-harmless-pin');
    const oldestCitation = pane.locator('#management-messages article').nth(1).getByRole('button', { name: /LAB-401 factory record/i });
    await oldestCitation.click();
    await dialog.getByText('LAB-401 is waiting for a brief.', { exact: true }).waitFor();
    await dialog.getByRole('button', { name: 'Close record' }).click();
    expect((await state()).proposals.map((proposal: { status: string }) => proposal.status)).toContain('applied');
    await page.setViewportSize({ width: 360, height: 740 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    const openNamed = pane.getByRole('button', { name: /Open.*LAB-401/i }).last();
    await openNamed.waitFor();
    sessionAvailable = false;
    await openNamed.click();
    await pane.getByText('This session is no longer waiting. Read the current queue.', { exact: true }).waitFor();
    expect(page.url()).toBe(origin + '/');
    sessionAvailable = true;
    await capture('06-phone-dark');
    await openNamed.click();
    await page.waitForURL('**/session/lab-401');
    await page.getByText('Keep the source labels.', { exact: true }).waitFor();
    await capture('07-exact-named-session');
    if (proof) await writeFile(join(proof, 'fixture-receipt.json'), JSON.stringify(await state(), null, 2));
    const video = page.video();
    await context.close();
    if (proof && video) await video.saveAs(join(proof, 'disposable-management.webm'));
  } finally {
    release();
    await browser.close();
    await close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 65_000);

browserTest('uses suggested prompts and keeps a growing draft before keyboard send, Stop and Continue', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'management-compose-'));
  const proof = process.env.OBVERSA_MANAGEMENT_BROWSER_PROOF;
  if (proof) await mkdir(proof, { recursive: true });
  let attempts = 0;
  const management = createManagementSession({
    directory: cwd, instructions: '', read: async () => ({ sources: [] }),
    async turn(_input, emit, signal) {
      attempts++;
      emit({ type: 'started' });
      if (attempts === 1) {
        emit({ type: 'text', text: 'Reading the saved records.' });
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      } else emit({ type: 'text', text: 'The saved records are ready.' });
    },
  });
  const server = await serveOwnerQueue({ list: async () => [], management: async () => management, open: async () => {} }, { port: 0 });
  const browser = await chromium.launch({ executablePath });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a local service');
    const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
    page.setDefaultTimeout(8000);
    await page.goto('http://127.0.0.1:' + address.port);
    await page.keyboard.press('m');
    const pane = page.getByRole('complementary', { name: 'Factory management' });
    const draft = pane.getByRole('textbox', { name: 'Message' });
    const starter = pane.getByRole('button', { name: 'What needs me?', exact: true });
    await starter.waitFor();
    for (const name of ['What happened today?', 'Why is nothing building?', 'What would unblock the most work?']) {
      expect(await pane.getByRole('button', { name, exact: true }).isVisible()).toBe(true);
    }
    if (proof) await page.screenshot({ path: join(proof, '08-prompt-shortcuts.png') });
    expect(await draft.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    const original = (await draft.boundingBox())?.height ?? 0;
    await draft.fill('What needs me?');
    await draft.press('Shift+Enter');
    expect(await draft.inputValue()).toBe('What needs me?\n');
    expect(attempts).toBe(0);
    const message = 'What needs me?\nTell me which issue is waiting.\nExplain why it needs me.\nLink to its record.';
    await draft.fill(message);
    await expect.poll(async () => (await draft.boundingBox())?.height ?? 0).toBeGreaterThan(original);
    await page.reload();
    expect(await draft.inputValue()).toBe(message);
    const textBox = await draft.boundingBox(), label = await pane.locator('label[for="management-input"]:visible').first().boundingBox();
    if (label && textBox) expect(label.y + label.height).toBeLessThanOrEqual(textBox.y);
    await draft.press('Enter');
    const stop = pane.getByRole('button', { name: 'Stop reply', exact: true });
    await stop.waitFor();
    await pane.getByText('Reading the saved records.', { exact: true }).waitFor();
    if (proof) await page.screenshot({ path: join(proof, '09-stop-streaming-reply.png') });
    await stop.click();
    await pane.getByRole('button', { name: 'Continue reply', exact: true }).click();
    await pane.getByText('The saved records are ready.', { exact: true }).waitFor();
    await expect.poll(() => draft.evaluate(node => node === node.ownerDocument.activeElement)).toBe(true);
    expect(await draft.inputValue()).toBe('');
    expect(attempts).toBe(2);
  } finally {
    await management.interrupt().catch(() => {});
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}, 35_000);

browserTest('shows workflow decisions in both themes and on a narrow phone', async () => {
  const directory=await mkdtemp(join(tmpdir(),'decision-card-'));
  const issue={id:'LAB-301',title:'Show the customer’s saved delivery address'};
  const commit='abcdef0123456789abcdef0123456789abcdef01';
  const requests=[{kind:'merge',target:issue.id},{kind:'start',target:issue.id}] as const;
  const management=createManagementSession({directory,instructions:'',read:async()=>({sources:[]}),
    turn:async()=>{throw Error('Unexpected model call');},commands:{
      pending:async()=>[...requests],
      resolve:async request=>({request,target:issue.id,revision:'one',effect:'This lands the reviewed change on main.',
        presentation:{issue,...(request.kind==='merge'?{pullRequest:{number:17,base:'main'},commit}:
          {raiseBudget:{kind:'budget',target:issue.id,tokens:1300}})},
        ...(request.kind==='merge'?{branch:{name:'lab-301',issue:'lab-301',default:'main'},pullRequestOpen:true,
          review:{candidate:commit,approvedCandidate:commit,description:'doc',approvedDescription:'doc',checks:{candidate:commit,green:true}}}:
          {spend:{estimated:1300,runUsed:0,runLimit:1000,dayUsed:0}})}),
      execute:async()=>{throw Error('No action was accepted');},
    }});
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{},management:async()=>management},{port:0});
  const browser=await chromium.launch({executablePath});
  try{
    const address=server.address();if(!address || typeof address==='string')throw Error('Missing port');
    const origin='http://127.0.0.1:'+address.port;
    const page=await browser.newPage({viewport:{width:1380,height:920},permissions:['clipboard-read','clipboard-write']});
    await page.goto(origin);
    await page.getByRole('button',{name:'Management',exact:true}).click();
    const pane=page.locator('#management-pane');
    const queueDecision=page.locator('#waiting .queue-decision').filter({hasText:'Merge pull request #17 into main?'});
    expect(await queueDecision.getByRole('heading').count()).toBe(1);
    expect(await queueDecision.innerText()).not.toMatch(/Decision:/);
    const merge=pane.locator('.proposal-card').filter({hasText:'Merge pull request #17 into main?'});
    await merge.getByRole('button',{name:'Merge',exact:true}).waitFor();
    await merge.getByText(issue.title,{exact:false}).waitFor();
    await merge.getByRole('button',{name:'Copy full commit'}).click();
    expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(commit);
    expect(await merge.innerText()).not.toContain(commit);
    expect(await pane.locator('#management-starters').isVisible()).toBe(false);
    const start=pane.locator('.proposal-card').filter({hasText:'Start LAB-301 over its budget?'});
    await start.getByRole('button',{name:'Raise the budget'}).waitFor();
    expect(await start.textContent()).toContain('1,300');
    expect(await start.textContent()).toContain('1,000');
    const proof=process.env.OBVERSA_PROPOSAL_PROOF;
    if(proof)await mkdir(proof,{recursive:true});
    for(const colorScheme of ['light','dark'] as const){
      await page.emulateMedia({colorScheme});
      if(proof)await page.screenshot({path:join(proof,'decisions-'+colorScheme+'.png')});
    }
    await page.setViewportSize({width:320,height:770});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    expect(await pane.evaluate(node=>node.scrollWidth)).toBeLessThanOrEqual(320);
    if(proof)await page.screenshot({path:join(proof,'decisions-phone.png')});
    await merge.getByRole('button',{name:'Not now'}).click();
    const receipt=pane.locator('.proposal-card[data-status=rejected]');
    await receipt.getByText(/Not merged/).waitFor();
    expect(await receipt.locator('time').count()).toBe(1);
    expect(await receipt.locator('button').count()).toBe(0);
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, 35_000);

browserTest('shows the effective model and effort and remembers overrides separately for each conversation kind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'conversation-preferences-'));
  const from = join(directory, 'personal.json');
  await writeFile(from, JSON.stringify({ model: 'claude-fable-5-2[1m]', effortLevel: 'xhigh' }));
  const settings = createConversationSettings({
    path: join(directory, 'preferences.json'), from,
    models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
    efforts: ['low', 'medium', 'high'],
  });
  const unexpected = async () => { throw Error('Changing preferences must not start a turn'); };
  const proposals=[{kind:'new' as const,title:'Export rows',brief:'Create an export.',reason:'Customers need a download.',evidence:'Requested in the brief.'}];
  const sessions = createBriefSessions({
    directory: join(directory, 'sessions'), settings,
    load: async key => ({ title: key, cwd: directory, kind: key === 'outcome' ? 'outcome' : key === 'plan' ? 'plan' : 'brief',
      ...(key==='plan' && {proposals}),
      artifactPath: join(directory, key + '.md'), initialArtifact: key==='plan' ? JSON.stringify(proposals) : 'An editable draft', instructions: '', questions: [] }),
    turn: unexpected, finish: unexpected,
  });
  const management = createManagementSession({ directory: join(directory, 'management'), settings,
    instructions: '', read: async () => ({ sources: [] }), turn: unexpected });
  const server = await serveOwnerQueue({ list: async () => [], open: unexpected,
    briefSession: sessions, outcomeSession: sessions, planSession:sessions, management: async () => management }, { port: 0 });
  const browser = await chromium.launch({ executablePath });
  try {
    const address = server.address(); if (!address || typeof address === 'string') throw Error('Expected a local port');
    const base = 'http://127.0.0.1:' + address.port;
    const page = await browser.newPage({ viewport: {width: 1000, height: 760}, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const proof=process.env.OBVERSA_SETTINGS_BROWSER_PROOF;
    async function capture(control: import('playwright-core').Locator, name:string) {
      if(!proof)return;
      await mkdir(proof,{recursive:true});
      for(const colorScheme of ['light','dark'] as const){
        await page.emulateMedia({colorScheme});await page.evaluate(()=>document.fonts.ready);
        const bounds=await control.boundingBox();if(!bounds)throw Error('Settings control must be visible');
        const width=1000,height=550,x=0,y=Math.max(0,Math.min(760-height,bounds.y-72));
        await page.screenshot({path:join(proof,name+'-'+colorScheme+'.png'),clip:{x,y,width,height}});
      }
    }
    const menu = page.locator('#brief-menu');
    async function session(key: string) {
      await page.goto(base + '/session/' + key, { waitUntil: 'domcontentloaded' });
      await menu.getByText('⋯', { exact: true }).click();
      return menu.locator('.conversation-settings');
    }
    const brief = await session('first');
    await brief.getByText('Fable 5.2 (1M), xhigh', { exact: true }).click();
    await capture(brief,'session-menu');
    await brief.getByRole('combobox', {name:'Model',exact:true}).selectOption('sonnet');
    await brief.getByRole('combobox', {name:'Effort',exact:true}).selectOption('low');
    await brief.getByRole('button', {name:'Save',exact:true}).click();
    await brief.getByText('Sonnet, low', {exact:true}).waitFor();
    await (await session('another')).getByText('Sonnet, low', {exact:true}).waitFor();
    await (await session('outcome')).getByText('Fable 5.2 (1M), xhigh', {exact:true}).waitFor();
    await (await session('plan')).getByText('Fable 5.2 (1M), xhigh', {exact:true}).waitFor();
    await page.goto(base);await page.getByRole('button', {name:'Management',exact:true}).click();
    const header = page.locator('.management-bar .conversation-settings');
    await header.getByText('Fable 5.2 (1M), xhigh', {exact:true}).click();
    await capture(header,'management-header');
    await header.getByRole('combobox', {name:'Effort',exact:true}).selectOption('high');
    await header.getByRole('button', {name:'Save',exact:true}).click();
    await header.getByText('Fable 5.2 (1M), high', {exact:true}).waitFor();
    await page.reload();await header.getByText('Fable 5.2 (1M), high', {exact:true}).waitFor();
    await (await session('first')).getByText('Sonnet, low', {exact:true}).click();
    await brief.getByRole('button', {name:'Use personal settings'}).click();
    await brief.getByText('Fable 5.2 (1M), xhigh', {exact:true}).waitFor();
    await writeFile(from, JSON.stringify({model:'sonnet',effortLevel:'high'}));
    await (await session('first')).getByText('Sonnet, high', {exact:true}).waitFor();
  } finally {
    await browser.close();server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, {recursive:true,force:true});
  }
},35_000);
