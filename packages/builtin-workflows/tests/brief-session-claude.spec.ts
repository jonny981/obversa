import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { claudeBriefTurn } from '../src/brief-session-claude.js';

it('streams real CLI wire frames and resumes without switching the session',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'brief-claude-cli-'));
  const bin=join(dir,'fake-claude.mjs');
  const id='00000000-0000-4000-8000-000000000007';
  try{
    await writeFile(bin,'#!'+process.execPath+'\n'+[
      "import { appendFileSync } from 'node:fs';",
      "const args=process.argv.slice(2); let prompt=''; for await(const item of process.stdin)prompt+=item;",
      "appendFileSync('calls.jsonl',JSON.stringify({args,prompt,apiKey:process.env.ANTHROPIC_API_KEY})+'\\n');",
      "const session_id=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1];",
      "console.log(JSON.stringify({type:'system',subtype:'init',session_id}));",
      "console.log(JSON.stringify({type:'stream_event',event:{type:'message_start',message:{model:'main-stream-model'}},session_id}));",
      "console.log(JSON.stringify({type:'stream_event',parent_tool_use_id:'child',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Child secret'}},session_id:'child-run'}));",
      "console.log(JSON.stringify({type:'assistant',parent_tool_use_id:'child',message:{model:'child-model',content:[{type:'text',text:'Child secret'}]},session_id:'child-run'}));",
      "console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hello'}},session_id}));",
      "console.log(JSON.stringify({type:'assistant',message:{model:'main-answer-model',content:[{type:'text',text:'Hello'}]},session_id}));",
      "console.log(JSON.stringify({type:'result',subtype:'success',session_id}));",
    ].join('\n'),{mode:0o700});
    const userSettingsFile=join(dir,'settings.json'),standingInstructionsFile=join(dir,'CLAUDE.md');
    await writeFile(userSettingsFile,'{}');
    await writeFile(standingInstructionsFile,'Your standing instructions.');
    const run=claudeBriefTurn({executable:bin,userSettingsFile,standingInstructionsFile,
      args:['--restricted','--tools','','--strict-mcp-config','--permission-mode','dontAsk'],
      env:{ANTHROPIC_API_KEY:'never pass this to the CLI'}});
    const base={sessionId:id,cwd:dir,instructions:'Read the draft.',artifactPath:join(dir,'draft.md'),text:'Question',settings:{model:'fable[1m]',effort:'xhigh' as const}};
    const events:unknown[]=[];
    for(const resume of [false,true])await run({...base,resume},event=>events.push(event),new AbortController().signal);
    const readOnly=claudeBriefTurn({executable:bin,args:['--tools','Read,Edit,Bash','--dangerously-skip-permissions','--mcp-config','mutable.json','--add-dir',dir]});
    await readOnly({...base,resume:true,readOnlyCode:true},()=>{},new AbortController().signal);
    const editDraft=claudeBriefTurn({executable:bin,allowDraftEdits:true});
    await editDraft({...base,resume:true,readOnlyCode:true},()=>{},new AbortController().signal);
    const calls=(await readFile(join(dir,'calls.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const editable=calls.pop()!.args as string[];
    expect(editable[editable.indexOf('--allowedTools')+1]).toBe('Read,Grep,Glob,Edit(/'+base.artifactPath+'),Write(/'+base.artifactPath+')');
    await expect(editDraft({...base,artifactPath:dir+'/**',resume:true,readOnlyCode:true},()=>{},new AbortController().signal)).rejects.toThrow('literal absolute draft path');
    const restricted=calls.pop()!.args as string[];
    expect(restricted.slice(restricted.indexOf('--tools')+1,restricted.indexOf('--tools')+2)).toEqual(['Read,Grep,Glob']);
    expect(restricted).toContain('--restricted');
    expect(restricted).toContain('--strict-mcp-config');
    expect(restricted[restricted.indexOf('--add-dir')+1]).toBe(dir);
    expect(restricted).not.toContain('--dangerously-skip-permissions');
    expect(restricted).not.toContain('--mcp-config');
    expect(restricted.join(' ')).not.toMatch(/Edit|Bash/);
    expect(calls.map(call=>call.args.includes('--resume'))).toEqual([false,true]);
    expect(calls.every(call=>call.prompt.endsWith('Question')&&!call.apiKey)).toBe(true);
    for(const {args} of calls){
      for(const [flag,value] of [['--model','fable[1m]'],['--effort','xhigh'],['--setting-sources','user,project'],
        ['--settings',userSettingsFile],['--append-system-prompt-file',standingInstructionsFile],['--permission-mode','dontAsk']])
        expect(args[args.indexOf(flag)+1]).toBe(value);
      expect(args).toContain('--restricted');
      expect(args).toContain('--strict-mcp-config');
    }
    const executions=events.filter(event=>(event as {type:string}).type==='execution');
    expect(executions.at(-1)).toEqual({type:'execution',execution:{requestedModel:'fable[1m]',effort:'xhigh',model:'main-answer-model'}});
    expect(JSON.stringify(executions)).not.toContain('child-model');
    expect(events.filter(event=>(event as {type:string}).type==='text')).toEqual([{type:'text',text:'Hello'},{type:'text',text:'Hello'}]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('recognises the missing conversation response only for an unstarted resume of that session',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'missing-claude-'));
  try{
    const bin=join(dir,'missing.mjs'), id='00000000-0000-4000-8000-000000000007';
    await writeFile(bin,'#!'+process.execPath+'\n'+
      'const id='+JSON.stringify(id)+';console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,num_turns:0,session_id:id,errors:["No conversation found with session ID: "+id]}));',{mode:0o700});
    const input={sessionId:id,cwd:dir,instructions:'Read.',artifactPath:join(dir,'draft.md'),text:'Question'};
    const turn=claudeBriefTurn({executable:bin});
    const { MissingBuilderSessionError }=await import('../src/brief-session.js');
    await expect(turn({...input,resume:true},()=>{},new AbortController().signal)).rejects.toBeInstanceOf(MissingBuilderSessionError);
    await expect(turn({...input,resume:false},()=>{},new AbortController().signal)).rejects.toThrow('Claude could not finish this turn.');
  }finally{await rm(dir,{recursive:true,force:true});}
});

it('keeps the CLI sign-in diagnostic out of the assistant answer',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'brief-login-')),id='00000000-0000-4000-8000-000000000008',bin=join(dir,'cli.mjs');
 try{
  const frames=[{type:'system',subtype:'init',session_id:id},{type:'assistant',session_id:id,error:'authentication_failed',message:{model:'<synthetic>',content:[{type:'text',text:'Not logged in · Please run /login'}]}}];
  await writeFile(bin,'#!'+process.execPath+'\n'+frames.map(f=>'console.log('+JSON.stringify(JSON.stringify(f))+');').join('\n'),{mode:0o700});
  const events:unknown[]=[];
  await expect(claudeBriefTurn({executable:bin})({sessionId:id,resume:false,cwd:dir,instructions:'Read.',artifactPath:'',text:'Hello'},e=>events.push(e),new AbortController().signal)).rejects.toThrow('Claude is not signed in.');
  expect(events).toEqual([{type:'started'}]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
