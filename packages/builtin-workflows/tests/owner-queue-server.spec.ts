import { afterEach, expect, it, vi } from 'vitest';
import { get, type Server } from 'node:http';
import { serveOwnerQueue } from '../src/owner-queue-server.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});
async function start() {
  const open = vi.fn(async (_key: string) => {});
  const server = await serveOwnerQueue({ list: async () => [], open }, { port: 0 });
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected local HTTP server');
  expect(address.address).toBe('127.0.0.1');
  return { base: 'http://127.0.0.1:' + address.port, open };
}

it('serves the local queue and opens only an explicit same-origin session request', async () => {
  const { base, open } = await start();
  expect(await (await fetch(base)).text()).toContain('Waiting for you');
  expect(await (await fetch(base + '/items')).json()).toEqual([]);
  for (const origin of ['https://example.com', base]) {
    const response = await fetch(base + '/open', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'an-opaque-key' }) });
    expect(response.status).toBe(origin === base ? 204 : 403);
  }
  expect(open.mock.calls).toEqual([['an-opaque-key']]);
  const foreignHostStatus = await new Promise(resolve => {
    get(base, { headers: { host: 'example.com' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  expect(foreignHostStatus).toBe(403);
});

it('serves recorded overview data and only redirects to local run pages', async () => {
  const overview = {today:{date:'2026-12-08',started:1,finished:0,builds:2,outcomes:0,approved:0},days:[],health:[],historyIncomplete:false};
  const server = await serveOwnerQueue({list:async()=>[],open:async()=>{},overview:async()=>overview,
    detail:async key=>key==='local'?'http://127.0.0.1:49123/':key==='foreign'?'https://example.com/':undefined}, {port:0});
  servers.push(server);
  const address=server.address();
  if (!address || typeof address==='string') throw Error('Expected local HTTP server');
  const base='http://127.0.0.1:'+address.port;
  expect(await (await fetch(base+'/overview')).json()).toEqual(overview);
  const page=await fetch(base+'/detail/local',{redirect:'manual'});
  expect(page.status).toBe(302);
  expect(page.headers.get('Location')).toBe('http://127.0.0.1:49123/');
  expect((await fetch(base+'/detail/missing')).status).toBe(404);
  expect((await fetch(base+'/detail/foreign',{redirect:'manual'})).status).toBe(500);
});

it('serves pasted session links and rejects foreign writes before looking up a private brief', async () => {
  const find = vi.fn(async () => undefined);
  const server = await serveOwnerQueue({list:async()=>[],open:async()=>{},briefSession:find},{port:0});
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected local HTTP server');
  const base = 'http://127.0.0.1:' + address.port;
  expect(await (await fetch(base + '/session/private%2Fkey')).text()).toContain('id="brief-session"');
  const url = base + '/api/session/private%2Fkey';
  expect((await fetch(url + '/turn',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:'{}'})).status).toBe(403);
  expect(find).not.toHaveBeenCalled();
  expect((await fetch(url)).status).toBe(404);
  expect(find.mock.calls).toEqual([['private/key']]);
});

it('revalidates the installed renderer without sending its bytes twice', async () => {
  const {base}=await start();
  const first=await fetch(base+'/mermaid.min.js');
  expect(first.status).toBe(200);
  const etag=first.headers.get('etag')!;
  expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
  await first.arrayBuffer();
  const next=await fetch(base+'/mermaid.min.js',{headers:{'if-none-match':etag}});
  expect(next.status).toBe(304);
  expect(await next.text()).toBe('');
});
