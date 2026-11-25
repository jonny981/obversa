import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import type { ProjectBindings, TicketCandidate } from '@obversa/builtin-workflows';

type Target = ProjectBindings['host']['target'];
type Landing = Awaited<ReturnType<Target['land']>>;
type Context = Parameters<Target['land']>[1];

interface RequiredCheck { readonly name: string; readonly appId: number }
export interface GitHubSettings {
  readonly repository: string;
  readonly branch: string;
  readonly token: string;
  readonly requiredChecks: readonly RequiredCheck[];
}

export const githubDestination = ({ repository, branch }: GitHubSettings) =>
  'https://github.com/' + repository + '/tree/' + encodeURIComponent(branch);

interface PullRequest {
  number: number;
  state: 'open' | 'closed';
  draft: boolean;
  mergeable: boolean | null;
  merged: boolean;
  merge_commit_sha: string | null;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } | null };
}

interface CheckRun { name: string; status: string; conclusion: string | null; head_sha: string; app: { id: number } | null }
type Publish = (repository: string, topic: string, commit: string, ctx: Context) => Promise<void>;
const git = promisify(execFile);
const oid = /^[a-f0-9]{40}$/u;
const fail = (summary: string): Landing => ({ status: 'fail', summary });
const pause = (summary: string): Landing => ({ status: 'paused', summary });

// Use the same token as the GitHub API. The header is never put in Git's arguments or saved in the checkout.
export async function githubGit(cwd: string, repository: string, token: string, signal: AbortSignal, action: 'fetch' | 'push', refspec: string) {
  if (!token) throw new Error('Set GITHUB_TOKEN for GitHub access.');
  const url = 'https://github.com/' + repository + '.git';
  const header = 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
  await git('git', ['--config-env=http.https://github.com/.extraHeader=OBVERSA_GIT_HEADER', '-c', 'http.followRedirects=false',
    action, ...(action === 'fetch' ? ['--no-tags', '--no-write-fetch-head'] : []), '--', url, refspec], {
    cwd, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', OBVERSA_GIT_HEADER: header },
  });
}

export function protectedGithubTarget(
  settings: GitHubSettings,
  local: Pick<Target, 'checkpoint' | 'signoff'>,
  dependencies: { readonly fetch?: typeof fetch; readonly publish?: Publish } = {},
): Target {
  const { repository, branch, token, requiredChecks } = settings;
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/iu.test(repository) || /\/\.{1,2}$/u.test(repository)
      || !branch.trim() || !token.trim()) {
    throw new Error('Set the GitHub repository, base branch and token');
  }
  if (!requiredChecks.length || requiredChecks.some(check => !check.name.trim() || !Number.isSafeInteger(check.appId) || check.appId < 1)) {
    throw new Error('Configure required GitHub check names and their GitHub App IDs');
  }
  if (!local.checkpoint) throw new Error('GitHub landing needs a retained local checkpoint');
  const destination = githubDestination(settings);
  const fetcher = dependencies.fetch ?? fetch;
  const publish: Publish = dependencies.publish ?? ((repo, topic, commit, ctx) =>
    githubGit(ctx.workspace.dir, repo, token, ctx.signal, 'push', commit + ':refs/heads/' + topic));

  async function request<T>(path: string, signal: AbortSignal, method = 'GET', body?: Record<string, string>, allowed: number[] = []) {
    const result = await fetcher('https://api.github.com/repos/' + repository + path, {
      method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (allowed.includes(result.status)) {
      await result.body?.cancel();
      return undefined;
    }
    if (!result.ok) throw new Error('GitHub ' + method + ' ' + path + ' failed (HTTP ' + result.status + ')');
    return await result.json() as T;
  }

  const repoMatches = (actual: string | undefined) => actual?.toLowerCase() === repository.toLowerCase();

  async function checkVerdict(head: string, signal: AbortSignal) {
    const checks: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const batch = (await request<{ total_count: number; check_runs: CheckRun[] }>(
        '/commits/' + head + '/check-runs?filter=latest&per_page=100&page=' + page, signal))!;
      checks.push(...batch.check_runs);
      if (checks.length >= batch.total_count) break;
      if (!batch.check_runs.length) throw new Error('GitHub omitted required check pages');
    }
    for (const required of requiredChecks) {
      const matches = checks.filter(check => check.head_sha === head && check.name === required.name && check.app?.id === required.appId);
      if (matches.some(check => check.status === 'completed' && check.conclusion !== 'success')) {
        return fail('Required GitHub check failed on the approved commit: ' + required.name);
      }
      if (!matches.length || matches.some(check => check.status !== 'completed')) {
        return pause('Waiting for the required GitHub check on the approved commit: ' + required.name + ' (GitHub App ID ' + required.appId + ')');
      }
    }
  }

  async function baseInfo(signal: AbortSignal) {
    return (await request<{ protected: boolean; commit: { sha: string } }>('/branches/' + encodeURIComponent(branch), signal))!;
  }

  return {
    destination,
    landingRetrySafe: true,
    checkpoint: (candidate, ctx) => local.checkpoint!(candidate, ctx),
    signoff: (candidate, question, ctx, gate) => local.signoff(candidate, question, ctx, gate),
    async land(candidate: TicketCandidate, ctx) {
      const { commit, base, tree, ticket } = candidate;
      const signal = ctx.signal;
      if (candidate.destination !== destination || !commit || ![commit, base, tree].every(value => oid.test(value))) {
        return fail('GitHub delivery needs the approved repository, branch and full checkpoint commit');
      }
      const topic = 'obversa/' + createHash('sha256').update(JSON.stringify([destination, ticket, commit])).digest('hex');
      const query = new URLSearchParams({ head: repository.split('/')[0]! + ':' + topic, base: branch, state: 'all' });
      const find = async () => {
        const results = (await request<PullRequest[]>('/pulls?' + query, signal))!;
        if (results.length > 1) throw new Error('More than one GitHub PR matches the approved commit branch');
        return results[0];
      };
      let prior = await find();
      if (!prior) {
        const current = await baseInfo(signal);
        if (!current.protected) return fail('GitHub base branch is not protected: ' + branch);
        if (current.commit.sha !== base) return fail('GitHub base moved since approval');
        const remote = await request<{ object: { sha: string } }>('/git/ref/heads/' + topic, signal, 'GET', undefined, [404]);
        if (remote && remote.object.sha !== commit) return fail('GitHub ticket branch points to a different commit');
        if (!remote) await publish(repository, topic, commit, ctx);
        prior = await request<PullRequest>('/pulls', signal, 'POST', {
          head: topic, base: branch, title: 'Deliver ' + ticket, body: 'Approved commit ' + commit,
        }, [422]) ?? await find();
        if (!prior) return fail('GitHub did not open or find the ticket PR');
      }

      const path = '/pulls/' + prior.number;
      const read = async () => (await request<PullRequest>(path, signal))!;
      const exact = (pr: PullRequest) => pr.head.sha === commit && pr.head.ref === topic && pr.base.ref === branch
        && repoMatches(pr.base.repo?.full_name) && repoMatches(pr.head.repo?.full_name);
      let pr = await read();
      if (!exact(pr)) return fail('GitHub PR does not point to the exact approved commit and destination');
      const verdict = await checkVerdict(commit, signal);
      if (verdict) return verdict;

      const current = await baseInfo(signal);
      if (!current.protected) return fail('GitHub base branch is not protected: ' + branch);
      if (!pr.merged) {
        if (pr.state === 'closed') return fail('GitHub closed the ticket PR without merging it');
        if (pr.draft || pr.mergeable === null) return pause('Waiting for GitHub PR #' + pr.number + ' to become ready to merge');
        if (!pr.mergeable) return fail('GitHub PR #' + pr.number + ' has a merge conflict');
        if (current.commit.sha !== base) return fail('GitHub base moved since approval');
        // GitHub applies its protection rules and refuses a changed head. The binding never bypasses those rules.
        await request(path + '/merge', signal, 'PUT', { sha: commit, merge_method: 'merge' }, [405, 409]);
        pr = await read();
        if (!exact(pr)) return fail('GitHub PR head or destination changed during merge');
      }
      if (!pr.merged) return pause('Waiting for GitHub to confirm merge of PR #' + pr.number);
      if (!pr.merge_commit_sha || !oid.test(pr.merge_commit_sha)) return pause('Waiting for GitHub to report the merge commit');

      // Use a merge commit so the approved commit remains in the base branch's history.
      const landed = await baseInfo(signal);
      if (!landed.protected) return fail('GitHub base branch is not protected: ' + branch);
      const final = landed.commit.sha;
      if (!oid.test(final)) return fail('GitHub did not report the destination branch commit');
      for (const revision of new Set([commit, pr.merge_commit_sha])) {
        if (revision === final) continue;
        const history = (await request<{ status: string }>('/compare/' + revision + '...' + final, signal))!;
        if (!['ahead', 'identical'].includes(history.status)) return fail('The approved PR is absent from the GitHub base branch');
      }
      return { status: 'pass', summary: 'GitHub confirmed delivery of PR #' + pr.number, data: { commit, pullRequest: pr.number, landed: pr.merge_commit_sha } };
    },
  };
}
