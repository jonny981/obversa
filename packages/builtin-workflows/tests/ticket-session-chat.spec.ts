import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { joinTicketSession } from '../src/ticket-session.js';
import { openSessionFinish } from '../src/session-finish.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

vi.mock('../src/session-finish.js', () => ({ openSessionFinish: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn: vi.fn() }));
vi.mock('node:readline/promises', () => ({ createInterface: vi.fn() }));
const cleanup: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(cleanup.splice(0).map(dir => rm(dir,{recursive:true,force:true}))); });

it.each(['finish','exited','interrupted'])('records only the chosen outcome when the chat ends by %s', async mode => {
  const dir = await mkdtemp(join(tmpdir(),'outcome-finish-')); cleanup.push(dir);
  const tty = [process.stdin,process.stdout].map(stream => Object.getOwnPropertyDescriptor(stream,'isTTY'));
  for(const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,'isTTY',{value:true,configurable:true});
  const logs = vi.spyOn(console,'log').mockImplementation(()=>{});
  const saved = vi.fn(async () => {});
  const agent = Object.assign(new EventEmitter(),{kill: vi.fn(()=>{agent.emit('close',null);return true;})});
  const question = vi.fn(async()=>'/finish stop');
  vi.mocked(createInterface).mockReturnValue({question,close:()=>{}} as unknown as ReturnType<typeof createInterface>);
  vi.mocked(openSessionFinish).mockImplementation(async options => ({
    notice:'Wait for the reply to finish.', statusLineSettings:'{}',
    mcpConfig:'{"mcpServers":{}}', close:async()=>{},
    finished:mode==='finish' ? new Promise<void>(resolve=>setImmediate(async()=>{
      await options.commit(options.parse('send-back Preserve the date.'), {shownText:[]});resolve();
    })) : new Promise<void>(()=>{}),
  }));
  vi.mocked(spawn).mockImplementation((...args)=>{
    expect(args[1]).toContain('Read,mcp__session_finish__finish');
    if (mode!=='finish') setImmediate(()=>agent.emit('close',mode==='exited'?0:null));
    return agent as unknown as ReturnType<typeof spawn>;
  });
  try {
    const page=mode==='finish' ? '# Owner outcome\n\nEight criteria passed.\n' : undefined;
    const task=joinTicketSession(dir,'The checked bytes.',saved,undefined,'exact patch',page);
    if(mode==='interrupted'){ await expect(task).rejects.toThrow(/still waiting/); expect(saved).not.toHaveBeenCalled(); }
    else if(mode==='exited'){ expect(await task).toBe('pending'); expect(saved).not.toHaveBeenCalled(); expect(question).not.toHaveBeenCalled(); }
    else {
      await task;
      expect(await readFile(join(dir,'outcome.md'),'utf8')).toBe(page);
      expect(await readFile(join(dir,'reviewed.diff'),'utf8')).toBe('exact patch');
      expect(logs.mock.calls[0]?.[0]).toBe(page);
      expect(logs.mock.calls[0]?.[0]).not.toContain('The checked bytes.');
      expect(logs.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(spawn).mock.invocationCallOrder[0]!);
      expect(saved).toHaveBeenCalledWith({decision:'send_back',instructions:'Preserve the date.'});
      expect(question).toHaveBeenCalledTimes(0);
      expect(agent.kill).toHaveBeenCalledTimes(mode==='finish'?1:0);
      expect(logs.mock.calls.filter(([text])=>String(text).startsWith('Recorded '))).toHaveLength(1);
    }
  } finally {
    for(const [i,stream] of [process.stdin,process.stdout].entries()) {
      if(tty[i]) Object.defineProperty(stream,'isTTY',tty[i]!);
      else Reflect.deleteProperty(stream,'isTTY');
    }
  }
});
