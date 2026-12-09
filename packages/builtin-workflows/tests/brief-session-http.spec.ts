import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBriefSessions, type BriefFinish } from '../src/brief-session.js';
import { serveOwnerQueue } from '../src/owner-queue-server.js';

it('reconnects to a saved reply and keeps an old tab from accepting a changed brief', async () => {
  const root = await mkdtemp(join(tmpdir(),'brief-http-'));
  const file = join(root,'draft.md');
  await writeFile(file,'Keep the original labels.');
  const accepted: BriefFinish[] = [];
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  const briefSession = createBriefSessions({
    directory:root, load:async key=>key === 'brief/1' ? {cwd:root,title:'Export reports',artifactPath:file,instructions:'Discuss the report.',questions:[]} : undefined,
    turn:async (_input,emit) => { emit({type:'text',text:'Saving the new draft.'}); await done; },
    finish:async decision=>{accepted.push(decision);}
  });
  const server = await serveOwnerQueue({briefSession,list:async()=>[],open:async()=>{}},{port:0});
  const controller = new AbortController();
  try {
    const address=server.address();
    if (!address || typeof address === 'string') throw Error('Expected HTTP address');
    const origin = 'http://127.0.0.1:' + address.port;
    const url = origin + '/api/session/brief%2F1';
    const post = (action:string,body:unknown) => fetch(url+'/'+action,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)});
    const original = await (await fetch(url)).json();
    expect((await post('turn',{text:'Add an archive column.',requestId:'first'})).status).toBe(200);
    const stream = await fetch(url+'/events',{signal:controller.signal});
    const reader = stream.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('event: snapshot');
    expect(first).toContain('Saving the new draft.');
    expect((await post('turn',{text:'Competing turn',requestId:'second'})).status).toBe(409);
    await writeFile(file,'Keep the original labels and add an archive column.');
    release();
    let updated;
    await expect.poll(async () => {
      updated=await (await fetch(url)).json();
      return updated.status;
    }).toBe('idle');
    expect((await post('agree',{revision:original.artifact.revision,allowOpen:false})).status).toBe(409);
    expect(accepted).toEqual([]);
    const shown=await (await fetch(url)).json();
    expect((await post('agree',{revision:shown.artifact.revision,allowOpen:false})).status).toBe(200);
    expect(accepted.map(d=>d.artifact)).toEqual(['Keep the original labels and add an archive column.']);
  } finally {
    release(); controller.abort(); server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(root,{recursive:true,force:true});
  }
});

it('serves structured question controls and only the named reference text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'structured-brief-http-'));
  const briefSession = createBriefSessions({
    directory: root,
    load: async key => key === 'structured' ? {
      cwd: root, title: 'Export reports', artifactPath: join(root, 'draft.json'), instructions: 'Discuss the report.', questions: [],
      initialArtifact: JSON.stringify({ outcome: 'Export reports.', questions: [{ id: 'q', text: 'Keep totals?', recommendation: 'Yes' }] }),
      structuredBrief: { references: [{ id: 'sheet', title: 'Example sheet', text: 'Totals are in column D.' }] },
    } : undefined,
    turn: async (_input, emit) => { emit({ type: 'text', text: 'Keep totals for comparison.' }); },
    finish: async () => {},
  });
  const server = await serveOwnerQueue({ briefSession, list: async () => [], open: async () => {} }, { port: 0 });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected HTTP address');
    const origin = 'http://127.0.0.1:' + address.port;
    const url = origin + '/api/session/structured';
    const post = (action: string, body: unknown) => fetch(url + '/' + action, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const initial = await (await fetch(url)).json();
    expect(initial.brief.references).toEqual([{ id: 'sheet', title: 'Example sheet' }]);
    expect(await (await fetch(url + '/reference?id=sheet')).text()).toBe('Totals are in column D.');
    expect((await fetch(url + '/reference?id=unknown')).ok).toBe(false);
    const revision = initial.artifact.revision;
    const topic = await post('topic', { id: 'q', revision, requestId: 'topic' });
    expect(topic.status).toBe(200);
    expect((await topic.json()).topic).toBe('q');
    await expect.poll(async () => (await (await fetch(url)).json()).status).toBe('idle');
    const answer = await post('question', { id: 'q', revision, action: 'recommendation' });
    expect(answer.status).toBe(200);
    expect((await answer.json()).questions[0]).toMatchObject({ answer: 'Yes', settled: true });
    expect((await post('question', { id: 'q', revision, action: 'reopen' })).status).toBe(409);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
