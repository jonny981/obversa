import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { JobContext } from '@obversa/runtime';
import { projectHost } from '../assets/ticket/project-host.js';
import { githubGit } from '../assets/ticket/github-target.js';

it('starts at the remote branch, keeps the reviewed base across restarts, and pushes the approved Git object', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'project-host-'));
  const repo = join(tmp, 'source');
  const remote = join(tmp, 'remote.git');
  const project = 'example/ticket-host';
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  vi.stubEnv('GITHUB_TOKEN', 'offline-fixture');
  try {
    await mkdir(repo);
    git(tmp, 'init', '-q', '--bare', remote);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.name', 'Fixture');
    git(repo, 'config', 'user.email', 'fixture@example.org');
    git(repo, 'config', 'commit.gpgSign', 'false');
    git(repo, 'config', 'url.' + pathToFileURL(remote).href + '.insteadOf', 'https://github.com/' + project + '.git');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'Remote base');
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', remote, 'HEAD:refs/heads/main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'Local change awaiting publication');
    const local = git(repo, 'rev-parse', 'HEAD');
    const settings = { records: join(tmp, 'records'), worktrees: join(tmp, 'worktrees'), workerTimeoutMs: 15_000, tokenBudget: 100, engines: {} };
    const destination = 'https://github.com/' + project + '/tree/main';
    const host = () => projectHost(repo, settings, destination);
    const first = await host().open('TEST-1', 'main');
    expect(git(first.cwd, 'rev-parse', 'HEAD')).toBe(base);
    expect((await first.environment.up()).env).toEqual({ GITHUB_TOKEN: '', LINEAR_API_KEY: '', TYPESAFE_API_KEY: '' });
    await writeFile(join(first.cwd, 'feature'), 'reviewed');
    git(first.cwd, 'add', 'feature');
    const tree = git(first.cwd, 'write-tree');
    const candidate = { ticket: 'TEST-1', destination, base, tree };
    const ctx = { signal: AbortSignal.timeout(15_000) } as JobContext;
    const commit = await host().checkpoint(candidate, ctx);
    expect(git(repo, 'show', '-s', '--format=%P %T', commit)).toBe(base + ' ' + tree);
    git(repo, 'push', '-q', remote, 'HEAD:refs/heads/main');
    const reopened = await host().open('TEST-1', 'main');
    expect(await realpath(reopened.cwd)).toBe(await realpath(first.cwd));
    expect(await readFile(join(reopened.cwd, 'feature'), 'utf8')).toBe('reviewed');
    expect(await host().checkpoint(candidate, ctx)).toBe(commit);
    expect(git((await host().open('TEST-2', 'main')).cwd, 'rev-parse', 'HEAD')).toBe(local);
    await githubGit(first.cwd, project, 'offline-fixture', ctx.signal, 'push', commit + ':refs/heads/approved');
    expect(git(remote, 'rev-parse', 'refs/heads/approved')).toBe(commit);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  } finally {
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  }
}, 20_000);
