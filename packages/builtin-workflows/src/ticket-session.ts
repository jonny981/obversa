import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createCallbackGate, kickback, type JobContext, type Outcome } from '@obversa/runtime';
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

export async function openTicketSession(command: string, directory: string, opener: 'cmux' | 'terminal' = 'cmux'): Promise<string> {
  const fallback = 'Open the outcome session in a terminal:\n' + command;
  const parent = process.env.CMUX_SURFACE_ID;
  if (opener === 'terminal' || !parent) return fallback;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const handleFile = join(directory, 'cmux-surface');
  let previous: string | undefined;
  try { previous = await readFile(handleFile, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (previous && spawnSync('cmux', ['focus-panel', '--panel', previous]).status === 0) {
    return 'Reopened the outcome review in ' + previous;
  }

  const result = spawnSync('cmux', ['--id-format', 'uuids', 'new-split', 'right', '--surface', parent, '--focus', 'true'], { encoding: 'utf8' });
  const surface = /^OK ([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i.exec(result.stdout ?? '')?.[1];
  if (!surface) return fallback;
  try {
    await writeFile(handleFile, surface, { mode: 0o600 });
    const send = spawnSync('cmux', ['send', '--surface', surface, 'OBVERSA_REVIEW_SURFACE=' + quote(surface) + ' ' + command]);
    if (send.status === 0 && spawnSync('cmux', ['send-key', '--surface', surface, 'enter']).status === 0) {
      return 'Outcome review opened in ' + surface;
    }
  } catch (error) {
    spawnSync('cmux', ['close-surface', '--surface', surface]);
    throw error;
  }
  spawnSync('cmux', ['close-surface', '--surface', surface]);
  return fallback;
}

/** Only the host reads the finish command. The interactive agent receives no submission tool. */
export async function joinTicketSession(directory: string, evidence: string, finish: (answer: Answer) => Promise<void>): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Open the session in an interactive terminal.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'outcome.md'), evidence, { mode: 0o600 });
  const identityFile = join(directory, 'claude-session');
  let session: string;
  let resume = true;
  try { session = await readFile(identityFile, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    session = randomUUID();
    await writeFile(identityFile, session, { flag: 'wx', mode: 0o600 });
    resume = false;
  }
  console.log(evidence + '\n\nDiscuss this outcome with Claude. Leave the chat with /exit to return here. ' + guidance);
  for (;;) {
    const args = resume ? ['--resume', session] : ['--session-id', session];
    const agent = spawn('claude', [...args, '--tools', 'Read', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--permission-mode', 'dontAsk', 'Read outcome.md. Discuss the customer outcome and evidence with the owner. The host records their decision after /exit.'],
    { cwd: directory, stdio: 'inherit' });
    const code = await new Promise<number | null>((resolve, reject) => { agent.once('error', reject); agent.once('exit', resolve); });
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
    resume = true;
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    let answer: Answer | undefined;
    try {
      for (;;) {
        const line = await terminal.question(guidance + ' Type /chat to continue discussing.\n> ');
        if (line.trim() === '/chat') break;
        try { answer = finishOutcome(line); break; }
        catch (error) { console.error((error as Error).message); }
      }
    } finally { terminal.close(); }
    if (!answer) continue;
    await finish(answer);
    console.log('Recorded ' + answer.decision + ' for this outcome.');
    if (process.env.OBVERSA_REVIEW_SURFACE && process.env.OBVERSA_REVIEW_SURFACE.toLowerCase() === process.env.CMUX_SURFACE_ID?.toLowerCase()) {
      spawnSync('cmux', ['close-surface', '--surface', process.env.OBVERSA_REVIEW_SURFACE]);
    }
    return;
  }
}
