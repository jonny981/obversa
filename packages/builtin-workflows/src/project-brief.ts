import { readFileSync } from 'node:fs';
import type { Outcome } from '@obversa/runtime';
import { renderPrompt, type WorkflowFile } from './workflow-files.js';

export interface ProjectIssue {
  readonly id: string;
  readonly identifier?: string;
  readonly title: string;
  readonly brief: string;
  readonly state: string;
  /** Linear priority, where zero means no priority. */
  readonly priority: number;
  readonly blockedBy: readonly string[];
  readonly relations: readonly { readonly type: string; readonly id: string }[];
}

export interface ProjectSnapshot {
  readonly goal: string;
  readonly description: string;
  readonly issues: readonly ProjectIssue[];
}

export interface ProjectDelivery {
  readonly id: string;
  readonly title: string;
  readonly outcome: string;
  readonly decisions: readonly string[];
  readonly files: readonly string[];
  readonly candidate?: { readonly base: string; readonly tree: string; readonly commit?: string };
}

type ReadyTicket = {
  readonly id: string;
  readonly blockedBy?: readonly string[];
  readonly blockers?: readonly { readonly id: string; readonly state: string }[];
};

const resolved = (state: string) => state === 'completed' || state === 'canceled';
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1;

export function projectTicketUnblocked(ticket: ReadyTicket, snapshot: ProjectSnapshot, completed?: ReadonlySet<string>): boolean {
  if (ticket.blockers) return ticket.blockers.every(blocker => resolved(blocker.state));
  const issue = snapshot.issues.find(row => row.id === ticket.id);
  return (ticket.blockedBy ?? issue?.blockedBy ?? []).every(id => {
    const blocker = snapshot.issues.find(row => row.id === id);
    return blocker ? resolved(blocker.state) : completed?.has(id) === true;
  });
}

export function orderProjectTickets<T extends ReadyTicket>(ready: readonly T[], snapshot: ProjectSnapshot, completed?: ReadonlySet<string>): T[] {
  const issues = new Map(snapshot.issues.map(issue => [issue.id, issue]));
  const priority = (id: string) => issues.get(id)?.priority || Infinity;
  const dependents = new Map<string, number>();
  for (const issue of snapshot.issues) {
    if (resolved(issue.state) || completed?.has(issue.id)) continue;
    const blockers = [...new Set(issue.blockedBy)].filter(id => {
      const blocker = issues.get(id);
      return blocker ? !resolved(blocker.state) : !completed?.has(id);
    });
    if (blockers.length === 1) {
      const blocker = blockers[0]!;
      dependents.set(blocker, (dependents.get(blocker) ?? 0) + 1);
    }
  }
  const allowed = new Set(ready.filter(row => projectTicketUnblocked(row, snapshot, completed)).map(row => row.id));
  return [...ready].sort((a, b) =>
    Number(allowed.has(b.id)) - Number(allowed.has(a.id)) ||
    priority(a.id) - priority(b.id) ||
    (dependents.get(b.id) ?? 0) - (dependents.get(a.id) ?? 0) ||
    byId(a, b));
}

export function renderProjectBrief(template: WorkflowFile, snapshot: ProjectSnapshot, delivered: readonly ProjectDelivery[], currentId: string): string {
  const issues = [...snapshot.issues].sort(byId);
  const display = new Map(issues.map(row => [row.id, row.identifier ?? row.id]));
  const name = (id: string) => display.get(id) ?? id;
  const completed = new Set(delivered.map(row => row.id));
  const rows = (list: readonly ProjectIssue[]) => list.map(row => [
    '- ' + name(row.id) + ' · ' + row.title + ' · ' + row.state + ' · priority ' + (row.priority || 'none'),
    row.blockedBy.length && '  Blocked by ' + row.blockedBy.map(name).join(', '),
    row.relations.length && '  Relations ' + row.relations.map(relation => relation.type + ' ' + name(relation.id)).join(', '),
    row.brief && row.brief.split('\n').map(line => '  ' + line).join('\n'),
  ].filter(Boolean).join('\n')).join('\n') || 'None';
  return renderPrompt(template, {
    current: name(currentId), goal: snapshot.goal || 'None recorded', description: snapshot.description || 'None recorded',
    issues: rows(issues), remaining: rows(issues.filter(row => row.id !== currentId && !completed.has(row.id) && !resolved(row.state))),
    delivered: delivered.map(row => [
      '- ' + name(row.id) + ' · ' + row.title + '\n  ' + row.outcome,
      row.decisions.length && '  Decisions\n' + row.decisions.map(decision => '  - ' + decision).join('\n'),
      row.files.length && '  Files\n' + row.files.map(file => '  - ' + JSON.stringify(file)).join('\n'),
    ].filter(Boolean).join('\n')).join('\n') || 'None',
  });
}

export function reportedProjectDecisions(report: string): string[] {
  const lines = report.split(/\r?\n/);
  const start = lines.findIndex(line => /^#{2}\s+Decisions\s*$/iu.test(line));
  if (start < 0) return [];
  const end = lines.findIndex((line, index) => index > start && /^#{1,6}\s/u.test(line));
  return lines.slice(start + 1, end < 0 ? lines.length : end)
    .flatMap(line => line.match(/^\s*[-*]\s+(\S.*)$/u)?.[1]?.trimEnd() ?? []);
}

export function captureProjectDelivery(issue: Pick<ProjectIssue, 'id' | 'title'>, outcome: Outcome, recordPath: string, requireLanding = false): ProjectDelivery {
  if (outcome.status !== 'pass') throw new Error('Cannot capture a ticket before it is delivered');
  const lines = readFileSync(recordPath, 'utf8').split('\n').filter(Boolean).reverse();
  let reviewed: Pick<ProjectDelivery, 'decisions' | 'files'> & { summary?: string } | undefined;
  let landing: string | undefined;
  const landed = new Set<string>();
  let candidate: ProjectDelivery['candidate'];
  let approvalNote: string | undefined;
  for (const line of lines) {
    const event = JSON.parse(line);
    if (event.kind !== 'dag:node' || event.phase !== 'done' || event.outcome?.status !== 'pass') continue;
    if (event.node === 'land') {
      if (Array.isArray(event.path)) landed.add(JSON.stringify(event.path));
      landing ??= event.outcome.summary;
    }
    if (event.node === 'signoff' && event.outcome.data?.approved === true && typeof event.outcome.data.note === 'string') {
      approvalNote = event.outcome.data.note.trim() || undefined;
    }
    if (event.node !== 'reviewed' || event.outcome.data?.candidate?.ticket !== issue.id) continue;
    if (requireLanding && !landed.has(JSON.stringify(event.path))) throw new Error('No successful landing for ' + issue.id + ' in ' + recordPath);
    reviewed = event.outcome.data.projectDelivery;
    const {base,tree,commit} = event.outcome.data.candidate;
    if (typeof base === 'string' && typeof tree === 'string') candidate = { base, tree, ...(typeof commit === 'string' && { commit }) };
    break;
  }
  if (!reviewed) throw new Error('No reviewed delivery evidence for ' + issue.id + ' in ' + recordPath);
  if (requireLanding && !candidate) throw new Error('No checked Git candidate for ' + issue.id + ' in ' + recordPath);
  return { id: issue.id, title: issue.title, outcome: reviewed.summary || landing || outcome.summary || 'Delivered',
    decisions: [...new Set([...reviewed.decisions, ...(approvalNote ? [approvalNote] : [])])],
    files: reviewed.files, ...(candidate && { candidate }) };
}
