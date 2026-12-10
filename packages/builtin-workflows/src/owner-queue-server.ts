import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { OwnerQueueItem, OwnerQueueOverview } from './owner-queue.js';

import { serveManagement } from './management-http.js';
import type { ManagementSession } from './management-session.js';
import { serveBriefSession, type FindBriefSession } from './brief-session-http.js';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/diagram.js', ['diagram.js', 'text/javascript']],
  ['/management.css', ['management.css', 'text/css']],
  ['/session-chat.js', ['session-chat.js', 'text/javascript']],
  ['/management.js', ['management.js', 'text/javascript']],
  ['/brief-session.css', ['brief-session.css', 'text/css']],
  ['/brief-session.js', ['brief-session.js', 'text/javascript']],
  ['/owner-facts.js', ['owner-facts.js', 'text/javascript']],
  ['/queue.css', ['queue.css', 'text/css']],
  ['/queue-controls.js', ['queue-controls.js', 'text/javascript']],
  ['/queue.js', ['queue.js', 'text/javascript']],
  ['/fonts/inter-variable.woff2', ['fonts/inter-variable.woff2', 'font/woff2']],
  ['/fonts/jetbrains-mono-variable.woff2', ['fonts/jetbrains-mono-variable.woff2', 'font/woff2']],
  ['/fonts/source-serif-4-variable.woff2', ['fonts/source-serif-4-variable.woff2', 'font/woff2']],
]);

// Keep the shared bundle lazy: only a document containing a diagram needs it.
let renderer: Promise<{bytes:Buffer; etag:string}> | undefined;
function diagramRenderer() {
  return renderer ??= readFile(new URL(import.meta.resolve('mermaid/dist/mermaid.min.js'))).then(bytes => ({
    bytes, etag:'"' + createHash('sha256').update(bytes).digest('hex') + '"',
  }));
}

/** Serve a queue on IPv4 loopback. Pass port 0 to select a free port. */
export async function serveOwnerQueue(binding: {
  list(): Promise<readonly OwnerQueueItem[]>;
  open(key: string): Promise<void>;
  management?(): Promise<ManagementSession>;
  briefSession?: FindBriefSession;
  planSession?: FindBriefSession;
  outcomeSession?: FindBriefSession;
  overview?(): Promise<OwnerQueueOverview>;
  overturn?(key:string,id:string,decision:string,instruction:string):Promise<void>;
  setProjectMerge?(id:string,enabled:boolean):Promise<void>;
  action?(key: string, action: 'open' | 'restart' | 'stop' | 'undo-stop' | 'merge'): Promise<void>;
  detail?(key: string): Promise<string | undefined>;
}, options: { port?: number } = {}): Promise<Server> {
  let locale = Intl.DateTimeFormat().resolvedOptions().locale;
  if (process.platform === 'darwin') {
    try { locale = Intl.getCanonicalLocales(execFileSync('/usr/bin/defaults', ['read','-g','AppleLocale'], {encoding:'utf8',timeout:800}).trim().split('@')[0]!.replaceAll('_','-'))[0] ?? locale; }
    catch { /* The runtime locale is available on machines without this preference. */ }
  }
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const port = req.socket.localPort;
    if (![ '127.0.0.1:' + port, 'localhost:' + port ].includes(req.headers.host ?? '')) {
      res.writeHead(403).end(); return;
    }
    try {
      const page = req.url === '/' || /^\/session\/[^/]+$/.test(req.url ?? '');
      const asset = assets.get(page ? '/' : req.url ?? '');
      if (req.method === 'GET' && req.url === '/diagram.html') {
        const nonce = randomBytes(18).toString('base64');
        res.setHeader('Content-Security-Policy', `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`);
        const html = await readFile(new URL('../assets/owner-queue/diagram.html', import.meta.url), 'utf8');
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(html.replaceAll('FRAME_NONCE',nonce));
      } else if (req.method === 'GET' && req.url === '/mermaid.min.js') {
        const {bytes,etag} = await diagramRenderer();
        res.setHeader('ETag',etag);
        res.setHeader('Cache-Control','private, no-cache');
        if (req.headers['if-none-match'] === etag) res.writeHead(304).end();
        else res.writeHead(200, {'Content-Type':'text/javascript; charset=utf-8'}).end(bytes);
      } else if (req.method === 'GET' && asset) {
        const bytes = await readFile(new URL('../assets/owner-queue/' + asset[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': asset[1] === 'font/woff2' ? asset[1] : asset[1] + '; charset=utf-8' }).end(page ? bytes.toString().replace('%%MANAGEMENT_AVAILABLE%%',String(!!binding.management)).replace('<html lang="en">', '<html lang="'+locale+'">') : bytes);
      } else if (binding.management && /^\/api\/management(?:\/|$)/.test(req.url ?? '')) {
        await serveManagement(req,res,binding.management);
      } else if (req.method === 'GET' && req.url === '/items') {
        const items = await binding.list();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(items.map(item => item.status === 'waiting' && (item.kind === 'brief' && binding.briefSession || item.kind === 'outcome' && binding.outcomeSession || item.kind === 'plan' && binding.planSession) ? {...item, inPage:true} : item)));
      } else if (req.url?.startsWith('/api/session/') && (binding.briefSession || binding.outcomeSession || binding.planSession)) {
        await serveBriefSession(req,res,async key => await binding.briefSession?.(key) ?? await binding.outcomeSession?.(key) ?? await binding.planSession?.(key));
      } else if (req.method === 'GET' && req.url === '/overview') {
        const overview = await binding.overview?.();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(overview ?? null));
      } else if (req.method === 'GET' && req.url?.startsWith('/detail/') && binding.detail) {
        const address = await binding.detail(decodeURIComponent(req.url.slice('/detail/'.length)));
        if (!address) { res.writeHead(404).end('Run details are unavailable.'); return; }
        const destination = new URL(address);
        if (destination.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(destination.hostname)
          || destination.username || destination.password) throw Error('Run details require a local address.');
        res.writeHead(302, {Location: destination.href}).end();
      } else if (req.method === 'POST' && (req.url === '/overturn' || req.url === '/open' || req.url === '/action' || req.url === '/project-settings')) {
        if (req.headers.origin !== 'http://' + req.headers.host || req.headers['content-type'] !== 'application/json') {
          res.writeHead(403).end(); return;
        }
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 8192) { res.writeHead(413).end(); return; }
        }
        let key: unknown;
        let action: unknown;
        let mergeAutomatically:unknown;
        let id:unknown,decision:unknown,instruction:unknown;
        try { ({ key, action, mergeAutomatically,id,decision,instruction } = JSON.parse(body)); } catch { /* invalid request */ }
        if (typeof key !== 'string' || !key) { res.writeHead(400).end(); return; }
        if(req.url==='/overturn'){
          if(!binding.overturn || typeof id!=='string' || typeof decision!=='string' || typeof instruction!=='string' || !instruction.trim()){res.writeHead(400).end('Supply the decision and your replacement.');return;}
          await binding.overturn(key,id,decision,instruction);
        }else if (req.url === '/project-settings') {
          if (!binding.setProjectMerge || typeof mergeAutomatically !== 'boolean') {res.writeHead(400).end();return;}
          await binding.setProjectMerge(key,mergeAutomatically);
        } else if (req.url === '/open' || action === 'open') await binding.open(key);
        else if (binding.action && (action === 'restart' || action === 'stop' || action === 'undo-stop' || action === 'merge')) await binding.action(key, action);
        else { res.writeHead(400).end('Unknown queue action.'); return; }
        res.writeHead(204).end();
      } else {
        res.writeHead(404).end();
      }
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(req.method === 'POST' ? 409 : 500, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end(error instanceof Error ? error.message : 'The queue could not complete the request.');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4318, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
