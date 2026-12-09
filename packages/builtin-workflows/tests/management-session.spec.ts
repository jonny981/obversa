import { it, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagementSession } from '../src/management-session.js';

it('rechecks a record before acting and retains the confirmed pin across restart', async () => {
  const directory=await mkdtemp(join(tmpdir(),'management-records-'));
  let text='Waiting for a brief.';
  const open=()=>createManagementSession({directory,instructions:'Explain factory records.',read:async()=>({sources:[{id:'item-1',title:'Item 1',text,sessionKey:'brief-1'}]}),
    turn:async (_input,emit)=>emit({type:'text',text:'The brief is waiting. [record:item-1]\n[[propose:pin:item-1]]\n[[open-session:item-1]]'})});
  try {
    const session=open();
    await session.turn({text:'Show the record',requestId:'first'});
    await expect.poll(async()=>(await session.snapshot()).status).toBe('idle');
    const first=(await session.snapshot()).proposals[0]!;
    expect(first.status).toBe('pending');
    text='Ready for review.';
    const stale=await session.decide({id:first.id,revision:first.revision,accept:true});
    expect(stale.proposals[0]?.status).toBe('stale');
    expect(stale.pinnedSources).toEqual([]);
    await session.turn({text:'Pin the revised record',requestId:'second'});
    await expect.poll(async()=>(await session.snapshot()).proposals.length).toBe(2);
    const next=(await session.snapshot()).proposals[1]!;
    await session.decide({id:next.id,revision:next.revision,accept:true});
    expect((await open().snapshot()).pinnedSources).toEqual(['item-1']);
  } finally {await rm(directory,{recursive:true,force:true});}
});

it('records an owner confirmation for a disconnected action without running it', async () => {
  const directory = await mkdtemp(join(tmpdir(),'management-preview-'));
  try {
    const session = createManagementSession({
      directory, instructions:'Explain the issue.',
      read:async()=>({sources:[{id:'item',title:'Issue',text:'Waiting. [[propose:delete:item]]'}]}),
      turn:async(_input,emit)=>emit({type:'text',text:'The issue is waiting. [record:item]\n[[propose:stop:item]]'}),
    });
    await session.turn({text:'Show me a stop proposal.',requestId:'preview'});
    await expect.poll(async()=>(await session.snapshot()).proposals.length).toBe(1);
    const [card] = (await session.snapshot()).proposals;
    expect(card!.action).toBe('Stop work');
    const confirmed = await session.decide({id:card!.id,revision:card!.revision,accept:true});
    expect(confirmed.proposals.map(p=>p.status)).toEqual(['confirmed-preview']);
    expect(confirmed.pinnedSources).toEqual([]);
    expect((await session.record('item'))?.text).toContain('Waiting.');
  } finally { await rm(directory,{recursive:true,force:true}); }
});
