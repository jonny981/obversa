import { expect, it, vi } from 'vitest';
import type { JobContext } from '@obversa/runtime';
import { linearTracker } from '../assets/ticket/linear-tracker.js';
import { protectedGithubTarget } from '../assets/ticket/github-target.js';

const connection = <T>(nodes: T[], endCursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } });
const issue = (id: string) => ({ id, identifier: 'DEMO-' + id, title: 'Update ' + id, description: 'Details' });
const blocks = (id: string, type: string) => ({ type: 'blocks', issue: { id, state: { type } } });

it('returns Linear blocker IDs and states across issue and relation pages after a rate limit', async () => {
  let throttled = false;
  const backend = vi.fn<typeof fetch>(async (_, request) => {
    const { query, variables } = JSON.parse(String(request?.body));
    if (!throttled) {
      throttled = true;
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
    }
    if (query.includes('query Ready')) {
      expect({ project: variables.project, state: variables.state }).toEqual({ project: 'project-id', state: 'Ready' });
      return Response.json({ data: { issues: variables.after ? connection([issue('3')]) : connection([issue('1'), issue('2')], 'page-two') } });
    }
    expect(query).toContain('inverseRelations');
    expect(query).toMatch(/issue\s*{\s*id\s+state/);
    const blockers = variables.id === '1'
      ? variables.after ? connection([blocks('external-project-issue', 'started'), blocks('canceled-issue', 'canceled')])
        : connection([blocks('completed-issue', 'completed')], 'more')
      : connection(variables.id === '2' ? [{ ...blocks('not-a-blocker', 'started'), type: 'related' }] : []);
    return Response.json({ data: { issue: { inverseRelations: blockers } } });
  });
  const tracker = linearTracker({ apiKey: 'fixture', deliveredStateId: 'done' }, backend);
  expect(await tracker.ready({ project: 'project-id', state: 'Ready' })).toEqual([
    { id: '1', brief: 'DEMO-1: Update 1\n\nDetails', blockedBy: ['external-project-issue'], blockers: [
      { id: 'completed-issue', state: 'completed' }, { id: 'external-project-issue', state: 'started' },
      { id: 'canceled-issue', state: 'canceled' },
    ] },
    { id: '2', brief: 'DEMO-2: Update 2\n\nDetails' }, { id: '3', brief: 'DEMO-3: Update 3\n\nDetails' },
  ]);
  expect(backend).toHaveBeenCalledTimes(7);
});

it('refuses an incomplete relationship rather than treating a potentially blocked ticket as ready', async () => {
  const backend = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { issues: connection([issue('1')]) } }))
    .mockResolvedValueOnce(Response.json({ data: { issue: { inverseRelations: connection([blocks('', 'started')]) } } }));
  const tracker = linearTracker({ apiKey: 'fixture', deliveredStateId: 'done' }, backend);
  await expect(tracker.ready({ project: 'demo', state: 'Ready' })).rejects.toThrow(/blocker ID and state/);
});

it('requires Linear to confirm the configured completed state', async () => {
  const backend = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: { workflowState: { id: 'done', type: 'completed' } } }))
    .mockResolvedValueOnce(Response.json({ data: { issueUpdate: { success: true, issue: { state: { id: 'elsewhere', type: 'completed' } } } } }))
    .mockResolvedValueOnce(Response.json({ data: { workflowState: { id: 'done', type: 'completed' } } }))
    .mockResolvedValueOnce(Response.json({ data: { issueUpdate: { success: true, issue: { state: { id: 'done', type: 'completed' } } } } }));
  const tracker = linearTracker({ apiKey: 'fixture', deliveredStateId: 'done' }, backend);
  await expect(tracker.markDelivered('ticket')).rejects.toThrow(/did not confirm/);
  await expect(tracker.markDelivered('ticket')).resolves.toBeUndefined();
});

const base = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const tree = 'd'.repeat(40);
const repo = 'test-org/test-repo';
const candidate = { ticket: 'DEMO-1', destination: 'https://github.com/' + repo + '/tree/main', base, commit, tree };
const ctx = { signal: new AbortController().signal, workspace: { dir: '/trusted/git' } } as JobContext;

function github(options: {
  checks?: 'red' | 'missing' | 'pending' | 'wrong-publisher' | 'stale';
  pr?: 'wrong-head' | 'already-merged' | 'draft' | 'absent' | 'closed';
  confirm?: boolean; reachable?: boolean; protected?: boolean;
} = {}) {
  const publish = vi.fn(async () => {});
  const methods: string[] = [];
  let mergeRequested = false;
  const backend = vi.fn<typeof fetch>(async (target, request) => {
    const url = new URL(String(target));
    const route = url.pathname.replace('/repos/' + repo, '');
    const method = request?.method ?? 'GET';
    methods.push(method + ' ' + route);
    const merged = options.pr === 'already-merged' || (options.confirm === true && mergeRequested);
    const pr = {
      number: 3, state: merged || options.pr === 'closed' ? 'closed' : 'open', draft: options.pr === 'draft', mergeable: true,
      merged,
      merge_commit_sha: merge,
      base: { sha: base, ref: 'main', repo: { full_name: repo } },
      head: { sha: options.pr === 'wrong-head' ? 'e'.repeat(40) : commit,
        repo: { full_name: repo }, ref: new URLSearchParams(url.search).get('head')?.split(':', 2)[1] ?? branch },
    };
    if (route === '/pulls' && method === 'GET') {
      branch = pr.head.ref;
      return Response.json(options.pr === 'absent' && !publish.mock.calls.length ? [] : [pr]);
    }
    if (route.startsWith('/git/ref/heads/')) return new Response(null, { status: 404 });
    if (route === '/pulls' && method === 'POST') {
      expect(JSON.parse(String(request?.body))).toMatchObject({ head: branch, base: 'main' });
      return Response.json(pr);
    }
    if (route === '/pulls/3') return Response.json(pr);
    if (route === '/branches/main') return Response.json({ name: 'main', protected: options.protected !== false, commit: { sha: pr.merged ? merge : base } });
    if (route.startsWith('/compare/')) return Response.json({ status: options.reachable === false ? 'diverged' : 'ahead' });
    if (route === '/pulls/3/merge') {
      expect(JSON.parse(String(request?.body))).toMatchObject({ sha: commit, merge_method: 'merge' });
      mergeRequested = true;
      return Response.json({ merged: true });
    }
    expect(route).toBe('/commits/' + commit + '/check-runs');
    const check = { head_sha: options.checks === 'stale' ? base : commit, name: 'tests', app: { id: options.checks === 'wrong-publisher' ? 999 : 12 }, status: options.checks === 'pending' ? 'in_progress' : 'completed',
      conclusion: options.checks === 'red' ? 'failure' : 'success' };
    return Response.json({ total_count: options.checks === 'missing' ? 0 : 1, check_runs: options.checks === 'missing' ? [] : [check] });
  });
  let branch = '';
  const target = protectedGithubTarget({ repository: repo, branch: 'main', token: 'fixture', requiredChecks: [{ name: 'tests', appId: 12 }] },
    { checkpoint: vi.fn(), signoff: vi.fn() }, { fetch: backend, publish });
  return { target, publish, methods };
}

it.each([
  [{ checks: 'red' }, 'fail'], [{ checks: 'pending' }, 'paused'], [{ checks: 'missing' }, 'paused'],
  [{ checks: 'wrong-publisher' }, 'paused'], [{ checks: 'stale' }, 'paused'], [{ pr: 'wrong-head' }, 'fail'],
  [{ pr: 'draft' }, 'paused'], [{ pr: 'closed' }, 'fail'],
] as const)('stops if GitHub cannot prove the approved head is ready (%j)', async (options, status) => {
  const fixture = github(options);
  const result = await fixture.target.land(candidate, ctx);
  expect(result.status).toBe(status);
  if ('checks' in options && status === 'paused') expect(result.summary).toContain('tests (GitHub App ID 12)');
  expect(fixture.methods.some(method => method.startsWith('PUT'))).toBe(false);
  expect(fixture.publish).not.toHaveBeenCalled();
});

it('waits for an actual merge and reuses an already merged PR only when it reached main', async () => {
  const open = github();
  expect((await open.target.land(candidate, ctx)).status).toBe('paused');
  expect(open.methods).toContain('PUT /pulls/3/merge');
  const completed = github({ confirm: true });
  expect((await completed.target.land(candidate, ctx)).status).toBe('pass');
  const prior = github({ pr: 'already-merged' });
  expect((await prior.target.land(candidate, ctx)).status).toBe('pass');
  expect(prior.methods.some(method => method.startsWith('PUT'))).toBe(false);
  const removed = github({ pr: 'already-merged', reachable: false });
  expect((await removed.target.land(candidate, ctx)).status).toBe('fail');
});

it('publishes one exact head, stops for CI and never publishes to an unprotected base', async () => {
  const pending = github({ pr: 'absent', checks: 'pending' });
  expect((await pending.target.land(candidate, ctx)).status).toBe('paused');
  expect((await pending.target.land(candidate, ctx)).status).toBe('paused');
  expect(pending.publish).toHaveBeenCalledExactlyOnceWith(repo, expect.stringMatching(/^obversa\/[a-f0-9]{64}$/), commit, ctx);
  expect(pending.methods.filter(method => method === 'POST /pulls')).toHaveLength(1);
  const unprotected = github({ pr: 'absent', protected: false });
  expect((await unprotected.target.land(candidate, ctx)).status).toBe('fail');
  expect(unprotected.publish).not.toHaveBeenCalled();
});

it('refuses to start a GitHub target without named required CI checks', () => {
  expect(() => protectedGithubTarget({ repository: repo, branch: 'main', token: 'fixture', requiredChecks: [] },
    { checkpoint: vi.fn(), signoff: vi.fn() })).toThrow(/required GitHub check names/);
});

it('reads the ready state alone when the operator explicitly includes blocked tickets', async () => {
  const backend = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: { issues: connection([issue('1')]) } }));
  const tracker = linearTracker({ apiKey: 'fixture', deliveredStateId: 'done', excludeBlocked: false }, backend);
  await expect(tracker.ready({ project: 'demo', state: 'ready' })).resolves.toHaveLength(1);
  expect(backend).toHaveBeenCalledOnce();
});
