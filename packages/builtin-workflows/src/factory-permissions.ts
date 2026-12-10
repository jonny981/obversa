export type FactoryActionKind = 'prepare' | 'start' | 'retry' | 'push' | 'publish' | 'pr-edit' | 'tracker'
  | 'stop' | 'spend' | 'budget' | 'merge' | 'delete';

export interface FactoryRequest { kind: FactoryActionKind; target: string; tokens?: number; budgetScope?: 'run' | 'day' }

export interface FactoryActionPresentation {
  baseCommit?: string;
  issue?: { id: string; title: string };
  pullRequest?: { number: number; base: string };
  commit?: string;
  effect?: string;
  raiseBudget?: FactoryRequest;
}

/** The host supplies this from its own saved records, never from a model reply. */
export interface FactoryAction {
  request: FactoryRequest;
  target: string;
  effect: string;
  revision: string;
  presentation?: FactoryActionPresentation;
  branch?: { name: string; default: string; issue: string };
  review?: {
    candidate: string;
    description: string;
    approvedCandidate?: string;
    approvedDescription?: string;
    checks?: { candidate: string; green: boolean };
  };
  autoMerge?: boolean;
  tracker?: 'in-progress' | 'in-review' | 'link-pr' | 'agreed-plan';
  workerStarted?: boolean;
  pullRequestOpen?: boolean;
  planAgreed?: boolean;
  spend?: { estimated: number; runUsed: number; runLimit?: number; dayUsed: number; dayLimit?: number; incomplete?: boolean };
}

export interface FactoryCommands {
  pending?(): Promise<readonly FactoryRequest[]>;
  /** Acknowledge a settled workflow request. Repeated calls carry the same receipt ID. */
  settled?(action: FactoryAction, status: 'applied' | 'rejected', receiptId: string): Promise<void>;
  resolve(request: FactoryRequest, purpose?: 'display' | 'execute'): Promise<FactoryAction | undefined>;
  execute(action: FactoryAction, receiptId: string, authorization: 'owner' | 'automatic'): Promise<void>;
}

export type FactoryActionDecision = { status: 'allow' } | { status: 'ask' | 'deny'; reason: string };

/** Accept only an explicit owner command, never prose emitted by the engine or read from a ticket. */
export function factoryRequest(text: string): FactoryRequest | undefined {
  const match = /^(?:please +)?\/?(prepare|start|retry|push|publish|pr-edit|tracker|merge|stop|delete|spend|(?:change +)?budget) +([a-z0-9][a-z0-9-]*)(?: +(?:to +)?(\d+))?[.!]?$/i.exec(text.trim());
  if (!match) return undefined;
  const kind = match[1]!.toLowerCase().replace(/^change +/, '') as FactoryActionKind;
  const tokens = match[3] === undefined ? undefined : Number(match[3]);
  if ((kind === 'budget' || kind === 'spend') !== (tokens !== undefined)) return undefined;
  return { kind, target: match[2]!, ...(tokens !== undefined && { tokens }) };
}

const allow = { status: 'allow' } as const;
const deny = (reason: string): FactoryActionDecision => ({ status: 'deny', reason });
const ask = (confirmed: boolean, reason: string): FactoryActionDecision => confirmed ? allow : { status: 'ask', reason };
const branchName = (name: string) => name.replace(/^refs\/heads\//, '');
const safeBranch = (name: string) => /^[\w.-]+(?:\/[\w.-]+)*$/.test(name)
  && !name.includes('..') && name.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
const kinds = new Set<string>(['prepare', 'start', 'retry', 'push', 'publish', 'pr-edit', 'tracker', 'stop', 'spend', 'budget', 'merge', 'delete']);
const validNumber = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** Check a resolved action again immediately before executing it. Confirmation only clears a request to ask. */
export function authorizeFactoryAction(action: FactoryAction, confirmed = false): FactoryActionDecision {
  const { request, branch, review, tracker, spend } = action;
  if (!kinds.has(request.kind)) return deny('That factory action is unsupported.');
  if (!request.target.trim() || !action.revision.trim() || !action.target.trim() || !action.effect.trim())
    return deny('The target, expected effect and saved revision are required.');
  const issueBranch = !!branch && [branch.name, branch.default, branch.issue].map(branchName).every(safeBranch)
    && branchName(branch.name) === branchName(branch.issue) && branchName(branch.name) !== branchName(branch.default);
  const approvedCandidate = !!review?.candidate && review.approvedCandidate === review.candidate;
  const approvedDescription = !!review?.description && review.approvedDescription === review.description;
  if (['push', 'publish', 'pr-edit', 'merge'].includes(request.kind) && !issueBranch)
    return deny('Only the assigned issue branch can be changed. The default branch is protected.');
  if (['publish', 'pr-edit', 'merge'].includes(request.kind) && !approvedCandidate)
    return deny('The owner must approve the exact candidate first.');
  if (request.kind === 'publish' && !approvedDescription)
    return deny('The new pull request must use the exact approved description.');
  if (request.kind === 'pr-edit' && (!action.pullRequestOpen || !review?.description))
    return deny('An open pull request and its saved description are required.');
  if (request.kind === 'tracker') {
    const permitted = tracker === 'in-progress' ? action.workerStarted
      : tracker === 'agreed-plan' ? action.planAgreed
      : (tracker === 'in-review' || tracker === 'link-pr') && issueBranch && approvedCandidate && action.pullRequestOpen;
    if (!permitted) return deny('Tracker writes require an actual worker start, open pull request or agreed project plan.');
  }
  if (request.kind === 'merge') {
    if (!action.pullRequestOpen || review?.checks?.green !== true || review.checks.candidate !== review.candidate)
      return deny('Merge requires an open pull request and green checks on the exact approved commit.');
    if (action.autoMerge !== true) return ask(confirmed, 'Merge needs your agreement.');
  }
  if (request.kind === 'delete') return ask(confirmed, 'Delete needs your agreement.');
  if (request.kind === 'budget') {
    if(request.budgetScope!==undefined && request.budgetScope!=='run' && request.budgetScope!=='day') return deny('The budget scope is unsupported.');
    if (request.tokens === undefined || !validNumber(request.tokens) || request.tokens === 0) return deny('Provide a positive token budget.');
    return ask(confirmed, 'Changing a budget needs your agreement.');
  }
  if (spend && ![spend.estimated, spend.runUsed, spend.runLimit, spend.dayUsed, spend.dayLimit]
    .every(value => value === undefined || validNumber(value))) return deny('The host could not verify the token estimate.');
  if (spend?.incomplete && (spend.dayLimit !== undefined || spend.runLimit !== undefined))
    return ask(confirmed, 'The host could not verify your configured token limit.');
  if (request.kind === 'spend' || spend && (
    spend.runLimit !== undefined && spend.runUsed + spend.estimated > spend.runLimit ||
    spend.dayLimit !== undefined && spend.dayUsed + spend.estimated > spend.dayLimit
  )) return ask(confirmed, 'The estimated spend needs your agreement.');
  return allow;
}
