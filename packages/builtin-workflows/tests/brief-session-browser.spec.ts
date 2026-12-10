import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';
import { serveOwnerQueue } from '../src/owner-queue-server.js';

const executablePath = [process.env.OBVERSA_CHROMIUM, chromium.executablePath(),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'].find(path=>path && existsSync(path));
const browserTest=it.skipIf(!executablePath && !process.env.OBVERSA_BROWSER_REQUIRED);

browserTest('opens a saved brief directly, restores an unsent draft and returns to the queue with Escape', async () => {
  const browser = await chromium.launch({executablePath});
  const server = await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  try {
    const address=server.address();
    if (!address || typeof address==='string') throw Error('Expected local server');
    const page=await browser.newPage();
    await page.route('**/api/session/demo/events',()=>{});
    await page.route('**/api/session/demo', route=>route.fulfill({json:{title:'Export reports',artifact:{revision:'1',text:'# Export reports'},questions:[],messages:[],status:'idle'}}));
    await page.goto('http://127.0.0.1:'+address.port+'/session/demo');
    const draft=page.getByRole('textbox',{name:'Message'});
    await draft.fill('Keep the original labels');
    await page.reload();
    expect(await draft.inputValue()).toBe('Keep the original labels');
    await page.keyboard.press('Escape');
    await page.waitForURL('**/');
    expect(await page.getByRole('heading',{name:/Waiting for you/}).isVisible()).toBe(true);
  } finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
},30_000);

browserTest('streams a saved conversation into two tabs and agrees to the exact edited brief', async () => {
  const browser=await chromium.launch({executablePath});
  const folder=process.env.OBVERSA_BRIEF_BROWSER_PROOF;
  const {mkdir,writeFile}=await import('node:fs/promises');
  if(folder)await mkdir(folder,{recursive:true});
  const context=await browser.newContext({viewport:{width:1100,height:760},...(folder && {recordVideo:{dir:folder,size:{width:1100,height:760}}})});
  const original='# Weekly export\n\nExport the customer report as a CSV file.';
  let data={issueId:'LAB-1',title:'Agree the customer export brief',artifact:{text:original,revision:'r1',previousText:undefined as string|undefined},
    questions:[{id:'q1',text:'Keep the original column labels?',settled:false},{id:'q2',text:'Include archived records?',settled:false}],
    status:'idle',activity:'',messages:[] as {role:'owner'|'assistant';id:string;text:string}[]};
  const listeners=new Set<(s:typeof data)=>void>();
  const publish=()=>{for(const listener of listeners)listener(data);return data;};
  let acceptance:unknown;
  const session={snapshot:async()=>data,subscribe(listener:(s:typeof data)=>void){listeners.add(listener);return ()=>listeners.delete(listener);},
    async turn(input:{text:string}){data={...data,status:'working',activity:'Reading the draft brief',messages:[{id:'1',role:'owner',text:input.text},{id:'2',role:'assistant',text:'I’ll keep'}]};return publish();},
    async interrupt(){data.status='interrupted';return publish();},async continue(){data.status='working';return publish();},
    async agree(input:unknown){acceptance=input;data.status='agreed';return publish();},async stop(){data.status='stopped';return publish();}};
  const server=await serveOwnerQueue({list:async()=>data.status==='agreed'?[]:[{key:'export',id:'LAB-1',title:data.title,status:'waiting',kind:'brief',questions:2,since:new Date(Date.now()-45*60_000).toISOString()}],
    open:async()=>{throw Error('Unexpected terminal launch');},briefSession:async()=>session as Awaited<ReturnType<NonNullable<Parameters<typeof serveOwnerQueue>[0]['briefSession']>>>},{port:0});
  try {
    const address=server.address();if(!address||typeof address==='string')throw Error('Expected a local port');
    const url='http://127.0.0.1:'+address.port;
    const page=await context.newPage(), second=await context.newPage();
    const shot=async(label:string)=>{if(folder){await page.evaluate(async()=>{await Promise.all(document.getAnimations().filter(animation=>(animation.effect as KeyframeEffect|null)?.target?.id==='brief-session' || (animation.effect as KeyframeEffect|null)?.target?.id==='queue-view').map(animation=>animation.finished.catch(()=>{})));});await writeFile(folder+'/'+label+'.png',await page.screenshot());}};
    await page.goto(url);await page.locator('[data-row=export] .title').click();
    await page.waitForURL('**/session/export');await page.getByText('Keep the original column labels?',{exact:true}).waitFor();await shot('01-session');
    expect(await page.locator('#brief-chat').evaluate(n=>n.getBoundingClientRect().left)).toBeLessThan(await page.locator('#brief-paper').evaluate(n=>n.getBoundingClientRect().left));
    expect(await page.getByText('0 of 2 settled',{exact:true}).count()).toBe(1);
    await context.grantPermissions(['clipboard-read','clipboard-write'],{origin:url});
    await page.getByRole('button',{name:'LAB-1',exact:true}).click();
    expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('LAB-1');
    await page.getByText('Issue ID copied.',{exact:true}).waitFor();await shot('copied-id');
    if(folder){await page.emulateMedia({colorScheme:'dark'});await shot('desktop-dark');await page.setViewportSize({width:390,height:780});await page.emulateMedia({colorScheme:'light'});await shot('phone-light');await page.setViewportSize({width:1100,height:760});}
    const message=page.getByRole('textbox',{name:'Message'});
    await message.fill('Yes, keep the original labels.');await message.press('Enter');
    await page.getByText('I’ll keep',{exact:true}).waitFor();
    await second.goto(page.url());const otherMessage=second.getByRole('textbox',{name:'Message'});await otherMessage.fill('A draft for later');
    expect(await second.locator('#brief-send').isDisabled()).toBe(true);await second.getByRole('button',{name:'Stop reply'}).waitFor();
    await page.reload();await page.getByText('Reading the draft brief').waitFor();await shot('02-resumed-reply');
    data.messages[1]!.text='I’ll keep the original labels and update the brief.';
    data.artifact={text:original+'\n\nKeep the source column labels in the exported file.',revision:'r2',previousText:original};
    data.questions[0]!.settled=true;data.status='idle';data.activity='';publish();
    await page.getByText('✓ Settled',{exact:true}).waitFor();
    await page.locator('#brief-questions li').filter({hasText:'Include archived records?'}).getByText('Next',{exact:true}).waitFor();
    await second.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
    await second.setViewportSize({width:320,height:690});
    expect(await second.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    const controls=await second.locator('.brief-bar > :is(button,h1,details)').evaluateAll(nodes=>nodes.filter(node=>!node.hasAttribute('hidden')).map(node=>{
      const {left,right,top,bottom}=node.getBoundingClientRect();return {id:node.id,left,right,top,bottom};
    }));
    for(const [i,box] of controls.entries()){
      expect(box.left,box.id).toBeGreaterThanOrEqual(0);expect(box.right,box.id).toBeLessThanOrEqual(320);
      for(const other of controls.slice(i+1))expect(box.right<=other.left || box.left>=other.right || box.bottom<=other.top || box.top>=other.bottom,box.id+' and '+other.id).toBe(true);
    }
    if(folder)await second.screenshot({path:folder+'/phone-dark.png'});
    if(process.env.OBVERSA_AXE_SOURCE && folder){
      const {readFile}=await import('node:fs/promises');const source=await readFile(process.env.OBVERSA_AXE_SOURCE,'utf8');
      const scans=[];
      for(const browserPage of [page,second]){
        await browserPage.evaluate(source);
        const result=await browserPage.evaluate<{passes:number;violations:unknown[]}>('axe.run(document,{runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","best-practice"]}}).then(r=>({passes:r.passes.length,violations:r.violations.map(v=>({id:v.id,impact:v.impact,targets:v.nodes.map(n=>n.target)}))}))');
        scans.push(result);
      }
      await writeFile(folder+'/accessibility.json',JSON.stringify(scans,null,2));
      expect(scans.flatMap(scan=>scan.violations)).toEqual([]);
    }
    await shot('after-edit');
    const divider=page.getByRole('separator');
    // A reload starts the slide again. Wait for the actual hit target before measuring it.
    await divider.click({trial:true});
    const bounds=await divider.boundingBox();
    if(!bounds)throw Error('Expected divider');
    await page.mouse.move(bounds.x+bounds.width/2,bounds.y+50);await page.mouse.down();await page.mouse.move(bounds.x+110,bounds.y+50,{steps:4});await page.mouse.up();
    expect(Number(await divider.getAttribute('aria-valuenow'))).toBeGreaterThan(43);await shot('divider-dragged');
    await divider.dblclick();expect(await divider.getAttribute('aria-valuenow')).toBe('50');
    await second.getByRole('tab',{name:'Conversation'}).click();if(folder)await second.screenshot({path:folder+'/phone-chat-dark.png'});
    await page.getByRole('button',{name:'Show changes'}).click();await page.locator('#brief-comparison ins').waitFor();await shot('03-edits');
    await page.getByRole('button',{name:'Back to brief',exact:true}).click();
    await page.getByRole('button',{name:'Agree and continue'}).click();await page.getByText(/1 question is still open/).waitFor();await shot('04-acceptance');
    data.artifact={...data.artifact,revision:'r3',text:data.artifact.text+'\n\nUse UTC dates.'};publish();
    await page.getByText('The brief changed. Read the latest version before agreeing.').waitFor();
    expect(await page.getByRole('dialog').getByRole('button',{name:'Agree and continue'}).isDisabled()).toBe(true);
    await page.getByRole('button',{name:'Keep talking'}).click();
    data.questions[1]!.settled=true;publish();await page.getByText('2 of 2 settled',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Agree and continue'}).click();await page.getByText(/All 2 questions are settled/).waitFor();await shot('all-settled');
    await page.getByRole('dialog').getByRole('button',{name:'Agree and continue'}).click();await page.waitForURL('**/');await shot('05-queue');
    expect(acceptance).toEqual({revision:'r3',allowOpen:false});
    await second.waitForURL('**/');
    const video=page.video();await context.close();if(folder && video)await video.saveAs(folder+'/session.webm');
  } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},45_000);

browserTest('keeps the same request ID after a lost send, and offers the terminal when the engine fails', async()=>{
  const browser=await chromium.launch({executablePath});
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  try {
    const address=server.address(); if(!address || typeof address==='string')throw Error('Expected a local port');
    const page=await browser.newPage();
    let interrupted=false;
    const state=()=>({title:'Disposable draft',artifact:{text:'Keep a plain export.',revision:'one'},
      questions:[],messages:[],status:interrupted?'interrupted':'idle',...(interrupted && {error:'The engine could not start.'})});
    await page.route('**/api/session/draft',route=>route.fulfill({json:state()}));
    await page.route('**/api/session/draft/events',()=>{});
    const ids:string[]=[];
    await page.route('**/api/session/draft/turn',async route=>{
      ids.push(route.request().postDataJSON().requestId);
      if(ids.length===1)await route.abort();
      else {interrupted=true;await route.fulfill({json:state()});}
    });
    await page.goto('http://127.0.0.1:'+address.port+'/session/draft',{waitUntil:'domcontentloaded'});
    await page.getByRole('heading',{name:'Disposable draft'}).waitFor();
    const input=page.getByRole('textbox',{name:'Message'});
    await input.fill('Keep the export labels.');await input.press('Enter');
    await expect.poll(()=>ids.length).toBe(1);
    await page.reload({waitUntil:'domcontentloaded'});await page.getByRole('heading',{name:'Disposable draft'}).waitFor();expect(await input.inputValue()).toBe('Keep the export labels.');
    await input.press('Enter');await expect.poll(()=>ids.length).toBe(2);
    expect(ids[1]).toBe(ids[0]);await page.getByText('The engine could not start.',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Open in terminal'}).waitFor();
  } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},60_000);

browserTest('shows edits since the owner last read the brief, including several edits while away', async()=>{
  const browser=await chromium.launch({executablePath});
  const context=await browser.newContext();
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  try {
    const address=server.address();if(!address || typeof address==='string')throw Error('Expected a local port');
    const url='http://127.0.0.1:'+address.port+'/session/edits';
    let artifact={revision:'1',text:'First draft paragraph.',previousText:undefined as string|undefined};
    await context.route('**/api/session/edits',r=>r.fulfill({json:{title:'Draft',artifact,questions:[],messages:[],status:'idle'}}));
    await context.route('**/api/session/edits/events',()=>{});
    const first=await context.newPage();await first.goto(url);await first.getByText('First draft paragraph.').waitFor();await first.close();
    artifact={revision:'4',text:'Added while away.\n\nNewest paragraph.',previousText:'Added while away.\n\nAn intermediate phrase.'};
    const page=await context.newPage();await page.goto(url);await page.getByRole('button',{name:/changes?$/}).click();
    const edits=page.locator('#brief-comparison');
    expect(await edits.locator('del').allTextContents()).toEqual(['First draft paragraph.']);
    expect(await edits.locator('ins').allTextContents()).toEqual(['Added while away.','Newest paragraph.']);
    await page.getByRole('button',{name:'Back to brief'}).click();await page.reload();
    await page.getByText('Newest paragraph.',{exact:true}).waitFor();
    expect(await page.getByRole('button',{name:/changes?$/}).count()).toBe(0);
  } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30_000);

browserTest('renders edited Markdown with readable styling in the brief and comparison', async()=>{
  const browser=await chromium.launch({executablePath});
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  const previousText='## Prior decision\n\n**Remove the old launch note.**';
  const text=[
    '## Owner decisions','', '**Cucumber scenario `API-RES-006` stays pending.**','',
    '*Status: confirmed by the owner.*','',
    '1. Keep the response contract.','   - Preserve the retry guard.','   - Keep the error code.','2. Record follow-up work.','',
    '| Check | Result |','| --- | --- |','| Replay | Pending |','',
    '[Read the plan](https://example.com/plan)',
  ].join('\n');
  try {
    const address=server.address();
    if(!address || typeof address==='string')throw Error('Expected a local port');
    for(const theme of ['light','dark'] as const){
      const page=await browser.newPage({colorScheme:theme,viewport:{width:1280,height:1000}});
      await page.route('**/api/session/markup',r=>r.fulfill({json:{
        title:'Disposable draft',artifact:{revision:'2',text,previousText},questions:[],messages:[],status:'idle',
      }}));
      await page.route('**/api/session/markup/events',()=>{});
      await page.goto('http://127.0.0.1:'+address.port+'/session/markup');
      for(const view of ['brief','comparison'] as const){
        if(view==='comparison')await page.getByRole('button',{name:/changes?$/}).click();
        const region=page.locator(view==='brief'?'#brief-document':'#brief-comparison');
        await region.getByRole('heading',{name:'Owner decisions',level:3}).waitFor({timeout:4_000});
        expect(await region.locator('strong code').textContent()).toBe('API-RES-006');
        expect(await region.locator('em').textContent()).toBe('Status: confirmed by the owner.');
        expect(await region.locator('ol > li > ul > li').allTextContents()).toEqual(['Preserve the retry guard.','Keep the error code.']);
        expect(await region.locator('ol > li').count()).toBe(2);
        expect(await region.getByRole('cell',{name:'Pending',exact:true}).count()).toBe(1);
        expect(await region.innerText()).not.toMatch(/Added:|Removed:|\*\*|^##/m);
        const heading=region.getByRole('heading',{name:'Owner decisions'});
        const style=await heading.evaluate(element=>{
          const canvas=document.createElement('canvas');
          canvas.width=canvas.height=1;
          const pixel=canvas.getContext('2d')!;
          const rgba=(color:string)=>{
            pixel.clearRect(0,0,1,1);
            pixel.fillStyle=color;
            pixel.fillRect(0,0,1,1);
            return Array.from(pixel.getImageData(0,0,1,1).data);
          };
          const foreground=rgba(getComputedStyle(element).color);
          let background=[255,255,255];
          const layers=[];
          const decorations=[];
          for(let node:Element|null=element;node;node=node.parentElement){
            const style=getComputedStyle(node);
            layers.push(rgba(style.backgroundColor));
            decorations.push(style.textDecorationLine);
          }
          for(const layer of layers.reverse()){
            const opacity=(layer[3] ?? 255)/255;
            background=background.map((value,index)=>(layer[index] ?? 0)*opacity+value*(1-opacity));
          }
          const luminance=(rgb:number[])=>rgb.slice(0,3).map(value=>value/255)
            .map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4)
            .reduce((sum,value,index)=>sum+value*([.2126,.7152,.0722][index] ?? 0),0);
          const levels=[luminance(foreground),luminance(background)];
          return {contrast:(Math.max(...levels)+.05)/(Math.min(...levels)+.05),decorations};
        });
        expect(style.contrast).toBeGreaterThanOrEqual(4.5);
        expect(style.decorations.join(' ')).not.toContain('underline');
        expect(await region.getByRole('link',{name:'Read the plan'}).evaluate(link=>getComputedStyle(link).textDecorationLine)).toContain('underline');
        const removed=region.getByRole('heading',{name:'Prior decision'});
        if(view==='comparison'){
          expect(await region.locator('del[aria-label="Removed"]').getByRole('heading',{name:'Prior decision'}).count()).toBe(1);
          expect(await region.locator('del').first().evaluate(node=>getComputedStyle(node).textDecorationLine)).toContain('line-through');
          expect(await region.locator('ins[aria-label="Added"]').count()).toBeGreaterThan(0);
        }else{
          expect(await removed.count()).toBe(0);
          expect(await region.locator('.brief-changed').count()).toBeGreaterThan(0);
        }
        const folder=process.env.OBVERSA_CHANGED_MARKDOWN_PROOF;
        if(folder)await page.screenshot({path:folder+'/'+theme+'-'+view+'.png',animations:'disabled',fullPage:true});
      }
      await page.close();
    }
  } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},30_000);

browserTest('reviews outcome evidence, reads a file on demand and confirms exact send-back instructions or PR edits',async()=>{
  const {execFileSync}=await import('node:child_process');
  const {mkdtemp,mkdir,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const repo=await mkdtemp(join(tmpdir(),'reviewed-export-'));
  const git=(...args:string[])=>execFileSync('git',args,{cwd:repo,encoding:'utf8'});
  git('init','--quiet');await mkdir(join(repo,'src'));await mkdir(join(repo,'tests'));
  await writeFile(join(repo,'src/export.ts'),'export function headers(fields: string[]) {\n  return fields.map(name => name.toUpperCase());\n}\n');
  git('add','.');const base=git('write-tree').trim();
  await writeFile(join(repo,'src/export.ts'),'export function headers(fields: string[]) {\n  // The source defines the names and their order.\n  return [...fields];\n}\n\nexport const delimiter = ",";\n');
  await writeFile(join(repo,'tests/export.test.ts'),'it("preserves column labels", () => {\n  expect(headers(["City"])).toEqual(["City"]);\n});\n');
  git('add','.');const tree=git('write-tree').trim();
  const entries=git('diff','--numstat',base,tree).trim().split('\n').map(row=>{const [a,r,path]=row.split('\t');return {path:path!,added:Number(a),removed:Number(r)};});
  const browser=await chromium.launch({executablePath});
  const server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
  try {
    const address=server.address();if(!address||typeof address==='string')throw Error('Expected local port');
    const page=await browser.newPage({viewport:{width:1180,height:820}});
    const title='Keep the original export labels',instruction='Keep empty columns too.\nPreserve source order.';
    const data={kind:'outcome',issueId:'LAB-2',title,status:'idle',artifact:{text:'# Export labels\n\nThe export keeps the original column names.',revision:'d2'},
      questions:[{id:'a',text:'Publish with the open date criterion?',settled:false}],messages:[{id:'original',role:'assistant',builderContext:'session',text:'The export uses the original labels.'},{id:'answer',role:'assistant',builderContext:'summary',text:'The export preserves the column names.'},{id:'owner-final',role:'owner',text:instruction}],prEditRequired:true,
      facts:{diff:{files:2,added:7,removed:1,entries},builds:2,reviewRounds:1,elapsedMs:720000,checks:'passed',unresolved:1,criteria:{met:2,total:3,entries:[{id:'Labels',status:'met',evidence:['Export tests passed with mixed-case column names.']},{id:'Date format',status:'open',evidence:['The expected date format is still undecided.']},{id:'Order',status:'met',evidence:['Export tests passed with ordered inputs.']}]},pr:{number:12,url:'https://example.invalid/pulls/12',state:'open'}}};
    const sent:unknown[]=[]; const reads:string[]=[];
    await page.route('**/api/session/outcome',r=>r.fulfill({json:data}));
    await page.route('**/api/session/outcome/events',()=>{});
    await page.route('**/api/session/outcome/diff?*',r=>{reads.push(new URL(r.request().url()).searchParams.get('path')!);return r.fulfill({body:git('diff',base,tree,'--',reads.at(-1)!),contentType:'text/plain'});});
    for(const name of ['approve','send-back'])await page.route('**/api/session/outcome/'+name,r=>{sent.push({name,...r.request().postDataJSON()});return r.fulfill({json:{...data,status:name==='approve'?'approved':'sent-back'}});});
    const url='http://127.0.0.1:'+address.port+'/session/outcome';
    const shot=async(name:string)=>{if(process.env.OBVERSA_BRIEF_BROWSER_PROOF)for(const theme of ['light','dark'] as const){await page.emulateMedia({colorScheme:theme});await page.screenshot({path:process.env.OBVERSA_BRIEF_BROWSER_PROOF+'/outcome-'+name+(theme==='dark'?'-dark':'')+'.png',animations:'disabled'});}};
    await page.goto(url);await page.getByRole('button',{name:'Approve',exact:true}).waitFor();
    await page.getByText('From the builder’s conversation.',{exact:true}).waitFor();
    await page.getByText('Continuing from the builder’s saved summary.',{exact:true}).waitFor();
    expect(reads).toEqual([]);expect(await page.locator('#outcome-files').textContent()).not.toContain('−0');await page.getByRole('link',{name:/#12/}).waitFor();await shot('review');expect(await page.locator('#outcome-facts').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);expect(await page.locator('#outcome-criteria summary').first().textContent()).toContain('Date format');await page.locator('#outcome-criteria summary').first().click();await page.getByText('The expected date format is still undecided.').waitFor();await shot('criterion');await page.locator('#outcome-criteria summary').first().click();
    await page.getByText('export.ts',{exact:false}).first().click();
    await page.locator('.diff-add').filter({hasText:'return [...fields];'}).waitFor();
    expect(await page.locator('.diff-remove').filter({hasText:'name.toUpperCase()'}).getAttribute('data-old')).toBe('2');
    expect(await page.locator('.diff-add').filter({hasText:'return [...fields];'}).getAttribute('data-new')).toBe('3');expect(reads).toEqual(['src/export.ts']);expect(await page.locator('#outcome-files pre').textContent()).not.toMatch(/diff --git |index |--- a\/|\+\+\+ b\//);await page.locator('#outcome-files pre').scrollIntoViewIfNeeded();await shot('file');
    await page.getByRole('button',{name:'Send back',exact:true}).click();
    const dialog=page.getByRole('dialog');expect(await dialog.getByRole('textbox').inputValue()).toBe(instruction);await dialog.getByRole('textbox').fill(instruction+'\nUse UTC.');await shot('send-back');
    await dialog.getByRole('button',{name:'Send back'}).click();await page.waitForURL('**/');
    expect(sent).toEqual([{name:'send-back',revision:'d2',messageId:'owner-final',instruction:instruction+'\nUse UTC.'}]);
    await page.goto(url);await page.getByRole('button',{name:'Approve',exact:true}).click();
    const approve=dialog.getByRole('button',{name:'Approve',exact:true});expect(await approve.isDisabled()).toBe(true);
    await dialog.getByRole('checkbox',{name:/update pull request/i}).check();await shot('approve');
    await approve.click();await page.waitForURL('**/');
    expect(sent.at(-1)).toEqual({name:'approve',revision:'d2',allowOpen:true,confirmPrEdit:true});
    const draft={...data,prEditRequired:false,facts:{...data.facts,pr:undefined}};
    await page.route('**/api/session/outcome',r=>r.fulfill({json:draft}));
    await page.goto(url);await page.getByRole('heading',{name:'Draft pull request description'}).waitFor();await shot('draft');
    const unsent=page.getByRole('textbox',{name:'Message',exact:true});
    await unsent.fill('Keep this outcome question for later.');
    await page.reload({waitUntil:'domcontentloaded'});
    await page.getByRole('heading',{name:'Draft pull request description'}).waitFor();
    expect(await unsent.inputValue()).toBe('Keep this outcome question for later.');
    expect(await page.locator('#brief-chat').textContent()).toContain('Keep empty columns too.');
    await page.getByRole('button',{name:'Approve',exact:true}).click();
    expect(await dialog.getByRole('checkbox').count()).toBe(0);await dialog.getByRole('button',{name:'Approve',exact:true}).click();await page.waitForURL('**/');
    expect(sent.at(-1)).toEqual({name:'approve',revision:'d2',allowOpen:true,confirmPrEdit:false});
  } finally {await rm(repo,{recursive:true,force:true});await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
},35_000);

browserTest('opens an outcome from the queue and delivers the exact description approved in the browser',async()=>{
  const {mkdtemp,rm,writeFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {createBriefSessions}=await import('../src/brief-session.js');
  const work=await mkdtemp(join(tmpdir(),'outcome-browser-')), issue='LAB-8',key='review-lab-8';
  const artifact=join(work,'description.md'),initial='# Support quiet exports\n\nExport all selected records.';
  await writeFile(artifact,initial);
  const output=process.env.OBVERSA_BRIEF_BROWSER_PROOF;
  const browser=await chromium.launch({executablePath});
  const context=await browser.newContext({viewport:{width:1100,height:760},...(output && {recordVideo:{dir:output,size:{width:1100,height:760}}})});
  let approved:string|undefined,reads=0;
  const open=createBriefSessions({directory:join(work,'sessions'),
    load:async requested=>requested===key?{kind:'outcome',issueId:issue,title:'Export the selected records',cwd:work,artifactPath:artifact,instructions:'Discuss this outcome.',questions:[],
      facts:{independentReview:[{source:'Architecture reviewer · discovery',findings:['The export could omit pending rows.']}],diff:{files:1,added:1,removed:0,entries:[{path:'src/export.ts',added:1,removed:0}]},checks:'passed'},diff:async path=>{expect(path).toBe('src/export.ts');reads++;return '+export const enabled = true;';}}:undefined,
    turn:async(_input,emit)=>{emit({type:'text',text:'Updated the description.'});await writeFile(artifact,initial+'\n\nPreserve column order.');},
    finish:async answer=>{expect(answer.decision).toBe('approve');approved=answer.artifact;}});
  const server=await serveOwnerQueue({list:async()=>approved?[]:[{status:'waiting',kind:'outcome',key,id:issue,title:'Export the selected records',since:new Date().toISOString()}],open:async()=>{throw Error('Unexpected terminal launch');},outcomeSession:open},{port:0});
  try {
    const addr=server.address();if(!addr||typeof addr==='string')throw Error('Expected local port');
    const page=await context.newPage();await page.goto('http://127.0.0.1:'+addr.port);
    await page.locator('[data-row=review-lab-8] .title').click();
    await page.getByRole('heading',{name:'Draft pull request description'}).waitFor();
    await page.getByText('Independent review',{exact:true}).click();
    await page.getByRole('heading',{name:'Architecture reviewer · discovery'}).waitFor();
    await page.getByText('The export could omit pending rows.',{exact:true}).waitFor();
    expect(reads).toBe(0);await page.locator('#outcome-files summary').click();await page.getByText('+export const enabled = true;',{exact:true}).waitFor();expect(reads).toBe(1);
    const input=page.getByRole('textbox',{name:'Message'});await input.fill('Add that the export preserves column order.');await input.press('Enter');
    await page.getByText('Preserve column order.',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Approve',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Approve'}).click();await page.waitForURL('**/');
    expect(approved).toBe(initial+'\n\nPreserve column order.');
    expect((await (await open(key))!.snapshot()).status).toBe('approved');
    const video=page.video();await context.close();if(output&&video)await video.saveAs(join(output,'outcome-session.webm'));
  } finally {await browser.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(work,{recursive:true,force:true});}
},35_000);

browserTest('reads a short brief separately from a long background and settles named topics',async()=>{
 const browser=await chromium.launch({executablePath}),server=await serveOwnerQueue({list:async()=>[],open:async()=>{}},{port:0});
 const address=server.address();if(!address||typeof address==='string')throw Error('Missing test port');
 const page=await browser.newPage({viewport:{width:1440,height:900},reducedMotion:'reduce'});
 const background='Recorded research line.\n'.repeat(1800);
 const question={id:'q1',text:'Keep the original labels?',recommendation:'Keep labels.',reason:'The export is already consumed.',forWhom:'Owner',references:['L12-14'],settled:false,answer:'',proposedAnswer:''};
 const state={status:'idle',artifact:{revision:'opaque-1',text:'',previousText:background},title:'Customer data export',issueId:'TEST-1',suggestedTopic:'q1',topic:'',questions:[question,{...question,id:'q2',text:'Include archived rows?'},{...question,id:'q3',text:'Include the creation date?'}],
   messages:[] as {id:string;role:string;text:string}[],brief:{outcome:'Customers can download their saved rows.',outcomeReferences:['L12-14'],
    criteria:Array.from({length:18},(_,i)=>({text:'Check customer case '+(i+1),evidence:'Inspect the exported row.'})),outOfScope:['Upload'],decisions:[],risks:[],references:[{id:'L12-14',title:'Export contract'}],background:{id:'all',title:'Background'}}};
 try{
  await page.route('**/api/session/demo/events',()=>{});
  state.artifact.text=JSON.stringify({...state.brief,questions:state.questions});
  await page.route('**/api/session/demo',r=>r.fulfill({json:state}));
  await page.route('**/api/session/demo/reference?*',r=>r.fulfill({body:r.request().url().endsWith('all')?background:'The exact retained passage.'}));
  await page.route('**/api/session/demo/topic',r=>{const {id,revision}=r.request().postDataJSON();expect(revision).toBe('opaque-1');state.topic=id;state.brief.outcome='Customers can download a single report.';state.artifact.text=JSON.stringify({...state.brief,questions:state.questions});state.messages=[{role:'assistant',id:'a',text:"I’ve started the discussion on **q1: Keep the original labels?**\n\n**Recommendation:** Keep the `productKey` labels (L12–14).\n\n**Change made:** I added a `proposedAnswer` to q1 in `owner-brief.json`. The question is still open."}];return r.fulfill({json:state});});
  await page.route('**/api/session/demo/question',r=>{const {action,answer}=r.request().postDataJSON();
    const question=state.questions.find(q=>q.id===r.request().postDataJSON().id)!;state.topic='';
    if(action==='reopen'){question.settled=false;question.proposedAnswer='Use display names.';}
    else{question.settled=true;question.answer=answer || (action==='accept'?question.proposedAnswer:question.recommendation);question.proposedAnswer='';}
    return r.fulfill({json:state});});
  await page.goto('http://127.0.0.1:'+address.port+'/session/demo');
  await page.locator('#brief-section-outcome').getByText(state.brief.outcome,{exact:false}).waitFor();
  expect(await page.locator('#brief-paper').innerText()).not.toContain('Recorded research line.');
  expect(await page.locator('#brief-changes').isVisible()).toBe(false);
  await page.getByRole('navigation',{name:'Brief contents'}).waitFor();
  await page.locator('#brief-section-outcome').getByRole('button',{name:'Export contract'}).click();
  await page.getByRole('dialog').getByText('The exact retained passage.').waitFor();await page.keyboard.press('Escape');
  const group=page.locator('#brief-section-questions');const first=group.locator('[data-id="q1"]');await first.getByRole('button',{name:question.text}).focus();await page.keyboard.press('Enter');
  await page.locator('#brief-topic').getByText('Topic: '+question.text).waitFor();
  const reply=page.locator('#brief-history .message-body');
  await reply.locator('code').getByText('productKey',{exact:true}).waitFor();
  expect(await reply.innerText()).not.toMatch(/q1|proposedAnswer|owner-brief|L12|I’ve started/);
  await reply.getByRole('button',{name:'Export contract'}).click();await page.getByRole('dialog').getByText('The exact retained passage.').waitFor();await page.keyboard.press('Escape');
  await first.getByText('For you',{exact:true}).waitFor();
  await page.locator('#brief-changes').click();const compared=await page.locator('#brief-comparison').innerText();expect(compared).toContain('Outcome: Customers can download a single report.');expect(compared).not.toMatch(/Recorded research line|\{\s*"/);await page.locator('#brief-changes').click();
  await first.getByRole('button',{name:'Mark as answered'}).click();await first.getByRole('button',{name:'Use the recommendation'}).click();
  await page.getByText('1 of 3 settled',{exact:true}).waitFor();await group.locator('summary').click();
  await group.getByRole('button',{name:'Reopen'}).click();await group.getByRole('button',{name:'Yes, settled',exact:true}).click();
  await group.locator('summary').click();await group.getByText('Use display names.',{exact:true}).waitFor();
  const next=group.getByText('Next',{exact:true});
  await group.locator('[data-id="q2"]').getByText('Next',{exact:true}).waitFor();
  await page.reload();
  await group.locator('[data-id="q2"]').getByText('Next',{exact:true}).waitFor();
  expect(await group.getByRole('button',{name:'Include archived rows?'}).getAttribute('aria-describedby')).toBe('brief-next-question');
  await group.getByRole('button',{name:'Include the creation date?'}).click();
  await group.locator('[data-id="q3"]').getByText('In discussion',{exact:true}).waitFor();
  expect(await next.count()).toBe(0);
  await page.setViewportSize({width:375,height:750});expect(await page.getByRole('tab').allTextContents()).toEqual(['Conversation','Brief']);
  await page.getByRole('tab',{name:'Brief'}).click();expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const third=group.locator('[data-id="q3"]');
  await third.getByRole('button',{name:'Mark as answered'}).click();
  await third.getByRole('button',{name:'Use the recommendation'}).click();
  const second=group.locator('[data-id="q2"]');
  await second.getByText('Next',{exact:true}).waitFor();
  await second.getByRole('button',{name:'Mark as answered'}).click();
  await second.getByRole('button',{name:'Use the recommendation'}).click();
  await page.getByText('3 of 3 settled',{exact:true}).waitFor();
  expect(await next.count()).toBe(0);
  state.status='agreed';await page.reload();
  await page.waitForURL('**/');
  expect(await next.isVisible()).toBe(false);
 }finally{await browser.close();server.closeAllConnections();server.close();}
},30000);
