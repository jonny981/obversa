import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { OwnerQueueRowFacts } from './owner-queue.js';
const exec = promisify(execFile);
export interface ReviewedGitCandidate {
  base: string;
  tree: string;
  commit?: string;
}
type Diff = NonNullable<OwnerQueueRowFacts['diff']>;
export async function verifyReviewedCommit(
  repo: string,
  candidate: ReviewedGitCandidate & { commit: string }
) {
  if (
    ![candidate.base, candidate.tree, candidate.commit].every(
      (id) => typeof id === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)
    )
  )
    throw Error('Missing checked Git IDs.');
  const { stdout } = await exec(
    'git',
    ['--no-replace-objects', 'show', '-s', '--format=%P%n%T', candidate.commit, '--'],
    { cwd: repo }
  );
  if (stdout.trim() !== candidate.base + '\n' + candidate.tree)
    throw Error('The reviewed commit does not match its base and tree.');
}
export async function reviewedGitPatch(
  repo: string,
  candidate: ReviewedGitCandidate & { commit: string },
  path: string
) {
  const entry = (await reviewedGitChanges(repo, candidate)).entries.find((file) => file.path === path);
  if (!entry) throw Error('This file was not part of the reviewed change.');
  return (
    await exec(
      'git',
      [
        '--no-replace-objects',
        '--literal-pathspecs',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--find-renames',
        candidate.base,
        candidate.commit,
        '--',
        ...(entry.previousPath ? [entry.previousPath] : []),
        entry.path,
      ],
      { cwd: repo, maxBuffer: 8 * 1024 * 1024 }
    )
  ).stdout;
}

export async function reviewedGitChanges(repo: string, checked: ReviewedGitCandidate): Promise<Diff> {
  if (![checked.base, checked.tree].every((id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
    throw Error('The checked Git IDs are invalid.');
  if (checked.commit !== undefined) await verifyReviewedCommit(repo, { ...checked, commit: checked.commit });
  const options = {
    cwd: repo,
    encoding: 'utf8' as const,
    maxBuffer: 8 * 1024 * 1024,
    timeout: 8_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  };
  const { stdout } = await exec(
    'git',
    [
      '--no-replace-objects',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--find-renames',
      '--numstat',
      '-z',
      checked.base,
      checked.tree,
      '--',
    ],
    options
  );
  const output = stdout.split('\0');
  if (output.pop() !== '') throw Error('Git returned an incomplete file list.');
  const entries: Diff['entries'][number][] = [];
  let added = 0,
    removed = 0;
  for (let i = 0; i < output.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(output[i]!);
    if (!match) throw Error('Git returned an unreadable file count.');
    const addedLines = match[1] === '-' ? null : Number(match[1]),
      removedLines = match[2] === '-' ? null : Number(match[2]);
    const previousPath = match[3] ? undefined : output[++i];
    const path = match[3] || output[++i];
    if (!path) throw Error('Git did not name a changed path.');
    entries.push({ path, ...(previousPath && { previousPath }), added: addedLines, removed: removedLines });
    added += addedLines ?? 0;
    removed += removedLines ?? 0;
  }
  return { files: entries.length, added, removed, entries };
}
