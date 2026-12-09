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
    const calls=(await readFile(join(dir,'calls.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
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
