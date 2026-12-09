import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConversationChoice } from './conversation-settings.js';
import type { BriefSession } from './brief-session.js';

export type FindBriefSession = (key: string) => Promise<BriefSession | undefined>;

export async function serveBriefSession(req: IncomingMessage, res: ServerResponse, find: FindBriefSession): Promise<void> {
  const address = new URL(req.url ?? '/', 'http://localhost');
  const route = /^\/api\/session\/([^/]+)(?:\/(events|settings|turn|continue|edit|retry|interrupt|agree|approve|send-back|proposal|diff|topic|question|reference|stop))?$/.exec(address.pathname);
  if (!route) { res.writeHead(404).end(); return; }
  const action = route[2];
  const read = !action || action === 'events' || action === 'diff' || action === 'reference';
  const input = await sessionInput(req,res,read);
  if (!input) return;
  let key: string;
  try { key = decodeURIComponent(route[1]!); } catch { res.writeHead(400).end(); return; }
  const session = await find(key);
  if (!session) { res.writeHead(404).end('This session is unavailable. Return to the queue.'); return; }
  if (action === 'diff') {
    const path = address.searchParams.get('path');
    if (!path) { res.writeHead(400).end('Choose a changed file.'); return; }
    if (!session.diff) { res.writeHead(404).end('File changes are unavailable.'); return; }
    const diff = await session.diff(path);
    res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8'}).end(diff);
    return;
  }
  if (action === 'reference') {
    const id = address.searchParams.get('id');
    if (!session.reference || !id) { res.writeHead(404).end('Reference unavailable.'); return; }
    const text = await session.reference(id);
    res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8'}).end(text);
    return;
  }
  if (action === 'events') return streamSession(res,session);
  let result;
  if (!action) result = await session.snapshot();
  else if (action === 'settings' && session.setSettings) {
    const choice = conversationChoice(input);
    if (!choice) { res.writeHead(400).end('Choose model and effort or follow the configured settings.'); return; }
    result = await session.setSettings(choice);
  } else if (action === 'edit' && session.edit && typeof input.messageId === 'string' && typeof input.requestId === 'string' && typeof input.text === 'string')
    result = await session.edit({messageId: input.messageId, requestId: input.requestId, text: input.text});
  else if (action === 'retry' && session.retry && typeof input.messageId === 'string' && typeof input.requestId === 'string')
    result = await session.retry({messageId: input.messageId, requestId: input.requestId});
  else if (action === 'interrupt') result = await session.interrupt();
  else if (action === 'stop') result = await session.stop();
  else if (action === 'topic' && session.topic && typeof input.revision === 'string' &&
    (input.id === null || typeof input.id === 'string') && typeof input.requestId === 'string' && input.requestId) {
    result = await session.topic({ revision: input.revision, id: input.id, requestId: input.requestId });
  } else if (action === 'question' && session.question && typeof input.revision === 'string' && typeof input.id === 'string' &&
    (input.action === 'answer' || input.action === 'recommendation' || input.action === 'accept' || input.action === 'dismiss' || input.action === 'reopen')) {
    result = await session.question({ revision: input.revision, id: input.id, action: input.action,
      ...(typeof input.answer === 'string' && {answer: input.answer}) });
  } else if (action === 'proposal' && session.proposal && typeof input.revision === 'string' && typeof input.index === 'number') {
    result = await session.proposal({revision:input.revision,index:input.index,choice:input.choice});
  } else if (action === 'approve' && session.approve && typeof input.revision === 'string') {
    result = await session.approve({revision:input.revision,allowOpen:input.allowOpen === true,confirmPrEdit:input.confirmPrEdit === true,...(typeof input.prRevision==='string' && {prRevision:input.prRevision})});
  } else if (action === 'send-back' && session.sendBack && typeof input.revision === 'string' && typeof input.messageId === 'string') {
    result = await session.sendBack({revision:input.revision,messageId:input.messageId,...(typeof input.instruction==='string' && {instruction:input.instruction})});
  } else if (action === 'agree' && typeof input.revision === 'string' && typeof input.allowOpen === 'boolean') {
    result = await session.agree({revision: input.revision, allowOpen:input.allowOpen});
  } else if (action === 'turn' && typeof input.text === 'string' && input.text.trim() && typeof input.requestId === 'string' && input.requestId) {
    result = await session.turn({text:input.text, requestId:input.requestId});
  } else if (action === 'continue' && typeof input.requestId === 'string' && input.requestId) {
    result = await session.continue({requestId:input.requestId});
  } else { res.writeHead(400).end('Missing or invalid session input.'); return; }
  res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(result));
}

export function conversationChoice(input:Record<string,unknown>):ConversationChoice|undefined {
  if (input.inherit === true && Object.keys(input).length === 1) return {inherit:true};
  if (typeof input.model === 'string' && typeof input.effort === 'string' && Object.keys(input).length === 2)
    return {model:input.model,effort:input.effort};
}

export async function sessionInput(req:IncomingMessage,res:ServerResponse,read:boolean) {
  if (req.method !== (read ? 'GET' : 'POST')) { res.writeHead(405).end(); return; }
  if (req.headers['sec-fetch-site'] === 'cross-site' ||
    (!read && (req.headers.origin !== 'http://' + req.headers.host || req.headers['content-type'] !== 'application/json'))) {
    res.writeHead(403).end(); return;
  }
  let input: Record<string, unknown> = {};
  if (!read) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 64 * 1024) { res.writeHead(413).end(); return; }
      chunks.push(bytes);
    }
    try {
      input = JSON.parse(Buffer.concat(chunks).toString());
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error();
    } catch { res.writeHead(400).end('Expected a JSON object.'); return; }
  }
  return input;
}

export async function streamSession<Snapshot>(res:ServerResponse,session:{snapshot():Promise<Snapshot>;subscribe(listener:(value:Snapshot)=>void):()=>void}) {
  let latest: Snapshot | undefined;
  const write = (snapshot: Snapshot) => {
    if (res.destroyed) return;
    if (res.writableLength > 512 * 1024) { res.destroy(); return; }
    res.write('event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n');
  };
  const unsubscribe = session.subscribe(snapshot => {
    latest = snapshot;
    if (res.headersSent) write(snapshot);
  });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  res.once('close', () => { clearInterval(heartbeat); unsubscribe(); });
  const first = await session.snapshot();
  if (res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control':'no-store', 'X-Accel-Buffering':'no' });
  write(latest ?? first);
  heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
}
