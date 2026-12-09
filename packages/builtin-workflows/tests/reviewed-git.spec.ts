import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewedGitChanges, reviewedGitPatch } from '../src/reviewed-git.js';

it('reads the checked Git objects including literal, binary and renamed paths', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'reviewed-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const commit = () =>
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture'
    );
  try {
    git('init', '-q');
    await writeFile(join(repo, 'before'), 'one\ntwo\n');
    git('add', '.');
    commit();
    const base = git('rev-parse', 'HEAD');
    git('mv', 'before', 'after');
    await writeFile(join(repo, '*.txt'), 'checked\n');
    await writeFile(join(repo, 'other.txt'), 'unrelated\n');
    await writeFile(join(repo, 'binary'), Buffer.from([0, 1]));
    git('add', '.');
    commit();
    const checked = { base, tree: git('rev-parse', 'HEAD^{tree}'), commit: git('rev-parse', 'HEAD') };
    await writeFile(join(repo, '*.txt'), 'working tree only');
    const stats = await reviewedGitChanges(repo, checked);
    expect(stats).toMatchObject({ files: 4, added: 2, removed: 0 });
    expect(stats.entries).toContainEqual({ path: 'binary', added: null, removed: null });
    expect(stats.entries).toContainEqual({ path: 'after', previousPath: 'before', added: 0, removed: 0 });
    expect(await reviewedGitPatch(repo, checked, 'after')).toContain('rename from before');
    const patch = await reviewedGitPatch(repo, checked, '*.txt');
    expect(patch).toContain('+checked');
    expect(patch).not.toMatch(/unrelated|working tree only/);
    await expect(reviewedGitPatch(repo, checked, 'before')).rejects.toThrow(/not part/);
    await expect(reviewedGitPatch(repo, { ...checked, base: checked.commit }, 'after')).rejects.toThrow(
      /base/
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
