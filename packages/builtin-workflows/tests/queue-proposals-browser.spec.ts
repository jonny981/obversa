import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright-core';
import {expect,it} from 'vitest';
import {serveOwnerQueue} from '../src/owner-queue-server.js';
import {createManagementSession} from '../src/management-session.js';
import type {FactoryRequest} from '../src/factory-permissions.js';

const executablePath=[process.env.OBVERSA_CHROMIUM,chromium.executablePath(),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
const browserTest=executablePath||process.env.OBVERSA_BROWSER_REQUIRED?it:it.skip;
browserTest('a decision can be answered from either surface while another tab and the real issue count stay current',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'queue-decisions-')),pending=new Set(['LAB-7','LAB-8']),effects:string[]=[];
 const session=createManagementSession({directory:dir,instructions:'',read:async()=>({sources:[]}),turn:async()=>{throw Error('Unexpected model call');},
   commands:{pending:async()=>[...pending].map(target=>({kind:'budget',target,tokens:1200})),
     resolve:async(request:FactoryRequest)=>({request,target:request.target,revision:request.target,effect:'Set the token limit to 1,200.'}),
     execute:async action=>{effects.push(action.target);},settled:async action=>{pending.delete(action.target);}}});
 const server=await serveOwnerQueue({management:async()=>session,open:async()=>{},list:async()=>[{id:'LAB-9',key:'issue9',status:'waiting',kind:'brief',questions:1,title:'Original issue',since:new Date(0).toISOString()}]},{port:0});
 const address=server.address();if(!address||typeof address==='string')throw Error('Missing local address');
 const browser=await chromium.launch({executablePath}),context=await browser.newContext(),a=await context.newPage(),b=await context.newPage();
 try{
   for(const page of [a,b])await page.goto('http://127.0.0.1:'+address.port);
   await expect.poll(()=>a.locator('#waiting-count').textContent()).toBe('3');
   await b.getByRole('button',{name:'Management',exact:true}).click();
   const first=a.locator('#waiting [data-proposal]').filter({hasText:'LAB-7'});
   await first.getByRole('button',{name:'Not now'}).click();
   await expect.poll(()=>b.locator('#waiting-count').textContent()).toBe('2');
   expect(await a.locator('#waiting').innerText()).toContain('Original issue');
   await expect.poll(()=>a.evaluate(()=>document.activeElement?.id||document.activeElement?.closest('[data-proposal]')?.getAttribute('data-proposal'))).toBeTruthy();
   const second=b.locator('#management-pane .management-offer').filter({hasText:'LAB-8'});
   await second.getByRole('button',{name:/budget/i}).first().click();
   await expect.poll(()=>a.locator('#waiting-count').textContent()).toBe('1');
   await a.reload();await expect.poll(()=>a.locator('#waiting-count').textContent()).toBe('1');
   expect(await a.locator('#waiting [data-proposal]').count()).toBe(0);expect(effects).toEqual(['LAB-8']);
 }finally{await browser.close();server.closeAllConnections();server.close();await rm(dir,{recursive:true,force:true});}
},30000);
