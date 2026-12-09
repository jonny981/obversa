import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { ticketInbox } from '../src/ticket-inbox.js';

const worker = fileURLToPath(new URL('./project-plan-worker.ts', import.meta.url));
function execute(cwd: string, mode: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', worker, cwd, mode], { encoding: 'utf8', timeout: 10_000 });
}
it('reopens the same owner request after the worker dies during agreement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-crash-'));
  try {
    expect(execute(dir, 'kill').signal).toBe('SIGKILL');
    const inbox = await ticketInbox(dir, 'fixture')('A');
    const [request] = await inbox.callbacks.listPending();
    expect(request!.decisionText).toContain('Already delivered.');
    const resumed = execute(dir, 'resume');
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({status: 'paused', data: {requestId: request!.requestId, digest: request!.digest, decisionText: request!.decisionText}});
    expect(await readFile(join(dir, 'calls'), 'utf8')).toBe('review\n');
  } finally { await rm(dir, {recursive:true, force:true}); }
});
it.each(['empty','malformed','error'])('keeps the current plan and records the advisory %s failure',async mode=>{
  const dir = await mkdtemp(join(tmpdir(), 'plan-warning-'));
  try {
    const result = execute(dir, mode);
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout);
    expect(outcome).toMatchObject({status:'pass',data:{writes:[],warning:expect.stringContaining('current plan')}});
    const inbox = await ticketInbox(dir,'fixture')('A');
    expect(await inbox.callbacks.listPending()).toEqual([]);
    expect(await readFile(inbox.recordTo,'utf8')).toContain('current plan');
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it('keeps the plan without asking the reviewer when the delivered tree cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-missing-tree-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    const result = execute(dir, 'missing-tree');
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout);
    expect(outcome).toMatchObject({status: 'pass', data: {writes: [], warning: expect.stringContaining('could not read the delivered change')}});
    expect(outcome.data.warning).toMatch(/bad object|bad tree|not a tree/i);
    await expect(readFile(join(dir, 'calls'))).rejects.toMatchObject({code: 'ENOENT'});
    const inbox = await ticketInbox(dir, 'fixture')('A');
    expect(await inbox.callbacks.listPending()).toEqual([]);
    expect(await readFile(inbox.recordTo, 'utf8')).toContain('could not read the delivered change');
  } finally { await rm(dir, {recursive: true, force: true}); }
});


it('continues the current plan without a callback or tracker change when the reviewer proposes nothing',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'plan-no-change-'));
  try{
    const result=execute(dir,'keep-current');
    expect(result.status,result.stderr).toBe(0);
    const outcome=JSON.parse(result.stdout);
    expect(outcome).toMatchObject({status:'pass',data:{writes:[],answers:{}}});
    expect(outcome.data.warning).toBeUndefined();
    expect(await (await ticketInbox(dir,'fixture')('A')).callbacks.listPending()).toEqual([]);
    expect(await readFile(join(dir,'calls'),'utf8')).toBe('review\n');
  }finally{await rm(dir,{recursive:true,force:true});}
});
