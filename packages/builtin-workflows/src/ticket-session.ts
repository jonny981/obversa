import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createCallbackGate, kickback, type JobContext, type JsonValue, type Outcome } from '@obversa/runtime';
import { openSessionFinish } from './session-finish.js';
import type { OwnerQueueSession } from './owner-queue.js';
import type { TicketCandidate } from './ticket-delivery.js';

type Answer = { decision: 'approve' | 'stop' } | { decision: 'send_back'; instructions: string };
const guidance = 'Type /finish approve, /finish send-back followed by your instructions, or /finish stop.';

export function finishOutcome(line: string): Answer {
  const command = line.trim();
  if (command === '/finish approve') return { decision: 'approve' };
  if (command === '/finish stop') return { decision: 'stop' };
  const instructions = /^\/finish send-back\s+([\s\S]+)$/.exec(command)?.[1]?.trim();
  if (instructions) return { decision: 'send_back', instructions };
  throw new Error(guidance);
}

export async function reviewTicketOutcome(candidate: TicketCandidate, evidence: string, gate: string, ctx: JobContext): Promise<Outcome> {
  if (!ctx.callbacks) throw new Error('Outcome review requires a stored callback client.');
  const reviewed = ctx.needs?.reviewed?.data as { builderReport?: string } | undefined;
  const outcome = reviewed?.builderReport?.trim().split('\n').find(line => line.trim())?.trim().slice(0, 180);
  const request = createCallbackGate({
    gateId: gate, gateVersion: 2, decisionText: evidence, input: { kind: 'ticket-outcome', ...candidate, ...(outcome && { outcome }) },
    responseSchema: { type: 'object', properties: {
      decision: { type: 'string', enum: ['approve', 'send_back', 'stop'] },
      instructions: { type: 'string' },
    }, required: ['decision'], additionalProperties: false, anyOf: [
      { properties: { decision: { type: 'string', enum: ['approve', 'stop'] } } },
      { properties: { decision: { type: 'string', enum: ['send_back'] }, instructions: { type: 'string', pattern: '\\S' } }, required: ['instructions'] },
    ] },
  });
  const history = () => ctx.callbacks!.history(request.requestId);
  let events = await history();
  if (!events.some(event => event.kind === 'callback-submitted')) {
    await ctx.callbacks.post(request);
    events = await history();
  }
  while (ctx.onCallback === 'wait' && !ctx.signal.aborted && events.at(-1)?.kind !== 'callback-superseded'
    && !events.some(event => event.kind === 'callback-submitted')) {
    try { await delay(500, undefined, { signal: ctx.signal }); }
    catch (error) { if (!ctx.signal.aborted) throw error; }
    events = await history();
  }
  const submitted = events.findLast(event => event.kind === 'callback-submitted');
  if (!submitted || submitted.kind !== 'callback-submitted') {
    return { status: 'paused', summary: 'Waiting for outcome review of ' + candidate.ticket, data: request };
  }
  const answer = submitted.response as Answer;
  if (answer.decision === 'approve') return { status: 'pass', summary: 'Approved ' + candidate.tree, data: answer };
  if (answer.decision === 'send_back' && answer.instructions?.trim()) return kickback('build', answer.instructions.trim());
  return { status: 'fail', summary: 'Stopped outcome review of ' + candidate.ticket, data: answer };
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function ticketSessionCommand(runner: string, ticket: string, request: string, verb: 'open' | 'join'): string {
  return ['pnpm', '--dir', process.cwd(), 'exec', 'tsx', runner, 'session', verb, ticket, request].map(quote).join(' ');
}

export async function openTicketSession(command: string, directory: string, opener: 'cmux' | 'terminal' = 'cmux', focus = true): Promise<string> {
  const message = opener === 'cmux' ? await openTicketPane(command, directory, focus) : undefined;
  return message ?? 'Open the outcome session in a terminal:\n' + command;
}

export interface OwnerSessionLaunch {
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  readonly directory: string;
}

interface SessionReceipt {
  token: string;
  state: OwnerQueueSession['state'];
  at: number;
  pid?: number;
  terminal?: number;
  pane?: string;
  message?: string;
}

const sessionReceipt = (directory: string) => join(directory, 'owner-session.json');
export const ownerSessionCommand = ({ command, cwd }: OwnerSessionLaunch) => 'cd -- ' + quote(cwd) + ' && ' + command.map(quote).join(' ');
async function savedSession(directory: string): Promise<SessionReceipt | undefined> {
  try { return JSON.parse(await readFile(sessionReceipt(directory), 'utf8')) as SessionReceipt; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function sessionProcess(receipt: SessionReceipt) {
  if (!Number.isSafeInteger(receipt.pid) || !receipt.pid || receipt.pid < 1) return false;
  const result = spawnSync('/bin/ps', ['-p', String(receipt.pid), '-o', 'command='], { encoding: 'utf8', timeout: 400 });
  return result.status === 0 && result.stdout.includes('owner-session.mjs') && result.stdout.includes(' ' + receipt.token + ' ');
}

export async function ownerSessionState(options: OwnerSessionLaunch): Promise<OwnerQueueSession | undefined> {
  const record = await savedSession(options.directory);
  if (!record) return undefined;
  let { state, message } = record;
  if (state === 'opening' && Date.now() - record.at >= 2000) {
    state = 'launch-failed';
    message = 'The terminal did not start the session. Retry or copy the command.';
  }
  if (state === 'open' && !sessionProcess(record)) {
    state = 'crashed';
    message = 'The session ended before your answer was saved. Reopen it.';
  }
  return { state, command: ownerSessionCommand(options), ...(message && { message }) };
}

async function writeSession(directory: string, record: SessionReceipt) {
  const path = sessionReceipt(directory);
  const temporary = path + '.' + record.token + '.new';
  await writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

/** Start or focus this exact saved session. The native terminal runs only the host's fixed argv. */
export async function launchOwnerSession(options: OwnerSessionLaunch): Promise<string> {
  const { command, cwd, directory } = options;
  const previous = await savedSession(directory);
  if (previous?.state === 'opening' && Date.now() - previous.at < 2000) return 'Opening your terminal';
  if (previous?.state === 'open' && sessionProcess(previous)) {
    if (previous.pane && spawnSync('cmux', ['focus-panel', '--panel', previous.pane], { timeout: 600 }).status === 0)
      return 'Reopened the owner session';
    if (Number.isSafeInteger(previous.terminal) && previous.terminal && previous.terminal > 1) {
      const terminal = spawnSync('/bin/ps', ['-p', String(previous.terminal), '-o', 'command='], { encoding: 'utf8', timeout: 400 });
      if (terminal.status === 0 && terminal.stdout.includes('Ghostty.app/Contents/MacOS/ghostty') && terminal.stdout.includes(previous.token)) {
        const focus = spawnSync('/usr/bin/osascript', ['-e',
          'tell application "System Events" to set frontmost of first application process whose unix id is ' + previous.terminal + ' to true'], { timeout: 600 });
        if (focus.status === 0) return 'Reopened the owner session';
      }
    }
    throw Error('The session is open. Switch to its terminal window.');
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await rm(join(directory, 'cmux-surface'), { force: true });
  const record: SessionReceipt = { state: 'opening', token: randomUUID(), at: Date.now() };
  await writeSession(directory, record);
  const wrapper = fileURLToPath(new URL('../assets/runtime/owner-session.mjs', import.meta.url));
  const args = [process.execPath, wrapper, sessionReceipt(directory), record.token, ...command];
  try {
    const pane = await openTicketPane(args.map(quote).join(' '), directory, true, cwd);
    if (pane) return pane;
    if (process.platform !== 'darwin') throw Error('No terminal launcher is configured here.');
    const result = spawnSync('/usr/bin/open', [
      '-na', '/Applications/Ghostty.app', '--args', '--window-save-state=never', '--quit-after-last-window-closed=true',
      '--title=Obversa owner session', '--working-directory=' + cwd, '-e', ...args,
    ], { encoding: 'utf8', timeout: 1500 });
    if (result.status !== 0) throw Error('Could not open Ghostty.');
    return 'Opened the owner session in Ghostty';
  } catch (error) {
    await writeSession(directory, { ...record, state: 'launch-failed', message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

async function openTicketPane(command: string, directory: string, focus: boolean, cwd?: string): Promise<string | undefined> {
  const parent = process.env.CMUX_SURFACE_ID;
  if (!parent) return undefined;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handleFile = join(directory, 'cmux-surface');
  let previous: string | undefined;
  try { previous = await readFile(handleFile, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (previous && spawnSync('cmux', ['focus-panel', '--panel', previous]).status === 0) {
    return 'Reopened the outcome review in ' + previous;
  }

  const result = spawnSync('cmux', ['--id-format', 'uuids', 'new-split', 'right', '--surface', parent, '--focus', String(focus)], { encoding: 'utf8', timeout: 650 });
  const surface = /^OK ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i.exec(result.stdout ?? '')?.[1];
  if (!surface) return undefined;
  try {
    await writeFile(handleFile, surface, { mode: 0o600 });
    const env = 'OBVERSA_REVIEW_SURFACE=' + quote(surface) + ' ';
    const line = cwd === undefined ? env + command : 'cd -- ' + quote(cwd) + ' && ' + env + command;
    const send = spawnSync('cmux', ['send', '--surface', surface, line], { timeout: 650 });
    if (send.status === 0 && spawnSync('cmux', ['send-key', '--surface', surface, 'enter'], { timeout: 650 }).status === 0) {
      return 'Outcome review opened in ' + surface;
    }
  } catch (error) {
    spawnSync('cmux', ['close-surface', '--surface', surface]);
    throw error;
  }
  spawnSync('cmux', ['close-surface', '--surface', surface]);
  return undefined;
}

/** The session host validates and saves a decision before closing the discussion. */
export type IssueSessionAgent = {cwd:string;executable:string;env:NodeJS.ProcessEnv;sessionId?:string;summary?:string;recordSendBack?:(sessionId:string,instruction:string)=>Promise<void>};
export async function joinTicketSession(directory: string, evidence: string, finish: (answer: Answer) => Promise<void>, promptUrl = new URL('../assets/ticket/prompts/session.md',import.meta.url), reviewedDiff?: string, ownerPage?: string, agent?:IssueSessionAgent): Promise<'pending' | void> {
  return joinSession(directory,evidence,finish,promptUrl,reviewedDiff,ownerPage,{
    agent,record:async(id,answer)=>{if(answer.decision==='send_back')await agent?.recordSendBack?.(id,answer.instructions);},command:'finish-outcome.md', parse:args=>finishOutcome('/finish '+args),
    saved:answer=>answer.decision==='send_back'?'Recorded send-back: '+answer.instructions:'Recorded '+answer.decision+' for this outcome.',
  });
}

export function finishPlan(args:string,count:number): JsonValue {
  const input=args.trim();
  if(input==='agree' || input==='reject')return Object.fromEntries(
    Array.from({length:count},(_,index)=>[String(index+1),{decision:input}]));
  if(input.startsWith('{'))return JSON.parse(input) as JsonValue;
  const choices: Record<string,JsonValue>={};
  for(const line of input.split(/(?:;|\n)\s*(?=\d+\s+(?:agree|reject|edit)\b)/)){
    const match=/^(\d+)\s+(agree|reject|edit)(?:\s+([\s\S]+))?$/.exec(line.trim());
    if(!match)throw Error('Use a proposal number followed by agree, reject or edit.');
    const [,number,decision,wording]=match;
    if(Number(number)<1 || Number(number)>count || Object.hasOwn(choices,number!))throw Error('Use each proposal number once.');
    if(decision==='edit'){
      const split=wording?.indexOf('|')??-1;
      const title=wording?.slice(0,split).trim(), brief=wording?.slice(split+1).trim();
      if(split<0 || !title || !brief)throw Error('For an edit, enter the new title, a | separator and the complete brief.');
      choices[number!]={decision,title,brief};
    }else {
      if(wording)throw Error('Only an edit takes new wording.');
      choices[number!]={decision:decision!};
    }
  }
  if(Object.keys(choices).length!==count)throw Error('Give a decision for every proposal.');
  return choices;
}

export function joinPlanSession(directory:string,evidence:string,count:number,finish:(answer:JsonValue)=>Promise<void>) {
  return joinSession(directory,evidence,finish,new URL('../assets/runtime/plan-session.md',import.meta.url),undefined,undefined,{
    command:'finish-plan.md', parse:args=>finishPlan(args,count),
    saved:()=> 'Recorded the project plan decisions.',
  });
}

async function joinSession<T>(directory:string,evidence:string,finish:(answer:T)=>Promise<void>,promptUrl:URL,
  reviewedDiff:string|undefined,ownerPage:string|undefined,sessionType:{agent?:IssueSessionAgent;record?:(id:string,answer:T)=>Promise<void>;command:string;parse:(args:string)=>T;saved:(answer:T)=>string}):Promise<'pending'|void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Open the session in an interactive terminal.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sessionEvidence = ownerPage ?? (reviewedDiff === undefined ? evidence :
    '# Read the reviewed patch in reviewed.diff\n\nUse the session copy of the patch.\n\n' + evidence);
  if (reviewedDiff !== undefined) await writeFile(join(directory,'reviewed.diff'), reviewedDiff, { mode: 0o600 });
  await writeFile(join(directory, 'outcome.md'), sessionEvidence, { mode: 0o600 });
  const identityFile = join(directory, 'claude-session');
  const issueAgent=sessionType.agent;
  const cwd=issueAgent?.cwd??directory;
  let session: string;
  let resume = true;
  if(issueAgent?.sessionId){session=issueAgent.sessionId;}
  else {
    const file=issueAgent?join(directory,'builder-session'):identityFile;
    try { session = await readFile(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      session = randomUUID();
      await writeFile(file, session, { flag: 'wx', mode: 0o600 });
      resume = false;
    }
  }
  const instructions = (await readFile(promptUrl,'utf8')).trim();
  const prompt = [instructions,issueAgent && 'The issue checkout is '+cwd+'. The reviewed files are in '+directory+'.',issueAgent?.summary,reviewedDiff !== undefined && 'Read reviewed.diff for the exact reviewed change.'].filter(Boolean).join('\n\n');
  if (!instructions) throw new Error('The session prompt is empty: ' + promptUrl);
  const command = await readFile(new URL('../assets/runtime/'+sessionType.command, import.meta.url), 'utf8');
  console.log(sessionEvidence);
  console.log(sessionType.command==='finish-plan.md' ? '\nDiscuss the proposals with Claude. Use /finish to record your choices.' : '\nDiscuss the outcome with Claude. Type /finish in the chat to choose a decision.');
  let recorded: T | undefined;
  const commit = async (answer: T) => { await finish(answer); await sessionType.record?.(session,answer); recorded = answer; };
  for (;;) {
    const args = resume ? ['--resume', session] : ['--session-id', session];
    const host = await openSessionFinish({ cwd, sessionId: session, command, restoreCommand:!!issueAgent,
      parse: sessionType.parse, commit });
    console.log(host.notice);
    let code: number | null;
    try {
      const tools=issueAgent?'Read,Grep,Glob,Write,Edit':'Read';
      const agent = spawn(issueAgent?.executable??'claude', [...args, '--setting-sources', 'project', '--settings',issueAgent?JSON.stringify({...JSON.parse(host.statusLineSettings),skipDangerousModePermissionPrompt:true}):host.statusLineSettings, '--tools',tools,'--allowedTools',tools+',mcp__session_finish__finish',
        '--strict-mcp-config', '--mcp-config', host.mcpConfig, '--permission-mode',issueAgent?'bypassPermissions':'dontAsk','--',prompt],
      { cwd,env:{...process.env,...issueAgent?.env},stdio: 'inherit' });
      const closed = new Promise<number | null>((ok, fail) => { agent.once('error', fail); agent.once('close', ok); });
      const result = await Promise.race([closed.then(code => ({ code })), host.finished.then(() => 'recorded' as const)]);
      if (result === 'recorded') {
        agent.kill('SIGTERM');
        const timeout = setTimeout(() => agent.kill('SIGKILL'), 3000);
        try { await closed; } finally { clearTimeout(timeout); }
        break;
      }
      code = result.code;
    } finally { await host.close(); }
    if (recorded) break;
    if (code !== 0) {
      if (resume && code !== null) {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        let restart: string;
        try { restart = await terminal.question('Claude could not resume. Type /fresh to discuss the saved evidence in a new chat, or press Enter to leave this issue waiting.\n> '); }
        finally { terminal.close(); }
        if (restart.trim() !== '/fresh') throw new Error('The issue is still waiting. Reopen it to retry the saved conversation.');
        session = randomUUID();
        await writeFile(identityFile, session, { mode: 0o600 });
        resume = false;
        continue;
      }
      throw new Error('Interactive Claude exited before the review finished. The issue is still waiting.');
    }
    console.log('Outcome still pending. Reopen the discussion to finish.');
    return 'pending';
  }
  if (!recorded) throw new Error('No decision was recorded. Reopen the outcome session.');
  console.log(sessionType.saved(recorded));
  if (process.env.OBVERSA_REVIEW_SURFACE && process.env.OBVERSA_REVIEW_SURFACE.toLowerCase() === process.env.CMUX_SURFACE_ID?.toLowerCase()) {
    spawnSync('cmux', ['close-surface', '--surface', process.env.OBVERSA_REVIEW_SURFACE]);
  }
}
