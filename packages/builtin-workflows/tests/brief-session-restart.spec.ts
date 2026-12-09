import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';

it.runIf(process.platform !== 'win32')('recovers the saved reply after the real queue process dies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'brief-http-restart-'));
  const code = join(dir, 'worker.mts');
  const bin = join(dir, 'fixture-claude.mjs');
  const artifact = join(dir, 'brief.md');
  const processes: { child: ChildProcess; closed: Promise<void> }[] = [];
  const src = (file: string) => new URL('../src/' + file, import.meta.url).href;
  try {
    await writeFile(bin, '#!' + process.execPath + '\n' + [
      "import { writeFileSync } from 'node:fs';",
      "const args=process.argv.slice(2); for await(const _ of process.stdin){}",
      "const resume=args.includes('--resume'); const session_id=args[args.indexOf(resume?'--resume':'--session-id')+1];",
      "const send=(v)=>console.log(JSON.stringify({...v,session_id}));",
      "send({type:'system',subtype:'init'});",
      "if(!resume)writeFileSync(" + JSON.stringify(artifact) + ",'Draft during first reply');",
      "send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:resume?'Completed after restart.':'Saved partial reply.'}}});",
      "if(!resume){setInterval(()=>{},1_000);}else send({type:'result',subtype:'success'});",
    ].join('\n'), { mode: 0o700 });
    await writeFile(code, [
      "import { serveOwnerQueue } from " + JSON.stringify(src('owner-queue-server.ts')) + ";",
      "import { createBriefSessions } from " + JSON.stringify(src('brief-session.ts')) + ";",
      "import { claudeBriefTurn } from " + JSON.stringify(src('brief-session-claude.ts')) + ";",
      "const api=createBriefSessions({directory:" + JSON.stringify(dir) +
        ",load:async key=>key==='x'?{title:'Fixture brief',cwd:" + JSON.stringify(dir) + ",artifactPath:" + JSON.stringify(artifact) +
        ",initialArtifact:'Initial draft',questions:[],instructions:'Read.'}:undefined,turn:claudeBriefTurn({executable:" +
        JSON.stringify(bin) + "}),finish:async()=>{}});",
      "const server=await serveOwnerQueue({list:async()=>[],open:async()=>{},briefSession:api},{port:0});",
      "console.log('http://127.0.0.1:'+server.address().port);",
    ].join('\n'));
    async function start() {
      const child = spawn(process.execPath, ['--import', 'tsx', code], { stdio: ['ignore', 'pipe', 'inherit'] });
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      processes.push({ child, closed });
      const lines = createInterface({ input: child.stdout! });
      const [url] = await lines[Symbol.asyncIterator]().next().then(row => [row.value as string | undefined]);
      lines.close();
      if (!url) throw Error('Disposable queue process did not start.');
      return { child, closed, url };
    }
    const first = await start();
    const read = (url: string) => fetch(url + '/api/session/x').then(response => response.json());
    const post = (url: string, action: string, body: unknown) => fetch(url + '/api/session/x/' + action, {
      method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post(first.url, 'turn', { requestId: 'first', text: 'Keep headers.' })).status).toBe(200);
    await expect.poll(async () => (await read(first.url)).messages.at(-1).text).toBe('Saved partial reply.');
    first.child.kill('SIGKILL');
    await first.closed;
    const restarted = await start();
    await expect.poll(async () => (await read(restarted.url)).status).toBe('interrupted');
    const recovered = await read(restarted.url);
    expect(recovered.messages.map((row: {text:string}) => row.text)).toEqual(['Keep headers.', 'Saved partial reply.']);
    expect(recovered.artifact.text).toBe('Draft during first reply');
    expect((await post(restarted.url, 'continue', { requestId: 'continue' })).status).toBe(200);
    await expect.poll(async () => (await read(restarted.url)).status).toBe('idle');
    const done = await read(restarted.url);
    expect(done.messages.map((row: {text:string}) => row.text)).toEqual(['Keep headers.', 'Saved partial reply.', 'Completed after restart.']);
    if (process.env.BRIEF_SESSION_RESTART_PROOF) await writeFile(process.env.BRIEF_SESSION_RESTART_PROOF, JSON.stringify({
      queueProcesses: [first.child.pid, restarted.child.pid], exitSignal: first.child.signalCode,
      recovered: { status: recovered.status, messages: recovered.messages, artifact: recovered.artifact.text },
      afterContinue: { status: done.status, messages: done.messages },
    }, null, 2) + '\n');
  } finally {
    for (const { child, closed } of processes) { child.kill('SIGTERM'); await closed; }
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);
