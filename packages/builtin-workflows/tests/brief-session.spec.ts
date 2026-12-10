import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createBriefSessions } from '../src/brief-session.js';

it('shares durable turns and accepts only the exact draft after open-question confirmation', async () => {
  const dir=await mkdtemp(join(tmpdir(),'brief-session-'));
  const artifactPath=join(dir,'draft.md');
  let finishTurn!:()=>void;
  const pause=new Promise<void>(resolve=>{finishTurn=resolve;});
  const finish=vi.fn(async()=>{});
  const load=async()=>({title:'CSV brief',issueId:'LAB-1',cwd:dir,artifactPath,initialArtifact:'# Draft',
    instructions:'Discuss the brief.',questions:[{id:'q1',text:'Keep headers?'}]});
  try{
    const open=createBriefSessions({directory:dir,load,finish,turn:async(_input,emit)=>{
      emit({type:'text',text:'I will check.'});
      await pause;
      await writeFile(artifactPath,'# CSV with headers');
      emit({type:'activity',text:'Edited the brief'});
    }});
    const one=(await open('pending'))!,two=(await open('pending'))!;
    const first=await one.snapshot();
    expect(first.artifact.text).toBe('# Draft');
    expect(first.issueId).toBe('LAB-1');
    await one.turn({requestId:'first',text:'Keep headers.'});
    await expect(two.turn({requestId:'second',text:'Race'})).rejects.toThrow(/reply/);
    expect((await two.snapshot()).messages.map(row=>row.text)).toEqual(['Keep headers.','I will check.']);
    finishTurn();
    await expect.poll(async()=>(await two.snapshot()).status).toBe('idle');
    const latest=await two.snapshot();
    expect(latest.artifact.previousText).toBe('# Draft');
    expect(latest.messages.at(-1)?.edit).toEqual({count:1,revision:latest.artifact.revision,start:2,end:18,previousText:'Draft',text:'CSV with headers'});
    await expect(one.agree({revision:first.artifact.revision,allowOpen:true})).rejects.toThrow(/changed/);
    await expect(one.agree({revision:latest.artifact.revision})).rejects.toThrow(/open/);
    await two.agree({revision:latest.artifact.revision,allowOpen:true});
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({artifact:'# CSV with headers',revision:latest.artifact.revision}));
    expect((await (await open('pending'))!.snapshot()).status).toBe('agreed');
  }finally{finishTurn();await rm(dir,{force:true,recursive:true});}
});

it('loads a cut-off turn from disk and continues without duplicating the owner message',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'brief-session-recovery-'));
  try{
    const turn=vi.fn(async(_input,emit)=>{if(turn.mock.calls.length===1)throw Error('CLI exited');emit({type:'text',text:'Done.'});});
    const options={directory:dir,load:async()=>({title:'Fixture',cwd:dir,artifactPath:join(dir,'draft.md'),instructions:'Read.',questions:[],initialArtifact:'Brief'}),turn,finish:async()=>{}};
    const first=(await createBriefSessions(options)('x'))!;
    await first.turn({requestId:'one',text:'Review'});
    await expect.poll(async()=>(await first.snapshot()).status).toBe('interrupted');
    const resumed=(await createBriefSessions(options)('x'))!;
    await resumed.continue({requestId:'resume'});
    await expect.poll(async()=>(await resumed.snapshot()).status).toBe('idle');
    expect((await resumed.snapshot()).messages.filter(row=>row.role==='owner')).toHaveLength(1);
  }finally{await rm(dir,{force:true,recursive:true});}
});

it('retries the frozen finish when the queue no longer has the issue', async () => {
  const dir=await mkdtemp(join(tmpdir(),'brief-finish-recovery-'));
  let waiting=true;
  const finish=vi.fn(async()=>{if(waiting){waiting=false;throw Error('Back end stopped after accepting the exact bytes.');}});
  const load=async()=>waiting?{title:'Fixture',cwd:dir,artifactPath:join(dir,'draft.md'),instructions:'Read.',
    questions:[{id:'q',text:'Is it ready?'}],questionsForArtifact:()=>[{id:'q',text:'Is it ready?',settled:true}],initialArtifact:'Brief'}:undefined;
  try{
    const options={directory:dir,load,turn:async()=>{},finish};
    const original=(await createBriefSessions(options)('x'))!;
    const before=await original.snapshot();
    expect(before.questions[0]?.settled).toBe(true);
    const { revision }=before.artifact;
    await expect(original.agree({revision})).rejects.toThrow(/stopped/);
    const reopened=(await createBriefSessions(options)('x'))!;
    expect((await reopened.snapshot()).pendingDecision).toBe('agree');
    expect((await reopened.agree({revision})).status).toBe('agreed');
    expect(finish.mock.calls[0]).toEqual(finish.mock.calls[1]);
  }finally{await rm(dir,{force:true,recursive:true});}
});

it.runIf(process.platform !== 'win32')('stops an orphaned print-mode turn before replacing it', async () => {
  const { spawn }=await import('node:child_process');
  const { createHash }=await import('node:crypto');
  const dir=await mkdtemp(join(tmpdir(),'brief-orphan-'));
  const bin=join(dir,'fake-claude.mjs'), artifactPath=join(dir,'draft.md');
  const id='00000000-0000-4000-8000-000000000009';
  const file=join(dir,createHash('sha256').update('fixture').digest('hex')+'.json');
  await writeFile(bin,'#!'+process.execPath+'\nsetInterval(()=>{},1000);\n',{mode:0o700});
  const old=spawn(bin,['-p','--output-format','stream-json','--resume',id],{stdio:'ignore'});
  const closed=new Promise<void>(resolve=>old.once('close',()=>resolve()));
  try{
    await writeFile(file,JSON.stringify({snapshot:{title:'A brief',status:'working',artifact:{text:'Draft',revision:'old'},questions:[],messages:[]},
      claude:{id,started:true},pid:2_147_483_646,requests:{},lastText:'Original question'}));
    const open=createBriefSessions({directory:dir,load:async()=>({title:'A brief',cwd:dir,artifactPath,initialArtifact:'Draft',questions:[],instructions:'Read.'}),
      turn:async()=>{expect(old.signalCode).toBe('SIGTERM');},finish:async()=>{}});
    const handle=(await open('fixture'))!;
    await expect.poll(async()=>(await handle.snapshot()).status).toBe('interrupted');
    await closed;
    await handle.continue({requestId:'retry'});
    await expect.poll(async()=>(await handle.snapshot()).status).toBe('idle');
  }finally{old.kill('SIGKILL');await closed;await rm(dir,{recursive:true,force:true});}
});

it('keeps the turn held until the interrupted worker has stopped', async () => {
  const dir=await mkdtemp(join(tmpdir(),'brief-interrupted-'));
  let stopped!:()=>void;
  const closed=new Promise<void>(resolve=>{stopped=resolve;});
  let signal:AbortSignal|undefined;
  try {
    const session=(await createBriefSessions({directory:dir,load:async()=>({
      title:'A brief',cwd:dir,artifactPath:join(dir,'draft.md'),initialArtifact:'Draft',questions:[],instructions:'Read.',
    }),turn:async(_input,emit,abort)=>{signal=abort;emit({type:'text',text:'Partial reply'});await closed;},finish:async()=>{}})('x'))!;
    await session.turn({requestId:'1',text:'Review'});
    await expect.poll(()=>signal).toBeDefined();
    await session.interrupt();
    expect(signal?.aborted).toBe(true);
    await expect(session.turn({requestId:'2',text:'Too soon'})).rejects.toThrow(/reply/);
    stopped();
    await expect.poll(async()=>(await session.snapshot()).status).toBe('interrupted');
    expect((await session.snapshot()).messages.at(-1)?.text).toBe('Partial reply');
  } finally {stopped();await rm(dir,{recursive:true,force:true});}
});

it.each([false,true])('validates reviewed diff paths and follows automatic publication setting %s', async publicationAutomatic => {
  const dir=await mkdtemp(join(tmpdir(),'outcome-session-'));
  const path=join(dir,'description.md');
  const url='https://github.com/example/tools/pull/19';
  const diff=vi.fn(async()=>'+ New paragraph');
  const finish=vi.fn(async()=>{});
  try{
    await writeFile(path,'Original description');
    const open=createBriefSessions({directory:dir,turn:async()=>{},finish,load:async()=>({
      title:'Export outcome',kind:'outcome',cwd:dir,artifactPath:path,instructions:'Discuss.',questions:[],
      publicationAutomatic,existingPr:{url,originalText:'Original description'},
      facts:{diff:{files:1,added:1,removed:0,entries:[
        {path:'docs/guide.md',added:1,removed:0},{path:'../private.txt',added:1,removed:0},
      ]}},diff,
    })});
    const session=(await open('outcome'))!;
    const initial=await session.snapshot();
    expect(initial).toMatchObject({kind:'outcome',facts:{diff:{files:1}},prEditRequired:false});
    await expect(session.diff!('../private.txt')).rejects.toThrow(/reviewed/);
    await expect(session.diff!('docs/guide.md')).resolves.toBe('+ New paragraph');
    expect(diff).toHaveBeenCalledExactlyOnceWith('docs/guide.md');
    await writeFile(path,'Edited description');
    const changed=await session.snapshot();
    expect(changed.prEditRequired).toBe(true);
    await expect(session.approve!({revision:initial.artifact.revision,confirmPrEdit:true})).rejects.toThrow(/changed/);
    if(!publicationAutomatic)await expect(session.approve!({revision:changed.artifact.revision})).rejects.toThrow(/pull request/);
    expect(finish).not.toHaveBeenCalled();
    expect((await session.approve!({revision:changed.artifact.revision,confirmPrEdit:!publicationAutomatic})).status).toBe('approved');
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({decision:'approve',artifact:'Edited description',
      prEdit:{url,originalRevision:initial.artifact.revision}}));
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('only sends back the last confirmed owner message on the displayed outcome revision', async () => {
  const dir=await mkdtemp(join(tmpdir(),'outcome-send-back-'));
  const finish=vi.fn(async()=>{});
  try{
    const session=(await createBriefSessions({directory:dir,turn:async()=>{},finish,load:async()=>({
      title:'Export outcome',kind:'outcome',cwd:dir,artifactPath:join(dir,'description.md'),
      instructions:'Discuss.',questions:[],initialArtifact:'Description',
    })})('outcome'))!;
    await session.turn({requestId:'first',text:'Earlier question.'});
    await expect.poll(async()=>(await session.snapshot()).status).toBe('idle');
    await session.turn({requestId:'latest',text:'Keep the export header.\nCheck the example.'});
    await expect.poll(async()=>(await session.snapshot()).status).toBe('idle');
    const {artifact:{revision}}=await session.snapshot();
    await expect(session.sendBack!({revision,messageId:'first'})).rejects.toThrow(/last.*message/);
    await expect(session.sendBack!({revision:'stale',messageId:'latest'})).rejects.toThrow(/changed/);
    expect(finish).not.toHaveBeenCalled();
    expect((await session.sendBack!({revision,messageId:'latest'})).status).toBe('sent-back');
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({decision:'send-back',revision,instruction:'Keep the export header.\nCheck the example.'}));
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('freezes the edited send-back instruction before retrying the same decision', async () => {
  const dir=await mkdtemp(join(tmpdir(),'outcome-edited-send-back-'));
  let selected=true;
  const finish=vi.fn(async()=>{if(selected){selected=false;throw Error('Stopped before acknowledging.');}});
  try {
    const open=createBriefSessions({directory:dir,turn:async()=>{},finish,load:async()=>({
      title:'Outcome',kind:'outcome',cwd:dir,artifactPath:join(dir,'draft.md'),initialArtifact:'Exact description',instructions:'Read.',questions:[],
    })});
    const session=(await open('x'))!;
    await session.turn({requestId:'last',text:'Original message'});
    await expect.poll(async()=>(await session.snapshot()).status).toBe('idle');
    const {artifact:{revision}}=await session.snapshot();
    await expect(session.sendBack!({revision,messageId:'last',instruction:'  '})).rejects.toThrow(/instruction/);
    const input={revision,messageId:'last',instruction:'Keep the heading.\n\nCheck punctuation.  '};
    await expect(session.sendBack!(input)).rejects.toThrow(/Stopped/);
    const reopened=(await open('x'))!;
    await expect(reopened.sendBack!({...input,instruction:'Different text'})).rejects.toThrow(/saved instruction/);
    expect((await reopened.sendBack!({revision,messageId:'last'})).status).toBe('sent-back');
    expect(finish.mock.calls[0]).toEqual(finish.mock.calls[1]);
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({instruction:input.instruction}));
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('keeps local edits and requires the exact newly compared pull request description after a race', async () => {
  const dir=await mkdtemp(join(tmpdir(),'outcome-pr-conflict-'));
  const { BriefPrConflictError }=await import('../src/brief-session.js');
  const path=join(dir,'draft.md');
  let published='Previously published';
  const url='https://github.com/example/tools/pull/17';
  const finish=vi.fn(async()=>{if(finish.mock.calls.length===1){
    published='Another reviewer added context';
    throw new BriefPrConflictError(published);
  }});
  try {
    const open=createBriefSessions({directory:dir,turn:async()=>{},finish,load:async()=>({
      title:'Outcome',kind:'outcome',cwd:dir,artifactPath:path,initialArtifact:published,instructions:'Read.',
      questions:[],existingPr:{url,originalText:published},
    })});
    const first=(await open('x'))!;
    const before=await first.snapshot();
    await writeFile(path,'Local edits');
    const {artifact:{revision}}=await first.snapshot();
    await expect(first.approve!({revision,confirmPrEdit:true})).rejects.toThrow(/pull request/i);
    const next=(await open('x'))!;
    const state=await next.snapshot();
    expect(state.artifact.text).toBe('Local edits');
    expect(state.prConflict).toMatchObject({originalText:before.artifact.text,latestText:published});
    await expect(next.approve!({revision,confirmPrEdit:true})).rejects.toThrow(/compare/i);
    await expect(next.approve!({revision,confirmPrEdit:true,prRevision:before.artifact.revision})).rejects.toThrow(/compare/i);
    expect((await next.approve!({revision,confirmPrEdit:true,prRevision:state.prConflict!.latestRevision})).status).toBe('approved');
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({prEdit:{url,originalRevision:state.prConflict!.latestRevision}}));
  }finally{await rm(dir,{recursive:true,force:true});}
});

it.each([false,true])('edits the latest owner turn and retries its reply (shared brief %s)', async keepBriefSession => {
  const directory = await mkdtemp(join(tmpdir(), 'brief-reply-edit-'));
  const turn = vi.fn<import('../src/brief-session.js').BriefTurn>(async (input, emit) => {
    emit({ type: 'started' });
    emit({ type: 'activity', text: 'Reading the draft', detail: 'Read the current brief.' });
    emit({ type: 'text', text: 'Answer to ' + input.text });
  });
  const open = () => createBriefSessions({
    directory, load: async () => ({ cwd: directory, artifactPath: join(directory, 'draft.md'), initialArtifact: 'Draft',
      kind:'brief', keepBriefSession, title: 'A brief', questions: [], instructions: 'Discuss.' }), turn, finish: async () => {},
  })('edit');
  try {
    const session = (await open())!;
    await session.turn({ requestId: 'first', text: 'Keep dates.' });
    await expect.poll(async () => (await session.snapshot()).status).toBe('idle');
    const [owner, reply] = (await session.snapshot()).messages;
    expect(owner?.canEdit).toBe(true);
    expect(reply?.steps).toEqual([{ label: 'Reading the draft', detail: 'Read the current brief.' }]);
    expect(reply?.canRetry).toBe(true);
    await session.edit!({ messageId: owner!.id, requestId: 'edit', text: 'Keep local dates.' });
    await expect.poll(async () => (await session.snapshot()).status).toBe('idle');
    await session.edit!({ messageId: owner!.id, requestId: 'edit', text: 'Keep local dates.' });
    await expect(session.retry!({ messageId: reply!.id, requestId: 'stale' })).rejects.toThrow(/latest/);
    const after = await ((await open())!).snapshot();
    expect(after.messages.map(message => message.text)).toEqual(['Keep local dates.', 'Answer to Keep local dates.']);
    await session.retry!({ messageId: after.messages.at(-1)!.id, requestId: 'retry' });
    await expect.poll(async () => (await session.snapshot()).status).toBe('idle');
    expect(turn.mock.calls.map(([input]) => [input.text, input.operation, input.resume])).toEqual([
      ['Keep dates.', undefined, false], ['Keep local dates.', 'edit', keepBriefSession], ['Keep local dates.', 'retry', keepBriefSession],
    ]);
    expect((await session.snapshot()).messages).toHaveLength(2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('sends back a saved owner replacement without requiring a chat turn or allowing stale approval',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'outcome-replacement-')),finish=vi.fn(async()=>{});
  const instruction='Keep the documented field name.';
  try{
    const session=(await createBriefSessions({directory:dir,turn:async()=>{throw Error('Unexpected turn');},finish,load:async()=>({
      title:'Export outcome',kind:'outcome',cwd:dir,artifactPath:join(dir,'description.md'),instructions:'Discuss.',questions:[],initialArtifact:'Description',
      facts:{decisions:{asked:0,decided:[],pendingOverrides:[instruction]}},
    })})('outcome'))!;
    const {artifact:{revision}}=await session.snapshot();
    await expect(session.approve!({revision})).rejects.toThrow(/replacement/);
    await expect(session.sendBack!({revision,messageId:'saved-owner-replacement',instruction:'Something else.'})).rejects.toThrow(/last.*message/);
    expect((await session.sendBack!({revision,messageId:'saved-owner-replacement',instruction})).status).toBe('sent-back');
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({decision:'send-back',instruction}));
  }finally{await rm(dir,{recursive:true,force:true});}
});


it.each(['session','summary'] as const)('keeps a builder outcome read-only and identifies its %s context across restarts',async mode=>{
  const dir=await mkdtemp(join(tmpdir(),'outcome-builder-'));
  try{
    const id='00000000-0000-4000-8000-000000000073';
    const builderConversation=mode==='session'?{sessionId:id}:{summary:'I traced the rate gate before the connector.'};
    const turn=vi.fn(async(_input,emit)=>{emit({type:'started'});emit({type:'text',text:'The rate gate runs first.'});});
    const source={kind:'outcome' as const,title:'Explain the change',cwd:dir,artifactPath:join(dir,'draft.md'),instructions:'Answer the owner.',questions:[]};
    const options={directory:dir,load:async()=>({...source,builderConversation}),turn,finish:async()=>{}};
    const first=(await createBriefSessions(options)('outcome'))!;
    await first.turn({requestId:'1',text:'What ran first?'});
    await expect.poll(async()=>(await first.snapshot()).status).toBe('idle');
    const follow=(await createBriefSessions(options)('outcome'))!;
    await follow.turn({requestId:'2',text:'Why?'});
    await expect.poll(async()=>(await follow.snapshot()).status).toBe('idle');
    const [a,b]=turn.mock.calls.map(call=>call[0]);
    expect(a.readOnlyCode).toBe(true);
    expect(b.sessionId).toBe(a.sessionId);
    expect(b.resume).toBe(true);
    expect(a.resume).toBe(mode==='session');
    expect((await follow.snapshot()).messages.filter(msg=>msg.role==='assistant').map(msg=>msg.builderContext)).toEqual([mode,mode]);
    if(mode==='session')expect(a.sessionId).toBe(id);
    else{
      expect(a.instructions).toContain(builderConversation.summary);
      expect((await first.snapshot()).messages.find(msg=>msg.role==='assistant')?.builderContext).toBe('summary');
      expect(b.instructions).not.toContain(builderConversation.summary);
    }
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('retries a missing builder conversation once from its saved summary and keeps the replacement for later turns',async()=>{
  const { MissingBuilderSessionError }=await import('../src/brief-session.js');
  const dir=await mkdtemp(join(tmpdir(),'missing-builder-'));
  try{
    const id='00000000-0000-4000-8000-000000000073';
    const load=async()=>({kind:'outcome' as const,title:'Export',cwd:dir,artifactPath:join(dir,'draft.md'),
      instructions:'Explain the change.',questions:[],builderConversation:{sessionId:id,summary:'The export uses UTC.'}});
    const turn=vi.fn(async(input,emit)=>{
      if(input.sessionId===id)throw new MissingBuilderSessionError();
      emit({type:'started'});emit({type:'text',text:'UTC'});
    });
    const open=createBriefSessions({directory:dir,load,turn,finish:async()=>{}});
    const outcome=(await open('result'))!;
    await outcome.turn({requestId:'1',text:'Which timezone?'});
    await expect.poll(async()=>(await outcome.snapshot()).status).toBe('idle');
    await outcome.turn({requestId:'2',text:'Why?'});
    await expect.poll(async()=>(await outcome.snapshot()).status).toBe('idle');
    const calls=turn.mock.calls.map(([input])=>input);
    expect(calls.map(c=>c.resume)).toEqual([true,false,true]);
    expect(calls.every(c=>c.readOnlyCode)).toBe(true);
    expect(calls[1].text).toBe('Which timezone?');
    expect(calls[1].instructions).toContain('The export uses UTC.');
    expect(calls[1].sessionId).toBe(calls[2].sessionId);
    expect(calls[2].instructions).not.toContain('The export uses UTC.');
    expect((await outcome.snapshot()).messages.filter(m=>m.role==='assistant').map(m=>m.builderContext)).toEqual(['summary','summary']);
  }finally{await rm(dir,{recursive:true,force:true});}
});

it.each([true,false])('retries the saved owner prompt after a sign-in failure (legacy=%s)',async legacy=>{
 const dir=await mkdtemp(join(tmpdir(),'saved-owner-retry-')),seen:string[]=[];
 const ids:string[]=[];
 let sharedId:string|undefined;
 const original='Preserve both lines.\nUse the owner’s exact words.';
 try{
  const open=createBriefSessions({directory:dir,load:async()=>({claudeSessionId:sharedId,keepBriefSession:true,cwd:dir,artifactPath:join(dir,'draft'),title:'A brief',questions:[],instructions:'Read.'}),finish:async()=>{},
    turn:async(input,emit)=>{seen.push(input.text);ids.push(input.sessionId);emit({type:'started'});
      if(seen.length===1){if(legacy)emit({type:'text',text:'Not logged in · Please run /login'});throw Error(legacy?'Claude could not finish this turn.':'Claude is not signed in.');}
      emit({type:'text',text:'Reply to the saved message.'});
    }});
  const h=(await open('k'))!;await h.turn({requestId:'original',text:original});
  await expect.poll(async()=>(await h.snapshot()).retryOwnerMessage).toBe(true);
  // The terminal may have saved its conversation before the page reopened.
  sharedId=legacy?'bbf76629-efcb-4433-9dea-0cd1a6a316c0':ids[0];
  const reopened=(await open('k'))!;await reopened.continue({requestId:'retry'});
  await expect.poll(async()=>(await reopened.snapshot()).status).toBe('idle');
  expect(ids[1]).toBe(sharedId);
  expect(seen).toEqual([original,original]);
  expect((await reopened.snapshot()).messages.map(({role,id,text})=>[role,role==='owner'?id:'agent',text])).toEqual([
    ['owner','original',original],['assistant','agent','Reply to the saved message.']]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
