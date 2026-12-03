import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openSessionFinish } from '../src/session-finish.js';

afterEach(() => vi.unstubAllEnvs());

async function fixture(options: { longPath?: boolean; expiresInMs?: number; commit?: (answer:string, evidence: {shownText:readonly string[]}) => Promise<void> } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'finish-host-')));
  const cwd = options.longPath ? join(root, 'deep-directory-'.repeat(14)) : root;
  await mkdir(cwd,{recursive:true});
  const sessionId = randomUUID();
  const home = join(cwd, 'claude-config');
  vi.stubEnv('CLAUDE_CONFIG_DIR', home);
  const slug = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
  const project = join(home, 'projects', options.longPath ? slug.slice(0,200) + '-nativehash' : slug);
  const transcript = join(project, sessionId + '.jsonl');
  await mkdir(project, { recursive: true });
  const old = { sessionId, cwd, isSidechain: false, type: 'user', uuid: randomUUID(),
    message: { role: 'user', content: '<command-message>finish</command-message>\n<command-name>/finish</command-name>\n<command-args>approve</command-args>' } };
  await writeFile(transcript, JSON.stringify(old) + '\n');
  const commit = vi.fn(options.commit ?? (async () => {}));
  const host = await openSessionFinish({ cwd, sessionId, command: 'Forward $ARGUMENTS as typed.', commit,
    expiresInMs: options.expiresInMs,
    parse: args => {
      if (/^(approve|stop|send-back \S[\s\S]*|)$/.test(args)) return args;
      throw Error('Unsupported decision');
    },
  });
  expect(JSON.parse(host.statusLineSettings).statusLine.command).toContain(host.notice);
  expect(host.notice).toContain('/finish runs after');
  const config = JSON.parse(host.mcpConfig).mcpServers.session_finish.env;
  const command = await readFile(join(cwd, '.claude/commands/finish.md'),'utf8');
  const marker = command.match(/obversa-finish:[0-9a-f]+/)![0];
  const post = (args:string, key=config.OBVERSA_FINISH_TOKEN) => new Promise<number>((resolve,reject) => {
    const call = request({ socketPath:config.OBVERSA_FINISH_SOCKET, method:'POST', path:'/finish',
      headers:{ authorization:'Bearer '+key, 'content-type':'application/json' } }, response => {
      response.resume();
      response.on('end',() => resolve(response.statusCode!));
    });
    call.on('error',reject);
    call.end(JSON.stringify({ arguments:args }));
  });
  const append = async (rows:object[]) => appendFile(transcript, rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const typed = (args:string, fields:Record<string,unknown> = {}) => {
    const uuid=randomUUID();
    return [
      { ...old, uuid, message:{role:'user',content:'<command-message>finish</command-message>\n<command-name>/finish</command-name>'+(args ? '\n<command-args>'+args+'</command-args>' : '')},...fields },
      { ...old, uuid:randomUUID(), isMeta:true, parentUuid:uuid, message:{role:'user',content:[{type:'text',text:'Forward '+args+'\n'+marker}]},...fields },
    ];
  };
  const close = async () => { await host.close(); await rm(root,{recursive:true,force:true}); };
  return { host, typed, append, commit, post, close, commandPath: join(cwd,'.claude','commands','finish.md') };
}

it('requires a newly typed slash command, its native expansion and the exact tool arguments', async () => {
  const f=await fixture();
  try {
    expect(await f.post('approve')).toBe(409);
    await f.append(f.typed('approve',{type:'assistant'}));
    expect(await f.post('approve')).toBe(409);
    await f.append(f.typed('approve',{isSidechain:true}));
    expect(await f.post('approve')).toBe(409);
    await f.append(f.typed('approve',{sessionId:randomUUID()}));
    expect(await f.post('approve')).toBe(409);
    await f.append(f.typed('approve').slice(0,1));
    expect(await f.post('approve')).toBe(409);
    expect(f.commit).not.toHaveBeenCalled();

    const args='send-back keep "quotes", $literal, & text';
    await f.append(f.typed(args));
    expect(await f.post('approve')).toBe(409);
    expect(await f.post(args,'wrong token')).toBe(403);
    expect(await f.post(args)).toBe(200);
    await f.host.finished;
    expect(f.commit).toHaveBeenCalledExactlyOnceWith(args,{shownText:[]});
    expect(await f.post(args)).toBe(409);
  } finally { await f.close(); }
});

it('rejects a tool result and a subsequent ordinary user message that supersedes the command', async () => {
  const f=await fixture();
  try {
    const typed=f.typed('approve');
    await f.append([typed[0]!, { ...typed[1], message:{role:'user',content:[{type:'tool_result',content:'obversa-finish:approved'}]} }]);
    expect(await f.post('approve')).toBe(409);
    await f.append([...f.typed('approve'), { ...typed[0], uuid:randomUUID(), message:{role:'user',content:'Wait'} }]);
    expect(await f.post('approve')).toBe(409);
    expect(f.commit).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it('does not finish when the host says the candidate is stale', async () => {
  const f=await fixture({ commit:async () => { throw Error('Candidate moved'); } });
  try {
    await f.append(f.typed('approve'));
    expect(await f.post('approve')).toBe(409);
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('approve',{shownText:[]});
  } finally { await f.close(); }
});

it('accepts a bare finish in a brief session and rejects expired panes', async () => {
  const fresh=await fixture();
  try {
    await fresh.append(fresh.typed(''));
    expect(await fresh.post('')).toBe(200);
    expect(fresh.commit).toHaveBeenCalledExactlyOnceWith('',{shownText:[]});
  } finally { await fresh.close(); }
  const expired=await fixture({expiresInMs:1});
  try {
    await expired.append(expired.typed('approve'));
    await new Promise(resolve=>setTimeout(resolve,20));
    expect(await expired.post('approve')).toBe(409);
    expect(expired.commit).not.toHaveBeenCalled();
  } finally { await expired.close(); }
});


it('rejects a pane whose command has been replaced and passes only text shown before a valid finish', async () => {
  const f=await fixture();
  try {
    const before=f.typed('')[0]!;
    await f.append([
      {...before,type:'assistant',uuid:randomUUID(),message:{role:'assistant',content:[{type:'text',text:'Shown brief'}]}},
      ...f.typed(''),
      {...before,type:'assistant',uuid:randomUUID(),message:{role:'assistant',content:[{type:'text',text:'After the slash'}]}},
    ]);
    expect(await f.post('')).toBe(200);
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('',{shownText:['Shown brief']});
  } finally { await f.close(); }
  const old=await fixture();
  try {
    await old.append(old.typed('approve'));
    await writeFile(old.commandPath,'New pane owns the command');
    expect(await old.post('approve')).toBe(409);
    expect(old.commit).not.toHaveBeenCalled();
  } finally { await old.close(); }
});


it('verifies a transcript in Claude’s shortened project directory', async () => {
  const f=await fixture({longPath:true});
  try {
    await f.append(f.typed('approve'));
    expect(await f.post('approve')).toBe(200);
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('approve',{shownText:[]});
  } finally { await f.close(); }
});
