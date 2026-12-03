import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { TicketCandidate } from './ticket-delivery.js';
import { reviewTicketOutcome } from './ticket-session.js';
import { type JobContext, type Outcome } from '@obversa/runtime';

const exec = promisify(execFile);
const fullOid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Keep reviewed commits and detached ticket worktrees in Git. A remote host supplies the base ref on first open. */
export function ticketRepository(root: string, ref: string, destination: string, fetchBase?: () => Promise<void>,
  createCheckpoint?: (candidate: TicketCandidate, signal: AbortSignal) => Promise<string>) {
  const repository = realpathSync(root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

  async function git(args: readonly string[], cwd = repository, signal?: AbortSignal, input?: string) {
    const command = exec('git', ['--no-replace-objects', '-C', cwd, ...args], {
      env, signal, maxBuffer: 8 * 1024 * 1024,
    });
    if (input !== undefined) command.child.stdin?.end(input);
    const { stdout } = await command;
    return stdout;
  }

  async function readRef(name: string, signal?: AbortSignal) {
    const refs = await git(['for-each-ref', '--format=%(refname):%(objectname):%(symref)', name], repository, signal);
    const [, oid, symbolic] = refs.split('\n').find((line) => line.startsWith(`${name}:`))?.split(':') ?? [];
    if (oid === undefined) return undefined;
    if (!fullOid.test(oid) || symbolic !== '') throw new Error(`Expected a direct Git ref at ${name}.`);
    return oid;
  }

  async function targetTip(signal?: AbortSignal) {
    if (!fetchBase && (await git(['rev-parse', '--is-bare-repository'], repository, signal)).trim() !== 'true') {
      throw new Error('The ticket destination must be a bare repository.');
    }
    await git(['check-ref-format', ref], repository, signal);
    const oid = await readRef(ref, signal);
    if (oid === undefined
        || (await git(['cat-file', '-t', oid], repository, signal)).trim() !== 'commit') {
      throw new Error('The ticket destination must name an existing branch pointing directly to a commit.');
    }
    return oid;
  }

  function candidateError(candidate: TicketCandidate) {
    if (candidate.destination !== destination) return 'The candidate names a different destination.';
    if (!candidate.ticket.trim() || !fullOid.test(candidate.base) || !fullOid.test(candidate.tree)) {
      return 'The candidate needs a ticket and full Git IDs for its base and tree.';
    }
    if (candidate.commit !== undefined && !fullOid.test(candidate.commit)) return 'The candidate commit must be a full Git ID.';
  }

  function candidateDigest({ ticket, base, tree }: TicketCandidate) {
    return createHash('sha256').update(JSON.stringify({ destination, ticket, base, tree })).digest('hex');
  }

  const checkpointRef = (digest: string) => `refs/obversa/candidates/${digest}`;

  async function matchesCandidate(commit: string, { base, tree }: TicketCandidate, signal: AbortSignal) {
    if ((await git(['cat-file', '-t', commit], repository, signal)).trim() !== 'commit') return false;
    const contents = (await git(['cat-file', 'commit', commit], repository, signal)).split('\n\n', 1)[0]!.split('\n');
    return contents[0] === `tree ${tree}` && contents[1] === `parent ${base}` && !contents[2]?.startsWith('parent ');
  }

  async function createCommit({ base, tree }: TicketCandidate, digest: string, signal: AbortSignal) {
    const signing = await git(['config', '--type=bool', '--get', 'commit.gpgSign'], repository, signal).catch((cause: { code?: unknown }) => {
      if (cause.code !== 1) throw cause;
      return '';
    });
    const message = `Ticket delivery\n\nTicket-Candidate: ${digest}`;
    return (await git(['commit-tree', ...(signing.trim() === 'true' ? ['-S'] : []),
      tree, '-p', base, '-m', message], repository, signal)).trim();
  }

  async function updateRefs(commands: string[], signal: AbortSignal) {
    await git(['update-ref', '--no-deref', '--stdin'], repository, signal,
      ['start', ...commands, 'prepare', 'commit', ''].join('\n'));
  }

  async function isCheckpoint(candidate: TicketCandidate, signal: AbortSignal) {
    const { commit } = candidate;
    return commit !== undefined && await readRef(checkpointRef(candidateDigest(candidate)), signal) === commit
      && await matchesCandidate(commit, candidate, signal);
  }

  return {
    destination,
    landingRetrySafe: true,
    async checkpoint(candidate: TicketCandidate, ctx: JobContext): Promise<string> {
      const error = candidateError(candidate);
      if (error) throw new Error(error);
      const signal = ctx.signal;
      const tip = await targetTip(signal);
      const digest = candidateDigest(candidate);
      const saved = checkpointRef(digest);
      const readCheckpoint = async () => {
        const commit = await readRef(saved, signal);
        if (commit !== undefined && ((candidate.commit !== undefined && candidate.commit !== commit)
          || !await matchesCandidate(commit, candidate, signal))) {
          throw new Error('The saved ticket commit differs from the candidate.');
        }
        return commit;
      };
      const existing = await readCheckpoint();
      if (existing !== undefined) return existing;
      if (candidate.commit !== undefined) throw new Error('The candidate commit has no checkpoint.');
      if (tip !== candidate.base) throw new Error('The target branch moved after the candidate was built.');

      const commit = createCheckpoint ? await createCheckpoint(candidate, signal) : await createCommit(candidate, digest, signal);
      if (createCheckpoint && (!fullOid.test(commit) || !await matchesCandidate(commit, candidate, signal))) {
        throw new Error('The checkpoint hook changed the reviewed tree or parent. Run the checks again.');
      }
      try {
        await updateRefs([`verify ${ref} ${candidate.base}`, `create ${saved} ${commit}`], signal);
      } catch (cause) {
        for (let attempt = 0; attempt < 5; attempt++) {
          const winner = await readCheckpoint();
          if (winner !== undefined) return winner;
          await delay(25, undefined, { signal });
        }
        if (await targetTip(signal) !== candidate.base) throw new Error('The target branch moved during checkpoint.');
        throw cause;
      }
      return commit;
    },
    async signoff(candidate: TicketCandidate, question: string, ctx: JobContext, gateName = 'land ticket'): Promise<Outcome> {
      const error = candidateError(candidate);
      if (error) return { status: 'fail', summary: error };
      const { ticket, base, tree, commit } = candidate;
      if (commit !== undefined && !await isCheckpoint(candidate, ctx.signal)) {
        return { status: 'fail', summary: 'The candidate does not match the saved ticket commit.' };
      }
      return reviewTicketOutcome({ ticket, destination, base, tree, ...(commit === undefined ? {} : { commit }) }, question, gateName, ctx);
    },
    async land(candidate: TicketCandidate, ctx: JobContext): Promise<Outcome> {
      const error = candidateError(candidate);
      if (error) return { status: 'fail', summary: error };
      const { base, tree, commit: approvedCommit } = candidate;
      const signal = ctx.signal;
      const current = await targetTip(signal);
      const digest = candidateDigest(candidate);
      const receiptRef = `refs/obversa/tickets/${digest}`;
      const passed = (commit: string): Outcome => ({
        status: 'pass', summary: `The approved ticket tree landed at ${commit}.`, data: { commit },
      });
      const priorLanding = async (): Promise<Outcome | undefined> => {
        const commit = await readRef(receiptRef, signal);
        if (commit === undefined) return undefined;
        if ((approvedCommit !== undefined && approvedCommit !== commit) || !await matchesCandidate(commit, candidate, signal)) {
          return { status: 'fail', summary: 'The ticket receipt does not match the approved candidate.' };
        }
        const tip = await targetTip(signal);
        try {
          await git(['merge-base', '--is-ancestor', commit, tip], repository, signal);
        } catch (cause) {
          if ((cause as { code?: unknown }).code !== 1) throw cause;
          return { status: 'fail', summary: 'The ticket receipt is no longer reachable from the target branch.' };
        }
        return passed(commit);
      };
      const previous = await priorLanding();
      if (previous !== undefined) return previous;
      if (current !== base) return { status: 'fail', summary: 'The target branch moved after the candidate was built.' };
      if (approvedCommit !== undefined && !await isCheckpoint(candidate, signal)) {
        return { status: 'fail', summary: 'The approved commit does not match the saved ticket commit.' };
      }

      const worktrees = await git(['worktree', 'list', '--porcelain', '-z'], repository, signal);
      if (worktrees.split('\0').includes(`branch ${ref}`)) {
        return { status: 'fail', summary: 'The target branch is checked out in another worktree.' };
      }

      if ((await git(['cat-file', '-t', tree], repository, signal)).trim() !== 'tree') {
        return { status: 'fail', summary: 'The approved tree is unavailable in the target repository.' };
      }
      const commit = approvedCommit ?? await createCommit(candidate, digest, signal);
      try {
        await updateRefs([
          `update ${ref} ${commit} ${base}`, `create ${receiptRef} ${commit}`,
          ...(approvedCommit === undefined ? [] : [`verify ${checkpointRef(digest)} ${approvedCommit}`]),
        ], signal);
      } catch (cause) {
        // A contender may still be releasing the refs from its transaction.
        for (let attempt = 0; attempt < 5; attempt++) {
          const landed = await priorLanding();
          if (landed !== undefined) return landed;
          await delay(25, undefined, { signal });
        }
        if (await targetTip(signal) !== base) return { status: 'fail', summary: 'The target branch moved during landing.' };
        throw cause;
      }
      return passed(commit);
    },
    async openWorktree(directory: string): Promise<string> {
      if (fetchBase && !await readRef(ref)) await fetchBase();
      const tip = await targetTip();
      const path = resolve(directory);
      const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return false;
      });
      if (!exists) await git(['worktree', 'add', '--detach', '--', path, tip]);
      const checkout = await realpath(path);
      const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], checkout)).trim();
      const top = (await git(['rev-parse', '--show-toplevel'], checkout)).trim();
      const head = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], checkout)).trim();
      const expected = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      if (await realpath(common) !== await realpath(expected) || await realpath(top) !== checkout || head !== 'HEAD') {
        throw new Error('The directory must be a detached linked worktree of the ticket destination.');
      }
      return checkout;
    },
  };
}
