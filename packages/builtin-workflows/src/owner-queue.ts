import type { CallbackRequest } from '@obversa/runtime';

export type OwnerQueueAction = 'open' | 'restart' | 'stop' | 'undo-stop' | 'merge';
export interface OwnerQueueSession {
  readonly state: 'opening' | 'open' | 'unfinished' | 'crashed' | 'launch-failed';
  readonly command: string;
  readonly message?: string;
}

export interface OwnerQueueProject {
  readonly id: string;
  readonly name: string;
  readonly url?: string;
  readonly parent?: OwnerQueueProject;
}

export interface OwnerDecisionFacts {
  asked: number;
  decided: readonly {id:string; text:string; reason:string; why?:string; references:readonly {title:string;text?:string}[]; instruction?:string}[];
  unproven?: readonly string[];
  pendingOverrides?: readonly string[];
}
export interface OwnerQueueRowFacts {
  independentReview?: readonly {source:string; findings:readonly string[]}[];
  decisions?: OwnerDecisionFacts;
  diff?: {files:number; added:number; removed:number; entries:readonly {path:string; previousPath?:string; added:number|null; removed:number|null}[]};
  builds?: number;
  reviewRounds?: number;
  elapsedMs?: number;
  criteria?: {met:number; total:number; entries:readonly {id:string;label?:string;proofAsked?:string;status:'met'|'open'|'unknown';evidence?:readonly string[]}[]};
  unresolved?: number;
  checks?: 'passed' | 'failed';
  branch?: string;
  pr?: {number:number; url:string; state:'open'|'merged'|'closed'|'draft'; head?:string; base?:string; baseCurrent?:boolean; mergeable?:'mergeable'|'conflicting'|'unknown'; checks?:'passed'|'pending'|'failed'};
  plan?: {revise?:number; drop?:number; new?:number; source:string};
  priority?: string;
  labels?: readonly string[];
  estimate?: {files?:number; risk?:string};
}
interface IssueRow {
  readonly facts?: OwnerQueueRowFacts;
  readonly projectRef?: OwnerQueueProject;
  readonly id: string;
  readonly title: string;
  readonly key?: string;
  readonly actions?: readonly OwnerQueueAction[];
  readonly stopAt?: string;
  readonly trackerUrl?: string;
  readonly details?: readonly string[];
  readonly session?: OwnerQueueSession;
  readonly command?: string;
  readonly project?: string;
  readonly detailUrl?: string;
  /** ISO date-time when the session opened, the current step began, or the issue finished. */
  readonly since: string;
}
export interface WaitingOwnerQueueItem extends IssueRow {
  readonly status: 'waiting';
  readonly kind: 'brief' | 'plan' | 'outcome' | 'merge';
  /** Owner questions on a brief or proposed changes on a plan. */
  readonly questions?: number;
  readonly firstQuestion?: string;
  readonly ownerQuestions?: readonly {question:string; recommendation?:string; reason?:string; evidence?:string}[];
  /** Only present if the delivered outcome recorded an explicit count. */
  readonly unresolved?: number;
  /** Identifies this exact session, including its project when multiple projects are combined. */
  readonly key: string;
}
export type OwnerQueueItem = WaitingOwnerQueueItem
  | (IssueRow & { readonly status: 'running'; readonly step: string; readonly queued?: boolean; readonly stopped?: boolean })
  | (IssueRow & { readonly status: 'attention'; readonly step: string })
  | (IssueRow & { readonly status: 'done' });

export interface OwnerQueue {
  list(): Promise<OwnerQueueItem[]>;
  open(key: string): Promise<void>;
  overview?(): Promise<OwnerQueueOverview>;
}

/** Read only plan and outcome decisions still awaiting a person in this ticket's inbox. */
export async function listPendingOwnerSessions(source: {
  id: string; title: string; project?: string;
  callbacks: { listPending(): readonly CallbackRequest[] | Promise<readonly CallbackRequest[]> };
  since(request: CallbackRequest): string | Promise<string>;
}): Promise<WaitingOwnerQueueItem[]> {
  const rows: WaitingOwnerQueueItem[] = [];
  for (const request of await source.callbacks.listPending()) {
    const input = request.input;
    if (!input || typeof input !== 'object' || !('ticket' in input) || input.ticket !== source.id) continue;
    const kind = input.kind === 'project-plan' ? 'plan' : input.kind === 'ticket-outcome' ? 'outcome' : undefined;
    if (!kind) continue;
    if (kind === 'plan' && !Array.isArray(input.changes)) throw Error('Project plan request is missing its choices');
    // Some hosts prepend the narrower acceptance-criteria tally to the final outcome.
    // A tally alone omits failed final checks, so use only the delivery's explicit headline.
    const [first, second] = request.decisionText.split(/\r?\n/, 2);
    const headline = /^\d+ of \d+ obligations met\.$/.test(first ?? '') ? second : first;
    const count = /^(\d+) obligations? unresolved$/.exec(headline ?? '');
    const unresolved = count ? Number(count[1]) :
      /^All obligations met in \d+ repair rounds?$/.test(headline ?? '') ? 0 : undefined;
    rows.push({ id: source.id, title: source.title, ...(source.project && {project: source.project}), status: 'waiting', kind,
      ...(Array.isArray(input.changes) && kind === 'plan' && {questions: input.changes.length}),
      ...(kind === 'outcome' && unresolved !== undefined && {unresolved}),
      since: await source.since(request), key: request.requestId });
  }
  return rows;
}

/** Refresh from the host's records for each view and again before launching a session. */
export function createOwnerQueue(
  read: () => Promise<readonly OwnerQueueItem[]>,
  openSession: (row: WaitingOwnerQueueItem) => Promise<void>,
): OwnerQueue {
  const opening = new Map<string, Promise<void>>();
  return {
    async list() {
      const today = new Date().toDateString();
      const order = { attention: 0, waiting: 1, running: 2, done: 3 };
      return (await read()).filter(row => row.status !== 'done' || new Date(row.since).toDateString() === today)
        .sort((a, b) => order[a.status] - order[b.status] ||
          (Number(a.status === 'running' && a.queued === true) - Number(b.status === 'running' && b.queued === true)) ||
          (a.status === 'done' ? -1 : 1) * (Date.parse(a.since) - Date.parse(b.since)) || a.id.localeCompare(b.id));
    },
    async open(key) {
      let attempt = opening.get(key);
      if (!attempt) {
        attempt = read().then(rows => {
          const matches = rows.filter((row): row is WaitingOwnerQueueItem => row.status === 'waiting' && row.key === key);
          if (matches.length !== 1) throw Error('The session is no longer pending or its key is ambiguous. Refresh the queue.');
          return openSession(matches[0]!);
        }).finally(() => opening.delete(key));
        opening.set(key, attempt);
      }
      await attempt;
    },
  };
}

/** One row per issue. Use null when a record is missing; omit events that have not happened. */
export interface OwnerQueueFacts {
  readonly id: string;
  readonly startedAt?: string | null;
  /** When the first checked outcome was offered to its owner. */
  readonly outcomeAt?: string | null;
  /** When the owner first approved an outcome for this issue. */
  readonly approvedAt?: string | null;
  readonly finishedAt?: string | null;
  /** One timestamp for each actual build start, including repairs. */
  readonly builds?: readonly string[] | null;
  readonly health?: string;
}

interface DayProgress {
  date: string;
  started: number | null;
  finished: number | null;
  builds: number | null;
  outcomes: number | null;
  approved: number | null;
}

export interface OwnerQueueOverview {
  spendToday?: {tokens:number;limit?:number;incomplete:boolean};
  projects?: {id:string;name:string;mergeAutomatically:boolean}[];
  today: DayProgress;
  days: (DayProgress & { meanMinutes: number | null; meanBuilds: number | null; issues?: {id:string; minutes:number|null; builds:number|null}[] })[];
  historyIncomplete: boolean;
  health: {id:string; detail:string}[];
}

/** Daily averages cover the time and builds up to each issue's first outcome. */
export function ownerQueueOverview(facts: readonly OwnerQueueFacts[], now = new Date()): OwnerQueueOverview {
  function dateOf(value: string | Date) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw Error('Invalid date in owner queue history');
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }
  const today = dateOf(now);
  const overlaps = (issue: OwnerQueueFacts, day: string) =>
    (!issue.startedAt || dateOf(issue.startedAt) <= day) && (!issue.finishedAt || dateOf(issue.finishedAt) >= day);
  function count(field: 'startedAt' | 'finishedAt' | 'outcomeAt' | 'approvedAt', day: string) {
    if (facts.some(issue => issue[field] === null && overlaps(issue, day))) return null;
    return facts.filter(issue => issue[field] && dateOf(issue[field]!) === day).length;
  }
  function mean(values: (number | null)[]) {
    if (!values.length || values.some(value => value === null)) return null;
    return Math.round(values.reduce<number>((sum, value) => sum + value!, 0) / values.length * 10) / 10;
  }
  function progress(date: string): DayProgress {
    const builds = facts.some(issue => issue.builds === null && overlaps(issue, date)) ? null :
      facts.reduce((sum, issue) => sum + (issue.builds?.filter(stamp => dateOf(stamp) === date).length ?? 0), 0);
    return {date, started:count('startedAt', date), finished:count('finishedAt', date),
      outcomes:count('outcomeAt', date), approved:count('approvedAt', date), builds};
  }
  const days: OwnerQueueOverview['days'] = [];
  let historyIncomplete = false;
  for (let offset = 1; offset <= 7; offset++) {
    const date = dateOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset));
    const day = progress(date);
    const counts = [day.started, day.finished, day.outcomes, day.approved, day.builds];
    if (counts.includes(null)) historyIncomplete = true;
    if (!counts.some(count => count !== null && count > 0)) continue;
    const issues = facts.filter(issue => issue.outcomeAt && dateOf(issue.outcomeAt) === date);
    const minutes = issues.map(issue => {
      if (!issue.startedAt) return null;
      const duration = (Date.parse(issue.outcomeAt!) - Date.parse(issue.startedAt)) / 60_000;
      return Number.isFinite(duration) && duration >= 0 ? duration : null;
    });
    const builds = issues.map(issue => issue.builds?.filter(stamp => Date.parse(stamp) <= Date.parse(issue.outcomeAt!)).length ?? null);
    days.push({ ...day, meanMinutes:day.outcomes === null ? null : mean(minutes),
      meanBuilds:day.outcomes === null ? null : mean(builds),
      ...(day.outcomes && day.outcomes <= 2 ? {issues:issues.map((issue,i) => ({id:issue.id, minutes:mean([minutes[i] ?? null]), builds:builds[i] ?? null}))} : {}) });
  }
  return {today:progress(today), days, historyIncomplete,
    health:facts.flatMap(issue=>issue.health ? [{id:issue.id,detail:issue.health}] : [])};
}
