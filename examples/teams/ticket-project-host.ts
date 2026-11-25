import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ticketInbox } from '@obversa/builtin-workflows';
import { localTicketTarget } from './ticket-target.js';

export function projectHost(repo: string, branch: string, records: string, worktrees: string,
  limits: { workerTimeoutMs: number; tokenBudget: number }) {
  const target = localTicketTarget(repo, branch);
  const inbox = ticketInbox(records, target.destination);
  return { branch, target, inbox, async approvals(ticket: string) { return (await inbox(ticket)).callbacks; }, async open(ticket: string) {
    const session = await inbox(ticket);
    await mkdir(worktrees, { recursive: true });
    const cwd = await target.openWorktree(resolve(worktrees, session.runId));
    return { ...session, cwd, resume: existsSync(session.recordTo),
      onCallback: 'exit' as const, signal: AbortSignal.timeout(limits.workerTimeoutMs), budget: limits.tokenBudget };
  } };
}
