import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ticketInbox, ticketRepository, type ProjectSettings, type TicketCandidate } from '@obversa/builtin-workflows';
import type { JobContext } from '@obversa/runtime';
import { githubGit } from './github-target.js';

export function projectHost(repository: string, settings: ProjectSettings, destination: string) {
  // Opening the operator's bindings for validation must not create ticket records.
  let inbox: ReturnType<typeof ticketInbox>;
  const sessionFor = (ticket: string) => (inbox ??= ticketInbox(settings.records, destination))(ticket);
  const match = /^https:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/tree\/([^/]+)$/iu.exec(destination);
  if (!match) throw new Error('Expected a GitHub repository and branch as the ticket destination.');
  const branch = decodeURIComponent(match[2]!);
  const refFor = (ticket: string) => 'refs/obversa/bases/' + createHash('sha256').update(JSON.stringify([destination, ticket])).digest('hex');
  const target = (ticket: string) => ticketRepository(repository, refFor(ticket), destination, async () => {
    await githubGit(repository, match[1]!, process.env.GITHUB_TOKEN ?? '', AbortSignal.timeout(settings.workerTimeoutMs), 'fetch',
      'refs/heads/' + branch + ':' + refFor(ticket));
  });
  return {
    approvals: async (ticket: string) => (await sessionFor(ticket)).callbacks,
    checkpoint: (candidate: TicketCandidate, ctx: JobContext) => target(candidate.ticket).checkpoint(candidate, ctx),
    signoff: (candidate: TicketCandidate, question: string, ctx: JobContext, gate?: string) => target(candidate.ticket).signoff(candidate, question, ctx, gate),
    async open(ticket: string, base: string) {
      if (base !== branch) throw new Error('The ticket base and configured GitHub branch differ.');
      const session = await sessionFor(ticket);
      const checkout = target(ticket);
      const signal = AbortSignal.timeout(settings.workerTimeoutMs);
      await mkdir(settings.worktrees, { recursive: true });
      const cwd = await checkout.openWorktree(resolve(settings.worktrees, session.runId));
      return { ...session, cwd, resume: existsSync(session.recordTo), onCallback: 'exit' as const, signal, budget: settings.tokenBudget,
        environment: { name: 'ticket workers', async up() {
          return { env: { GITHUB_TOKEN: '', LINEAR_API_KEY: '', TYPESAFE_API_KEY: '' }, async down() {} };
        } },
      };
    },
  };
}
