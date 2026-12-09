import {existsSync} from 'node:fs';
import {writeFile} from 'node:fs/promises';
import {chromium,type Page} from 'playwright-core';
import {expect,it} from 'vitest';
import {serveOwnerQueue} from '../src/owner-queue-server.js';
const executablePath=[process.env.OBVERSA_CHROMIUM,chromium.executablePath(),'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium'].find(x=>x&&existsSync(x));
const samples:Record<string,{selector:string;min:number}>={
 'Queue issue':{selector:'#waiting .title',min:7},'Queue label':{selector:'#waiting .id',min:4.5},
 'Decision heading':{selector:'.proposal-card h3',min:7},'Decision effect':{selector:'.proposal-card p:last-of-type',min:7},'Decision label':{selector:'.proposal-issue',min:4.5},
 'Decision primary button':{selector:'.proposal-actions button',min:4.5},
};
async function measure(page:Page,selector:string){
 const item=page.locator(selector).first();await item.waitFor();
 return item.evaluate(node=>{
   const css=getComputedStyle(node);let container:Element|null=node,background='';
   while(container){background=getComputedStyle(container).backgroundColor;if(background!=='rgba(0, 0, 0, 0)' && background!=='transparent')break;container=container.parentElement;}
   const luminance=(color:string)=>{const [r,g,b]=color.match(/[\d.]+/g)!.slice(0,3).map(x=>{const c=Number(x)/255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});return .2126*r!+.7152*g!+.0722*b!;};
   const light=luminance(background),ink=luminance(css.color),ratio=(Math.max(light,ink)+.05)/(Math.min(light,ink)+.05);
   return {color:css.color,background,ratio:Math.round(ratio*100)/100,font:css.fontFamily,size:css.fontSize,height:css.lineHeight,weight:css.fontWeight,decoration:css.textDecorationLine};
 });
}
it.skipIf(!executablePath&&!process.env.OBVERSA_BROWSER_REQUIRED)('measures the rendered fonts, labels and message contrast in each theme',async()=>{
 const messages=[{id:'o',role:'owner',text:'Keep these names.'},{id:'a',role:'assistant',text:'The **field name** is `total`. [record:one]'}];
 const snapshot={title:'Keep names in customer reports',artifact:{revision:'one',text:'# Customer report\n\nKeep the `total` field.\n\n[Reference](https://example.invalid)'},questions:[],messages,status:'idle'};
 const management={messages,sources:[{id:'one',title:'Referenced report'}],status:'idle',pinnedSources:[],proposals:[{id:'p',revision:'r',target:'LAB-1',action:'Merge',effect:'Land the reviewed change.',status:'pending',presentation:{heading:'Merge this change?',issue:{id:'LAB-1',title:'Customer report'}}}]};
 const server=await serveOwnerQueue({list:async()=>[{id:'LAB-1',title:'Customer report',kind:'brief',key:'demo',since:'2026-01-01T00:00:00Z',questions:1,status:'waiting'}],open:async()=>{},management:async()=>({snapshot:async()=>management,subscribe:()=>()=>{}} as never),briefSession:async()=>({snapshot:async()=>snapshot,subscribe:()=>()=>{}} as never)},{port:0});
 const browser=await chromium.launch({executablePath}),page=await browser.newPage({viewport:{width:1300,height:950},reducedMotion:'reduce'});
 const addr=server.address();if(!addr||typeof addr==='string')throw Error('Missing port');
 const url='http://127.0.0.1:'+addr.port,results:Record<string,Record<string,Awaited<ReturnType<typeof measure>>>>={};
 try{
  for(const theme of ['light','dark'] as const){
   const report=results[theme]={} as Record<string,Awaited<ReturnType<typeof measure>>>;
   await page.emulateMedia({colorScheme:theme});await page.goto(url);
   for(const [name,{selector}] of Object.entries(samples))report[name]=await measure(page,selector);
   if(!await page.locator('#management-pane').isVisible())await page.getByRole('button',{name:'Management',exact:true}).click();
   for(const surface of ['Management','Session']){
    if(surface==='Session')await page.goto(url+'/session/demo');
    const root=surface==='Management'?'#management-messages':'#brief-history';
    for(const role of ['owner','assistant']){
      const row=root+' article[data-role='+role+']';
      expect(await page.locator(row).getAttribute('aria-label')).toMatch(role==='owner'?/You said/:/said/);
      report[surface+' '+role+' body']=await measure(page,row+' .message-body p');
    }
    report[surface+' emphasis']=await measure(page,root+' .message-body strong');
    report[surface+' code']=await measure(page,root+' .message-body code');
    if(surface==='Management')report['Management citation']=await measure(page,root+' .inline-reference');
   }
   report.Artifact=await measure(page,'#brief-document p');report['Artifact link']=await measure(page,'#brief-document a');
   await page.evaluate(()=>document.fonts.ready.then(()=>true));
  }
  if(process.env.OBVERSA_TYPE_PROOF)await writeFile(process.env.OBVERSA_TYPE_PROOF,JSON.stringify(results,null,2)+'\n');
  for(const report of Object.values(results))for(const [name,sample] of Object.entries(report)){
   const serif=name.endsWith('assistant body')||name.endsWith('emphasis');
   expect(sample.ratio,name).toBeGreaterThanOrEqual(samples[name]?.min??7);
   expect(sample.font,name).toMatch(name.endsWith('code') || name==='Queue label' ? /JetBrains Mono/ : serif ? /Source Serif 4/ : /Inter/);
   if(name.endsWith('body') || name==='Artifact'){expect(sample.size,name).toBe(serif?'17px':'16px');expect(parseFloat(sample.height),name).toBeCloseTo(serif?27.2:25.6,1);}
   if(name.endsWith(' name') || name.endsWith('emphasis'))expect(sample.weight,name).toBe('600');
   if(name.endsWith('citation') || name.endsWith('link'))expect(sample.decoration,name).toContain('underline');
  }
  expect(await page.evaluate(()=>[...document.fonts].filter(face=>face.status==='loaded').map(face=>face.family))).toEqual(expect.arrayContaining(['Inter','JetBrains Mono','Source Serif 4']));
 }finally{await browser.close();server.closeAllConnections();server.close();}
},35000);

it.skipIf(!executablePath&&!process.env.OBVERSA_BROWSER_REQUIRED)('edits and retries a real saved turn, opens its steps, and copies code',async()=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const {createBriefSessions}=await import('../src/brief-session.js');
 const directory=await mkdtemp(join(tmpdir(),'chat-controls-')),calls:string[]=[];
 const sessions=createBriefSessions({directory,load:async()=>({cwd:directory,artifactPath:join(directory,'draft'),initialArtifact:'Draft',title:'Customer exports',questions:[],instructions:'Discuss the export.'}),
   turn:async(input,emit)=>{calls.push(input.text);emit({type:'activity',text:'Reading the draft',detail:'Read the saved export rules.'});emit({type:'text',text:'## Summary\nThe export uses the saved names.\n\n| Field | Unit |\n| --- | --- |\n| value | kWh |\n\n```ts\nconst total = 2;\n```'});},finish:async()=>{}});
 const server=await serveOwnerQueue({list:async()=>[],open:async()=>{},briefSession:sessions},{port:0}),browser=await chromium.launch({executablePath});
 try{
  const addr=server.address();if(!addr||typeof addr==='string')throw Error('Missing port');
  const page=await browser.newPage({permissions:['clipboard-read','clipboard-write'],reducedMotion:'reduce'});
  await page.goto('http://127.0.0.1:'+addr.port+'/session/export');await page.getByPlaceholder('Reply to the agent').fill('Keep names.');
  await page.getByRole('button',{name:'Send',exact:true}).click();
  const owner=page.locator('#brief-history article[data-role=owner]'),agent=page.locator('#brief-history article[data-role=assistant]');
  await agent.getByRole('button',{name:'Retry',exact:true}).waitFor();
  await agent.locator('summary').filter({hasText:'Reading the draft'}).click();await agent.getByText('Read the saved export rules.').waitFor();
  await agent.getByRole('cell',{name:'kWh'}).waitFor();
  await agent.getByRole('button',{name:'Copy code'}).click();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('const total = 2;');
  await owner.hover();await owner.getByRole('button',{name:'Edit',exact:true}).click();
  await owner.getByRole('textbox',{name:'Edit your message'}).fill('Keep all names.');await owner.getByRole('button',{name:'Send edit'}).click();
  await expect.poll(()=>calls.length).toBe(2);await agent.hover();await agent.getByRole('button',{name:'Retry',exact:true}).click();
  await expect.poll(()=>calls.length).toBe(3);expect(await owner.count()).toBe(1);expect(await agent.count()).toBe(1);
 }finally{await browser.close();server.closeAllConnections();server.close();await rm(directory,{recursive:true,force:true});}
},30000);
