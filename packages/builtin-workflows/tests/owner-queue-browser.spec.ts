import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallbackGate } from '@obversa/runtime';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { playwrightBrowserSession } from '../src/browser-verification.js';
import { serveOwnerQueue } from '../src/owner-queue-server.js';
import { createOwnerQueue, listPendingOwnerSessions, type OwnerQueueItem } from '../src/owner-queue.js';
import { ticketInbox } from '../src/ticket-inbox.js';

const executablePath = process.env.OBVERSA_CHROMIUM ?? [
  chromium.executablePath(), '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find(path => existsSync(path));

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)(
  'opens by keyboard, refreshes after one owner finishes, and explains a terminal launch failure', async () => {
    if (!executablePath) throw Error('Install Chromium or set OBVERSA_CHROMIUM.');
    const records = await mkdtemp(join(tmpdir(), 'owner-browser-'));
    const browser = await chromium.launch({ executablePath });
    try {
      const inbox = ticketInbox(records, 'test target');
      const ids = ['EXPORT-1', 'EXPORT-2'];
      const requests = [];
      for (const id of ids) {
        const request = createCallbackGate({
          gateId: 'approve', gateVersion: 1, input: { kind: 'ticket-outcome', ticket: id },
          decisionText: 'Ship the export?', responseSchema: {type:'object'},
        });
        await (await inbox(id)).callbacks.post(request);
        requests.push(request);
      }
      const opened: string[] = [];
      const queue = createOwnerQueue(async () => {
        const rows: OwnerQueueItem[] = [];
        for (const id of ids) {
          const { callbacks, requestedAt } = await inbox(id, false);
          const waiting = await listPendingOwnerSessions({id, title:'Deliver the customer export', callbacks, since:requestedAt});
          if (waiting.length) rows.push(...waiting);
          else rows.push({status:'running', id, title:'Deliver the customer export', step:'Landing the change', since:new Date().toISOString()});
        }
        return rows;
      }, async row => {
        if (row.id === ids[1]) throw Error('Terminal launch failed. Open your terminal and try again.');
        opened.push(row.key);
      });
      const server = await serveOwnerQueue(queue, {port:0});
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw Error('No local listening port');
        const session = await playwrightBrowserSession(browser, 'http://127.0.0.1:' + address.port);
        try {
          const page = browser.contexts()[0]!.pages()[0]!;
          const first = page.getByRole('button', {name:'Open Outcome review for EXPORT-1'});
          const second = page.getByRole('button', {name:'Open Outcome review for EXPORT-2'});
          await first.waitFor();
          for (let tab = 0; tab < 30; tab++) {
            await session.act({action:'press', value:'Tab', observation:'Reach the oldest request by keyboard.'});
            if (await first.evaluate(button => button === document.activeElement)) break;
          }
          expect(await first.evaluate(button => button === document.activeElement)).toBe(true);
          await session.act({action:'press', value:'Enter', observation:'Open the selected outcome.'});
          await page.getByText('Opened EXPORT-1 in your terminal.').waitFor();
          expect(opened).toEqual([requests[0]!.requestId]);
          const {callbacks} = await inbox(ids[0]!);
          const request = requests[0]!;
          const claim = await callbacks.claim(request.requestId, 'owner');
          if (!claim.ok) throw Error('Could not claim the disposable request');
          expect((await callbacks.submit(request.requestId, claim.claimToken, 'owner', request.digest, {})).ok).toBe(true);
          await first.waitFor({state:'detached'});
          await page.locator('#running .meta').filter({hasText:'Landing the change'}).waitFor();
          expect(await second.count()).toBe(1);
          expect(await second.evaluate(button => button === document.activeElement)).toBe(true);
          await session.act({action:'press',value:'Enter',observation:'Open the second request.'});
          await page.getByText('Terminal launch failed. Open your terminal and try again.').waitFor();
          expect(await page.getByRole('button',{name:'Retry Outcome review for EXPORT-2'}).isEnabled()).toBe(true);
          await page.emulateMedia({colorScheme:'dark'});
          await page.setViewportSize({width:320,height:640});
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          await expect(session.capture()).resolves.toMatchObject({pathname:'/'});
          expect(opened).toEqual([requests[0]!.requestId]);
        } finally { await session.close(); }
      } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    } finally { await browser.close(); await rm(records, {recursive:true,force:true}); }
  }, 60_000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)(
  'keeps a snoozed request in both tabs and shows the saved questions and keyboard help', async () => {
    if (!executablePath) throw Error('Install Chromium or set OBVERSA_CHROMIUM.');
    const items = ['ONE','TWO'].map((id,index)=>({id,title:'Deliver '+id,kind:'brief' as const,status:'waiting' as const,
      key:id,questions:2,details:['Which labels should appear?', 'Keep the original order?'],trackerUrl:'https://example.com/issues/'+id,
      firstQuestion:'Which labels should appear?',since:new Date(1000+index).toISOString()}));
    const server=await serveOwnerQueue(createOwnerQueue(async()=>items,async()=>{}),{port:0});
    const browser=await chromium.launch({executablePath});
    try {
      const address=server.address();
      if (!address || typeof address==='string') throw Error('Expected local server');
      const url='http://127.0.0.1:'+address.port;
      const context=await browser.newContext();
      // These checks cover the list layout; the board is the default on a wide screen.
      await context.addInitScript(()=>localStorage.setItem('owner-queue:view','list'));
      const page=await context.newPage(), other=await context.newPage();
      await Promise.all([page.goto(url,{waitUntil:'domcontentloaded'}),other.goto(url,{waitUntil:'domcontentloaded'})]);
      await page.getByRole('button',{name:'Open Brief for ONE'}).waitFor();
      await page.keyboard.press('j');
      expect(await page.locator(':focus').getAttribute('data-row')).toBe('ONE');
      await page.keyboard.press('?');
      await page.getByRole('dialog',{name:'Keyboard shortcuts'}).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({state:'hidden'});
      await page.getByText('Details',{exact:true}).first().click();
      await page.locator('[data-row=ONE] details').getByText('Keep the original order?',{exact:true}).waitFor();
      await page.getByRole('button',{name:'Later',exact:true}).click();
      await other.waitForFunction(()=>document.querySelector('#waiting li:last-child')?.getAttribute('data-row')==='ONE');
      expect(await page.title()).toBe('(2) Factory');
      expect(await page.locator('#waiting li').count()).toBe(2);
      const last=other.locator('#waiting li').last();
      await last.locator('summary').click();
      await last.getByRole('button',{name:'Bring back'}).click();
      await page.waitForFunction(()=>document.querySelector('#waiting li')?.getAttribute('data-row')==='ONE');
    } finally {
      await browser.close();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  },60_000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)(
  'groups twelve requests by oldest wait, puts unassigned work last and remembers folded projects', async () => {
    const rows: OwnerQueueItem[] = Array.from({length:12}, (_, i) => ({
      id:'CASE-' + i, key:'key-' + i, title:'Check the saved change', status:'waiting', kind:'outcome',
      since:new Date(i * 60000).toISOString(), actions:['stop','open'],
      ...(i % 4 ? {projectRef:{id:String(i % 4),name:'Project ' + i % 4,url:'https://example.com/projects/' + i % 4}} : {}),
      facts:{diff:{files:17,added:747,removed:109,entries:[]}, builds:11,reviewRounds:7}
    }));
    const server = await serveOwnerQueue({list:async()=>rows,open:async()=>{}},{port:0});
    const browser = await chromium.launch({executablePath});
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Expected local server');
      const page = await browser.newPage();
      await page.addInitScript(()=>localStorage.setItem('owner-queue:view','list'));
      await page.goto('http://127.0.0.1:' + address.port);
      const groups = page.locator('#waiting .project-group');
      await groups.first().waitFor();
      expect(await groups.count()).toBe(4);
      expect(await groups.locator('h3 a').allTextContents()).toEqual(['Project 1','Project 2','Project 3']);
      expect(await groups.last().locator('h3').textContent()).toContain('No project');
      const row = groups.first().locator('[data-row]').first();
      expect(await row.locator('.row-facts').textContent()).toContain('17 files +747 −109');
      expect(await row.getByRole('button',{name:'Stop',exact:true}).isVisible()).toBe(false);
      await row.locator('summary').click();
      expect(await row.getByRole('button',{name:'Stop',exact:true}).isVisible()).toBe(true);
      await groups.first().getByRole('button',{name:'Hide Project 1'}).click();
      await page.reload();
      await groups.first().getByRole('button',{name:'Show Project 1'}).waitFor();
      expect(await groups.first().locator('ul').first().isVisible()).toBe(false);
      await page.keyboard.press('g');
      expect(await page.locator(':focus').getAttribute('aria-label')).toBe('Show Project 1');
    } finally { await browser.close(); await new Promise<void>(done => server.close(()=>done())); }
  },60000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)(
  'renders process, sequence and architecture diagrams in an isolated offline frame and explains bad input', async () => {
    if (!executablePath) throw Error('Install Chromium or set OBVERSA_CHROMIUM.');
    const server = await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
    const browser = await chromium.launch({executablePath});
    try {
      const address=server.address();
      if (!address || typeof address==='string') throw Error('No local listening port');
      const origin='http://127.0.0.1:'+address.port;
      const page=await browser.newPage();
      const external:string[]=[];
      await page.route('**/*',route=>{
        if(new URL(route.request().url()).origin===origin)return route.continue();
        external.push(route.request().url());return route.abort();
      });
      await page.goto(origin);
      await page.evaluate(()=>{
        const frame=document.createElement('iframe');frame.sandbox.add('allow-scripts');
        window.addEventListener('message',event=>{
          if(event.source===frame.contentWindow && event.origin==='null'){frame.dataset.event=event.data.type;frame.dataset.width=String(event.data.width??'');}
        });frame.src='/diagram.html';document.body.append(frame);
      });
      const frame=page.locator('iframe[src="/diagram.html"]');
      await expect.poll(()=>frame.getAttribute('data-event')).toBe('diagram-ready');
      for(const source of ['flowchart LR\n A[Queue] --> B[Worker]','sequenceDiagram\n Owner->>Worker: Start','architecture-beta\n service api(server)[Server]','not a diagram']) {
        await frame.evaluate((node,source)=>{
          delete node.dataset.event;(node as HTMLIFrameElement).contentWindow!.postMessage({type:'diagram-source',source,theme:'dark'},'*');
        },source);
        const inside=page.frameLocator('iframe[src="/diagram.html"]');
        if(source==='not a diagram') {
          await inside.locator('[role=alert]').waitFor();
          await frame.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
          expect(await frame.getAttribute('data-event')).toBe('diagram-error');
          expect(await inside.locator('[role=alert]').innerText()).toMatch(/diagram/i);
        } else {
          await expect.poll(()=>frame.getAttribute('data-event')).toBe('diagram-size');
          expect(await inside.locator('svg').count()).toBeGreaterThan(0);
          expect(Number(await frame.getAttribute('data-width'))).toBeGreaterThan(20);
          if(source.startsWith('architecture')){
            const fills=await inside.locator('.architecture-services svg rect').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).fill));
            expect(fills).toContain('rgb(17, 25, 30)');
            expect(fills).not.toContain('rgb(8, 126, 191)');
          }
        }
      }
      expect(external).toEqual([]);
    } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  },60_000,
);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)('shows recorded spend and saves automatic merge for the selected project',async()=>{
  const projects=['One','Two'].map(name=>({id:name,name,mergeAutomatically:false}));
  const writes:string[]=[];
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{},
    overview:async()=>({today:{date:'2026-12-09',started:0,finished:0,builds:0,outcomes:0,approved:0},days:[],health:[],historyIncomplete:false,
      projects,spendToday:{tokens:120,limit:300,incomplete:true}}),
    setProjectMerge:async(id,value)=>{projects.find(project=>project.id===id)!.mergeAutomatically=value;writes.push(id);}
  },{port:0});
  const browser=await chromium.launch({executablePath});
  try{
    const address=server.address();
    if(!address||typeof address==='string')throw Error('Queue has no address');
    const page=await browser.newPage();
    await page.goto('http://127.0.0.1:'+address.port);
    await page.getByText('Activity and health',{exact:true}).click();
    await page.getByText('Recorded spend today: 120 tokens of 300 (partial records).').waitFor();
    await page.getByText('Project settings',{exact:true}).click();
    const first=page.getByRole('checkbox',{name:'Merge automatically for One'});
    expect(await first.isChecked()).toBe(false);
    await first.check();await page.getByText('Saved merge setting for One.').waitFor();
    await page.reload();await page.getByText('Project settings',{exact:true}).click();
    expect(await first.isChecked()).toBe(true);
    expect(await page.getByRole('checkbox',{name:'Merge automatically for Two'}).isChecked()).toBe(false);
    expect(writes).toEqual(['One']);
  }finally{await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30_000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)('keeps the notification setting in the header and remembers it across reloads', async()=>{
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  const browser=await chromium.launch({executablePath});
  try {
    const address=server.address();
    if(!address||typeof address==='string')throw Error('Expected the local queue address.');
    const base='http://127.0.0.1:'+address.port;
    const context=await browser.newContext({permissions:['notifications'],viewport:{width:320,height:700}});
    const page=await context.newPage();
    await page.goto(base);
    const header=page.getByRole('banner');
    await header.getByRole('button',{name:'Alerts on',pressed:true}).click();
    await page.reload();
    await header.getByRole('button',{name:'Alerts off',pressed:false}).click();
    await header.getByRole('button',{name:'Alerts on',pressed:true}).waitFor();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  } finally {await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30_000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)(
  'loads the three packaged font families without reaching any other origin', async () => {
    if (!executablePath) throw Error('Install Chromium or set OBVERSA_CHROMIUM.');
    const server = await serveOwnerQueue({ list: async () => [], open: async () => {} }, { port: 0 });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('No local listening port');
      const origin = 'http://127.0.0.1:' + address.port;
      const browser = await chromium.launch({ executablePath });
      try {
        const page = await browser.newPage();
        const outside: string[] = [];
        const fonts = new Set<string>();
        await page.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin !== origin) { outside.push(url.href); await route.abort(); return; }
          if (route.request().resourceType() === 'font') fonts.add(url.pathname);
          await route.continue();
        });
        await page.goto(origin);
        expect(await page.evaluate(async () => {
          const [sans, mono, serif] = await Promise.all([
            document.fonts.load('600 16px Inter', 'Example'),
            document.fonts.load('400 16px "JetBrains Mono"', 'ABC-123'),
            document.fonts.load('400 16px "Source Serif 4"', 'Example'),
          ]);
          return [sans[0]?.status, mono[0]?.status, serif[0]?.status];
        })).toEqual(['loaded', 'loaded', 'loaded']);
        expect([...fonts].sort()).toEqual(['/fonts/inter-variable.woff2', '/fonts/jetbrains-mono-variable.woff2', '/fonts/source-serif-4-variable.woff2']);
        expect(outside).toEqual([]);
      } finally { await browser.close(); }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  }, 60_000,
);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)('keeps a routine decision collapsed and saves an explicit replacement from the queue',async()=>{
  const row:OwnerQueueItem={status:'running',queued:true,key:'queued',id:'EX-42',title:'Export records',step:'Up next',since:new Date().toISOString(),facts:{decisions:{asked:0,decided:[{id:'label',text:'Use the existing label.',reason:'Existing exports use it.',references:[{title:'Export example',text:'Customer label'}]}]}}};
  let instruction='';
  const server=await serveOwnerQueue({list:async()=>[row],open:async()=>{},overturn:async(key,id,decision,text)=>{
    expect([key,id,decision]).toEqual(['queued','label','Use the existing label.']);instruction=text;
  }},{port:0});
  const browser=await chromium.launch({executablePath});
  try {
    const address=server.address();if(!address||typeof address==='string')throw Error('Missing local address');
    const page=await browser.newPage();await page.goto('http://127.0.0.1:'+address.port);
    // On a wide screen the queue is a board: details open in a panel beside the cards and close again.
    expect(await page.evaluate(()=>document.documentElement.dataset.view)).toBe('board');
    await page.getByLabel('Decided for you on EX-42').click();
    const panel=page.locator('.row-more[open] > .row-panel');
    expect(await panel.evaluate(node=>getComputedStyle(node).position)).toBe('fixed');
    await panel.getByRole('button',{name:'Close'}).click();
    expect(await page.locator('.row-more[open]').count()).toBe(0);
    await page.getByRole('button',{name:'List'}).click();
    const toggle=page.getByLabel('Decided for you on EX-42');await toggle.waitFor();
    expect(await page.getByText('Existing exports use it.').isVisible()).toBe(false);
    await toggle.click();await page.getByText('Export example').click();
    await page.getByText('Customer label',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Overturn decision'}).click();await page.getByLabel('Replacement instruction').fill('Use the customer label.');
    await page.getByRole('button',{name:'Save replacement'}).click();
    await page.locator('dialog[open]').waitFor({state:'hidden'});expect(instruction).toBe('Use the customer label.');
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30000);

it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED)('keeps Open separate from Merge and waits for the host to confirm a slow merge',async()=>{
  const base={id:'LAB-10',title:'Checked change',since:'2026-12-10T10:00:00Z'};
  const openRow:OwnerQueueItem={...base,id:'LAB-9',title:'Review this outcome',status:'waiting',kind:'outcome',key:'outcome',actions:['open']};
  const mergeRow:OwnerQueueItem={...base,status:'waiting',kind:'merge',key:'checked-head-and-base',actions:['merge']};
  const opened:string[]=[],merges:string[]=[];
  let merged=false;
  const server=await serveOwnerQueue({
    list:async()=>[openRow,merged?{...base,status:'done'}:mergeRow],
    open:async key=>{opened.push(key);},
    action:async(key,action)=>{
      if(action!=='merge'||key!==mergeRow.key)throw Error('Wrong merge request.');
      merges.push(key);
      await new Promise(resolve=>setTimeout(resolve,2300));
      merged=true;
    },
  },{port:0});
  const browser=await chromium.launch({executablePath});
  try{
    const address=server.address();if(!address||typeof address==='string')throw Error('Queue has no address.');
    const page=await browser.newPage();await page.goto('http://127.0.0.1:'+address.port);
    await page.locator('[data-row=outcome] .title').click();
    await page.getByText('Opened LAB-9 in your terminal.',{exact:true}).waitFor();
    expect(opened).toEqual(['outcome']);expect(merges).toEqual([]);
    const button=page.getByRole('button',{name:'Merge',exact:true});
    expect(await button.count()).toBe(1);
    await button.click();
    await page.getByText('Request saved for LAB-10.',{exact:true}).waitFor();
    await page.locator('#done .title').filter({hasText:base.title}).waitFor();
    expect(merges).toEqual([mergeRow.key]);expect(await button.count()).toBe(0);
  }finally{await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30_000);
