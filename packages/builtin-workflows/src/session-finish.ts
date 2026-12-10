import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, chmod, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

interface FinishOptions<T> {
  restoreCommand?:boolean;
  readonly cwd: string;
  readonly sessionId: string;
  /** Project slash command body that calls mcp__session_finish__finish. */
  readonly command: string;
  readonly parse: (args: string) => T;
  /** Revalidate and write the exact issue decision to the host's durable storage. */
  readonly commit: (answer: T, evidence: { readonly shownText: readonly string[] }) => Promise<void>;
  readonly expiresInMs?: number;
}

interface TranscriptLine {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly uuid?: string;
  readonly parentUuid?: string;
  readonly type?: string;
  readonly isSidechain?: boolean;
  readonly isMeta?: boolean;
  readonly message?: { readonly role?: string; readonly content?: string | readonly { readonly type?: string; readonly text?: string }[] };
}

const commandLine = /^<command-message>finish<\/command-message>\n<command-name>\/finish<\/command-name>(?:\n<command-args>([\s\S]*)<\/command-args>)?$/u;

async function readTranscript(path: string): Promise<string> {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function readSessionTranscript(projects: string, project: string, id: string): Promise<string> {
  const filename = id + '.jsonl';
  const direct = project.length <= 255 ? await readTranscript(join(projects,project,filename)) : '';
  if (direct || project.length <= 200) return direct;
  const prefix = project.slice(0,200) + '-';
  let folders;
  try { folders = await readdir(projects,{withFileTypes:true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  // Claude keeps the first 200 characters and appends a short hash. Read only
  // this active session UUID under matching project names, never another log.
  const matching = await Promise.all(folders
    .filter(folder=>folder.isDirectory() && folder.name.startsWith(prefix) && /^[a-z0-9]+$/iu.test(folder.name.slice(prefix.length)))
    .map(folder=>readTranscript(join(projects,folder.name,filename))));
  const found = matching.filter(Boolean);
  if (found.length > 1) throw Error('The active Claude session has more than one transcript.');
  return found[0] ?? '';
}

function typedFinish(lines: TranscriptLine[], cwd: string, id: string, marker: string) {
  const current = lines.filter(row => row.sessionId === id && row.cwd === cwd && row.isSidechain === false);
  const last = current.findLast(row => row.type === 'user' && row.message?.role === 'user' && row.isMeta !== true &&
    (typeof row.message.content === 'string' || row.message.content?.some(part => part.type !== 'tool_result')));
  if (!last?.uuid || typeof last.message?.content !== 'string') return undefined;
  const parsed = commandLine.exec(last.message.content);
  if (!parsed) return undefined;
  // Native slash expansion is a separate user-meta record linked to the
  // typed turn. A mention in assistant text, a pasted wrapper, or a tool
  // result alone cannot produce this pair.
  const expanded = current.slice(current.indexOf(last) + 1).some(row => row.type === 'user' &&
    row.message?.role === 'user' && row.isMeta === true && row.parentUuid === last.uuid &&
    Array.isArray(row.message.content) && row.message.content.some(part => part.type === 'text' && part.text?.includes(marker)));
  return expanded ? { args: (parsed[1] ?? '').trim(), commandIndex: lines.indexOf(last) } : undefined;
}

// Standalone stdio server for Claude. It relays one structured call to the
// host over its private Unix socket. No shell and no command arguments from
// the owner or model are evaluated as code.
const transport = String.raw`
const http = require('node:http');
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin });
function finish(args) {
  return new Promise((resolve, reject) => {
    const call = http.request({
      socketPath: process.env.OBVERSA_FINISH_SOCKET,
      path: '/finish', method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.OBVERSA_FINISH_TOKEN, 'content-type': 'application/json' },
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', part => { text += part; });
      response.on('end', () => resolve({ content:[{ type:'text', text }], isError:response.statusCode !== 200 }));
    });
    call.on('error', reject);
    call.end(JSON.stringify(args));
  });
}
input.on('line', async line => {
  let packet;
  try { packet = JSON.parse(line); } catch { return; }
  if (packet.id === undefined) return;
  const reply = { jsonrpc:'2.0', id:packet.id };
  if (packet.method === 'initialize') reply.result = {
    protocolVersion:packet.params.protocolVersion, capabilities:{tools:{}}, serverInfo:{name:'session_finish',version:'1'},
  };
  else if (packet.method === 'ping') reply.result = {};
  else if (packet.method === 'tools/list') reply.result = { tools:[{
    name:'finish', description:'Submit the exact /finish command the owner typed in this pane.',
    inputSchema:{ type:'object', properties:{ arguments:{type:'string'} }, required:['arguments'], additionalProperties:false },
  }] };
  else if (packet.method === 'tools/call' && packet.params.name === 'finish') {
    try { reply.result = await finish(packet.params.arguments); }
    catch { reply.result = { content:[{type:'text',text:'The session is no longer accepting decisions.'}], isError:true }; }
  } else reply.error = { code:-32601, message:'Method not found' };
  process.stdout.write(JSON.stringify(reply) + '\n');
});
`;

export async function openSessionFinish<T>(options: FinishOptions<T>): Promise<{
  readonly mcpConfig: string;
  readonly notice: string;
  readonly statusLineSettings: string;
  readonly finished: Promise<void>;
  close(): Promise<void>;
}> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(options.sessionId)) {
    throw Error('An interactive finish command requires a Claude session ID.');
  }
  const cwd = await realpath(options.cwd);
  const project = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const transcript = () => readSessionTranscript(projects,project,options.sessionId);
  const before = await transcript();
  const nonce = randomBytes(24).toString('hex');
  const marker = 'obversa-finish:' + nonce;
  const commands = join(cwd, '.claude', 'commands');
  await mkdir(commands, { recursive: true, mode: 0o700 });
  if (await realpath(commands) !== commands) throw Error('The finish command must stay in the session folder.');
  const command = join(commands, 'finish.md');
  const prior=options.restoreCommand?await readFile(command).catch(e=>{if(e.code==='ENOENT')return undefined;throw e;}):undefined;
  const commandSource = options.command.trimEnd() + '\n\nSession marker: ' + marker + '\n';
  const stagedCommand = join(commands, '.' + nonce + '.tmp');
  await writeFile(stagedCommand, commandSource, { flag: 'wx', mode: 0o600 });
  await rename(stagedCommand,command);

  const temp = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'obversa-fin-'));
  const socket = join(temp, 'request.sock');
  const token = randomBytes(32).toString('hex');
  const deadline = options.expiresInMs === undefined ? Infinity : Date.now() + options.expiresInMs;
  let state: 'waiting' | 'writing' | 'finished' | 'closed' = 'waiting';
  let complete!: () => void;
  const finished = new Promise<void>(resolve => { complete = resolve; });
  const server = createServer(async (request, response) => {
    response.setHeader('Connection','close');
    if (request.method !== 'POST' || request.url !== '/finish' || request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(403).end('This tool belongs to a different session.');
      return;
    }
    if (state !== 'waiting' || Date.now() >= deadline) {
      response.writeHead(409).end('This pane has expired or already recorded an answer.');
      return;
    }
    state = 'writing';
    try {
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of request) {
        bytes += part.length;
        if (bytes > 1024 * 1024) throw Error('The finish arguments are too long.');
        parts.push(part);
      }
      const input = JSON.parse(Buffer.concat(parts).toString('utf8')) as { arguments?: unknown } | null;
      if (await readFile(command,'utf8') !== commandSource) throw Error('This pane was replaced by a newer session.');
      const file = await transcript();
      const lines = file.startsWith(before) ? file.slice(before.length).trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line) as TranscriptLine) : [];
      const typed = typedFinish(lines,cwd,options.sessionId,marker);
      if (!typed || typeof input?.arguments !== 'string' || input.arguments.trim() !== typed.args ||
          state !== 'writing' || Date.now() >= deadline) {
        throw Error('Use the exact /finish command typed by the owner in this pane.');
      }
      const prior = before.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as TranscriptLine);
      const shownText = [...prior,...lines.slice(0,typed.commandIndex)]
        .filter(row=>row.sessionId===options.sessionId && row.cwd===cwd && row.isSidechain===false
          && !row.isMeta && row.type==='assistant' && row.message?.role==='assistant')
        .map(row=>Array.isArray(row.message?.content) ? row.message.content.filter(part=>part.type==='text')
          .map(part=>part.text).join('') : (row.message?.content as string | undefined) ?? '');
      await options.commit(options.parse(typed.args),{shownText});
      state = 'finished';
      if (response.destroyed) complete();
      else {
        response.once('finish', complete);
        response.once('close', complete);
        response.writeHead(200).end('Recorded the owner’s decision.');
      }
    } catch (error) {
      if (state === 'writing') state = 'waiting';
      response.writeHead(409).end((error as Error).message);
    }
  });
  try {
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject);
      server.listen(socket,resolve);
    });
    await chmod(socket,0o600);
  } catch (error) {
    server.close();
    await rm(temp,{recursive:true,force:true});
    throw error;
  }
  const mcpConfig = JSON.stringify({mcpServers:{session_finish:{
    command:process.execPath, args:['--eval',transport],
    env:{OBVERSA_FINISH_SOCKET:socket,OBVERSA_FINISH_TOKEN:token},
  }}});
  let cleanup: Promise<void> | undefined;
  const notice = 'While Claude replies, /finish runs after the reply ends.';
  const statusLineSettings = JSON.stringify({ statusLine: { type: 'command', command: "printf '%s\\n' '" + notice + "'" } });
  return {
    mcpConfig, finished, notice, statusLineSettings,
    close() {
      state = 'closed';
      return cleanup ??= new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }).then(async () => {
        await rm(temp,{recursive:true,force:true});
        if(options.restoreCommand && await readFile(command,'utf8').catch(()=>undefined)===commandSource){
          if(prior)await writeFile(command,prior);else await rm(command);
        }
      });
    },
  };
}
