import { createHash } from 'node:crypto';
import { modelIdentity } from '@obversa/api';
import { execFile } from 'node:child_process';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  run, agentJob, approval, commandJob, fnJob, gateJob, kickback, pipeline, predicate, review, workspaceTree,
  type AgentResult, type UsageReceipt, type Job, type JobContext, type Outcome, type PipelineStage, type TeamSeat, type RunOptions,
} from '@obversa/runtime';
import { hasHardTokenBudget, tokenBudgetSnapshot } from '@obversa/runtime/workflow-support';
import type { TestCommand } from './types.js';
import { evaluateDecision } from './typed-decision.js';
import { describeFinding, describeReport, readTicketReview, readReviewItems, singletonItem, type ReviewItem, reviewChecks, type ReviewName, type TicketFinding, type TicketReview, type ReviewSummary } from './ticket-review.js';
import { emptyHistory, nextRound, type RoundHistory, type JudgedFinding } from './ticket-judgment.js';
import { readContinuePrompt, readSameChangeQuestion, readPrompt, renderPrompt } from './workflow-files.js';

import { block, type Block } from './factory-block.js';
import { composeTicket, type TicketBrief, type IssueComposition, type TicketCandidate, type ReviewedCommit } from './ticket-issue.js';

export type { TicketCandidate, ReviewedCommit } from './ticket-issue.js';

type DecisionValue = boolean | string | number | null;
type DecisionOutput = Readonly<Record<string, DecisionValue>>;
type FactSource =
  | { readonly kind: 'fact'; readonly name: string }
  | { readonly kind: 'decision-output'; readonly stage: string; readonly property: string };
type TicketDecision = Parameters<typeof evaluateDecision>[0] & {
  readonly facts: Readonly<Record<string, FactSource>>;
  readonly on: { readonly property: string; readonly branches: Readonly<Record<string, string>> };
};

interface ReviewRouting {
  readonly proposed: JudgedFinding[];
  readonly held: string[];
  readonly verifierHeld?: VerifierHeld;
  readonly synthesis?: unknown;
  readonly verifications?: unknown;
}

export interface TicketDeliveryConfig {
  readonly issue?: IssueComposition;
  readonly decisions?: { readonly route?: TicketDecision; readonly progress?: TicketDecision };
  readonly decisionOutputs?: Readonly<Record<string, DecisionOutput>>;
  readonly ticket: string;
  readonly names?: {
    readonly ticket: string; readonly buildNode: string; readonly buildLoop: string; readonly writer: string;
    readonly approveNode: string; readonly gate: string; readonly shipNode: string;
  };
  readonly brief: string;
  readonly destination: string;
  readonly memory: (ticket: string, signal: AbortSignal) => Promise<string | { readonly log: string; readonly rules: string }>;
  readonly loop: {
    readonly body: TeamSeat;
    /** Continue the builder's own session for repairs unless a fresh session is needed. */
    readonly session?: 'continue' | 'fresh';
    readonly until: readonly ((TestCommand & { readonly script?: string }) | {
      readonly kind: 'predicate';
      readonly test: (ctx: JobContext, last: Outcome | undefined) => boolean | Promise<boolean>;
      readonly reason: string;
    })[];
    readonly review: TeamSeat | readonly { readonly name: ReviewName; readonly seat: TeamSeat; readonly prompt: string }[];
    readonly sameChange?: TeamSeat;
    readonly synthesise?: { readonly seat: TeamSeat; readonly prompt: string };
    readonly verify?: { readonly seat: TeamSeat; readonly prompt: string };
    /** Total builds, including the first attempt. */
    readonly max?: number;
    readonly commit?: boolean;
  };
  readonly reviewKind?: 'delivery' | 'correctness';
  readonly projectRules?: string;
  readonly openItems?: string;
  readonly files?: {
    readonly workflowUrl: string | URL;
    readonly build: string;
    readonly review?: string;
    readonly sameChange?: string;
    readonly approve: string;
    readonly continueRepairs?: string;
  };
  /** Retain a local commit without moving the worktree HEAD or the landing destination. */
  readonly checkpoint?: (candidate: TicketCandidate, ctx: JobContext) => Promise<string>;
  /** The host returns pass only for a durable human answer about this candidate. */
  readonly signoff: (candidate: TicketCandidate, question: string, ctx: JobContext, gateName?: string) => Promise<Outcome>;
  /** Set only when repeating land recovers the recorded result without repeating its effect. */
  readonly landingRetrySafe?: boolean;
  /** Apply only this immutable Git tree, if the destination still points to base. */
  readonly land: (candidate: TicketCandidate, ctx: JobContext) => Promise<Outcome>;
}

const defaults = {
  workflowUrl: import.meta.url, build: '../assets/ticket/prompts/implement.md', review: '../assets/runtime/review.md',
  approve: '../assets/ticket/prompts/approve.md',
};

function filesFor(config: TicketDeliveryConfig) {
  if (config.files) return config.files;
  if (config.reviewKind !== 'correctness') return defaults;
  return { ...defaults, review: '../assets/runtime/correctness-review.md' };
}

const exec = promisify(execFile);
async function git(ctx: JobContext, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: ctx.workspace.dir, signal: ctx.signal, maxBuffer: 8 * 1024 * 1024 });
  return stdout;
}

async function tree(ctx: JobContext): Promise<string> {
  const value = await workspaceTree({ cwd: ctx.workspace.dir, signal: ctx.signal, excludePaths: [...ctx.fingerprintExcludePaths ?? []] });
  if (!value) throw new Error('Cannot capture the ticket worktree');
  return value;
}

async function snapshot(config: TicketDeliveryConfig, ctx: JobContext) {
  const [root, gitDir, commonDir] = (await git(ctx, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir')).trimEnd().split('\n');
  if (root !== await realpath(ctx.workspace.dir) || gitDir === commonDir) {
    throw new Error('Ticket delivery requires the root of a dedicated linked Git worktree');
  }
  const base = (await git(ctx, 'rev-parse', 'HEAD')).trim();
  if (await tree(ctx) !== (await git(ctx, 'rev-parse', base + '^{tree}')).trim()) throw new Error('The ticket must start in a clean worktree');
  const files = filesFor(config);
  const reviewers = config.loop.review;
  const panel = 'engine' in reviewers ? [] : reviewers.map(({ name, prompt }) => ({ name, file: readPrompt(files.workflowUrl, prompt) }));
  const scripts: Record<string, string> = {};
  for (const check of config.loop.until) {
    if ('kind' in check || !check.script) continue;
    const path = await realpath(new URL(check.script, files.workflowUrl));
    const fromWorktree = relative(root!, path);
    if (!(isAbsolute(fromWorktree) || fromWorktree === '..' || fromWorktree.startsWith('..' + sep))) {
      throw new Error(check.script + ' must be in the operator directory outside the builder worktree');
    }
    scripts[check.script] = await readFile(path, 'utf8');
  }
  const verify = config.loop.verify && readPrompt(files.workflowUrl, config.loop.verify.prompt);
  const inputs = {
    scripts,
    verify,
    synthesise: config.loop.synthesise && readPrompt(files.workflowUrl, config.loop.synthesise.prompt),
    verifyFirst: Boolean(verify),
    omitVerifierDescription: true,
    verifyFormat: verify && !/"confirmed"\s*:/u.test(verify.source) ? 'verdict' : undefined,
    sameChange: !config.loop.synthesise && config.loop.sameChange ? readSameChangeQuestion(files.workflowUrl, config.files?.sameChange) : undefined,
    continueRepairs: readContinuePrompt(files.workflowUrl, config.files?.continueRepairs),
    projectRules: config.projectRules ?? '', openItems: config.openItems ?? '',
    base, ticket: config.ticket, brief: config.brief, destination: config.destination,
    build: readPrompt(files.workflowUrl, files.build),
    review: 'engine' in reviewers ? readPrompt(files.workflowUrl, files.review!) : undefined,
    panel,
    approve: readPrompt(files.workflowUrl, files.approve),
  };
  // Render once with empty values, so even an error in the last step is found before the first model call.
  const fields = { ticket: '', brief: '', memory: '', projectRules: '', openItems: '' };
  renderPrompt(inputs.continueRepairs, { ticket: '', reason: '', open: '' });
  renderPrompt(inputs.build, { ...fields, feedback: '' });
  if (inputs.synthesise) renderPrompt(inputs.synthesise, { brief: '', findings: '' });
  if (inputs.verify) renderPrompt(inputs.verify, { brief: '', others: '', finding: '', diff: '', builderReport: '', commitMessage: '' });
  for (const file of inputs.review ? [inputs.review] : panel.map(({ file }) => file)) renderPrompt(file, { ...fields, diff: '', builderReport: '', commitMessage: '' });
  renderPrompt(inputs.approve, { ticket: '', destination: '', brief: '', checks: '', base: '', tree: '', held: '', report: '', milestone: '', reviewedDiff: '', builderReport: '', commitMessage: '' });
  if (config.loop.commit && !/\{\{\s*milestone\s*\}\}/u.test(inputs.approve.source)) {
    throw new Error(inputs.approve.path + ':1: checkpoint approval requires {{milestone}}');
  }
  const recalled = await config.memory(config.ticket, ctx.signal);
  const memory = typeof recalled === 'string' ? recalled : recalled.log;
  const projectRules = typeof recalled === 'string' ? inputs.projectRules : [inputs.projectRules, recalled.rules].filter(Boolean).join('\n\n');
  return { ...inputs, memory, projectRules };
}

type Inputs = Awaited<ReturnType<typeof snapshot>>;
interface VerifierHeld { contradictions?: string[]; note_for_later: string[]; refuted: string[] }
type TicketHistory = RoundHistory & {
  verifierHeld?: VerifierHeld;
  builder?: {
    sessionHandle?: string;
    context?: { usedTokens: number; limitTokens: number };
    continued: boolean;
    freshNext?: boolean;
    triedFreshForStall?: boolean;
  };
};

function freshBeforeAsking(history: TicketHistory): TicketHistory | undefined {
  if (!history.builder?.continued || history.builder.triedFreshForStall) return;
  return { ...history, builder: { ...history.builder, freshNext: true, triedFreshForStall: true } };
}
interface BuildRecord { readonly builderReport?: string; readonly held: string[]; readonly history?: TicketHistory }
interface Findings extends TicketReview, BuildRecord { readonly tree: string }
const inputsOf = (ctx: JobContext) => ctx.needs!.inputs!.data as Inputs;
interface CheckedCandidate extends TicketCandidate {
  readonly description?: { readonly builderReport: string; readonly commitMessage?: string; readonly checks?: ReviewedCommit['checks'] };
}
const checkedOf = (ctx: JobContext) => (ctx.needs!.checkpoint ?? ctx.needs!.checks)!.data as CheckedCandidate;
function candidateOf(ctx: JobContext): TicketCandidate {
  const { description: _description, ...candidate } = checkedOf(ctx);
  return candidate;
}
const noCommitMessage = 'No commit message is available for this checked tree.';
function reviewerDescription(ctx: JobContext) {
  const description = checkedOf(ctx).description;
  return { builderReport: description?.builderReport ?? '', commitMessage: description?.commitMessage ?? noCommitMessage };
}

async function verifyCandidate(ctx: JobContext, candidate: TicketCandidate) {
  if ((await git(ctx, 'rev-parse', 'HEAD')).trim() !== candidate.base || await tree(ctx) !== candidate.tree) {
    throw new Error('The ticket worktree changed after checks');
  }
  if (candidate.commit !== undefined) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.commit)
        || (await git(ctx, '--no-replace-objects', 'cat-file', '-t', candidate.commit)).trim() !== 'commit') {
      throw new Error('Checkpoint must return the full ID of a Git commit');
    }
    const object = await git(ctx, '--no-replace-objects', 'cat-file', 'commit', candidate.commit);
    const headers = object.split('\n\n', 1)[0]!.split('\n');
    const parents = headers.filter(header => header.startsWith('parent '));
    if (headers[0] !== 'tree ' + candidate.tree || parents.length !== 1 || parents[0] !== 'parent ' + candidate.base) {
      throw new Error('Checkpoint must contain the reviewed tree and exactly its starting commit as parent');
    }
  }
}

function builderUsage(receipts: readonly UsageReceipt[]): UsageReceipt {
  if (receipts.length === 1) return receipts[0]!;
  if (!receipts.length) return { kind: 'unknown' };
  const total = { kind: 'reported' as const, inputTokens: 0, outputTokens: 0 } as Extract<UsageReceipt, { kind: 'reported' }>;
  for (const receipt of receipts) {
    if (receipt.kind === 'unknown') return receipt;
    total.inputTokens += receipt.inputTokens;
    total.outputTokens += receipt.outputTokens;
    for (const key of ['cacheReadInputTokens', 'cacheCreationInputTokens'] as const) {
      if (receipt[key] !== undefined) total[key] = (total[key] ?? 0) + receipt[key];
    }
  }
  return total;
}

async function turn(seat: TeamSeat, mode: 'write' | 'read' | 'none', prompt: string, ctx: JobContext, label?: string,
  session?: { handle: string | null | undefined; record: (result: AgentResult) => void }): Promise<Outcome> {
  const tools = [...seat.identity.tools].filter((tool) => mode === 'write' || (mode === 'read' && /^(read|read_file|list_dir|grep|glob)$/i.test(tool)));
  const result = await agentJob({
    label, engine: seat.engine, identity: seat.identity, model: seat.identity.model, prompt, workspaceMode: mode,
    tools, allowedTools: tools,
    ...(session?.handle !== undefined && { sessionHandle: session.handle }),
    ...(mode === 'write' ? {} : { outcome: (text: string): Outcome => ({ status: 'pass', data: text }) }),
    onResult(result) {
      session?.record(result);
      if (mode === 'none' && result.effective.model !== seat.identity.model) throw new Error('Comparison returned a different model');
      const effective = result.effective;
      const family = effective.modelFamily ?? (effective.model && (effective.model === seat.identity.model
        ? seat.identity.modelFamily : modelIdentity(effective.model).modelFamily));
      if (family !== seat.identity.modelFamily) throw new Error('The engine reported a different model family');
    },
  })(ctx);
  if (result.error?.code === 'BUDGET') return { ...result, status: 'paused' };
  return result;
}

function pairEvidence(finding: Exclude<TicketFinding, string>) {
  const location = { path: finding.path, startLine: finding.startLine ?? null, endLine: finding.endLine ?? null };
  return finding.check === 'cut'
    ? { ...location, cut: finding.cut, linesRemoved: finding.linesRemoved, safety: finding.safety, unused: finding.unused, searches: finding.searches ?? null }
    : { ...location, issue: finding.issue, evidence: finding.evidence, fix: finding.fix };
}

async function compareFindings(proposed: JudgedFinding[], seat: TeamSeat, file: NonNullable<Inputs['sameChange']>, ctx: JobContext) {
  const dropped = new Set<number>();
  const comparisons = [];
  for (let i = 0; i < proposed.length; i++) {
    const first = proposed[i]!.finding;
    if (dropped.has(i) || typeof first === 'string' || !first.path) continue;
    for (let j = i + 1; j < proposed.length; j++) {
      const second = proposed[j]!.finding;
      if (dropped.has(j) || typeof second === 'string' || first.path !== second.path) continue;
      ctx.signal.throwIfAborted();
      let probability: number | undefined;
      let reason: string | undefined;
      if (file.model !== seat.identity.model) reason = 'The seat differs from the measured model';
      else {
        const prompt = JSON.stringify({ state: { first: pairEvidence(first), second: pairEvidence(second) }, questions: { 'finding-1:same': file.question } });
        const answer = await turn(seat, 'none', prompt, { ...ctx, skippedFindings: undefined });
        ctx.signal.throwIfAborted();
        if (answer.status === 'aborted' || answer.error?.code === 'BUDGET') return { stopped: answer, retained: proposed, comparisons };
        if (answer.status === 'pass') {
          try {
            const result = JSON.parse(String(answer.data))?.['finding-1:same'];
            if (result?.type === 'noul' && typeof result.noul === 'number' && result.noul >= 0 && result.noul <= 1) probability = result.noul;
          } catch { /* Unreadable answers keep both findings. */ }
          if (probability === undefined) reason = 'Invalid same-change probability';
        } else reason = answer.summary ?? answer.status;
      }
      const drop = probability !== undefined && probability >= file.bar;
      if (drop) dropped.add(j);
      comparisons.push({ first: i, second: j, firstFinding: proposed[i]!.note, secondFinding: proposed[j]!.note,
        probability, bar: file.bar, question: file.sha256, model: seat.identity.model, dropped: drop, reason });
    }
  }
  return { retained: proposed.filter((_, index) => !dropped.has(index)), comparisons };
}

// A citation must identify existing lines in a regular file from the reviewed Git tree.
async function hasCitedLines(ctx: JobContext, tree: string, citation: unknown, sourcePaths: readonly string[]): Promise<boolean> {
  if (typeof citation !== 'string') return false;
  const match = /^([^\r\n]+):(\d+)(?:-(\d+))?$/u.exec(citation);
  if (!match) return false;
  const [, path, first, last] = match;
  const start = Number(first), end = Number(last ?? first);
  if (!path || isAbsolute(path) || path.split('/').some(part => !part || part === '..' || part === '.') || !(start >= 1 && end >= start)) return false;
  let entry = await git(ctx, '--literal-pathspecs', 'ls-tree', '-z', tree, '--', path);
  if (!entry && !path.includes('/')) {
    const matches = sourcePaths.filter(source => source.endsWith('/' + path));
    if (matches.length === 1) entry = await git(ctx, '--literal-pathspecs', 'ls-tree', '-z', tree, '--', matches[0]!);
  }
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/u.exec(entry)?.[1];
  if (!blob) return false;
  const content = await git(ctx, 'cat-file', 'blob', blob);
  return Boolean(content) && end <= content.replace(/\n$/u, '').split('\n').length;
}

type VerifierVerdict = 'send_back' | 'note_for_later' | 'refuted';
interface Verification {
  verdict: VerifierVerdict;
  evidence: string;
  reason: string;
}

function responseObject(text: string) {
  const parts = text.trim().split('```');
  // Prose may surround one fenced answer. Competing objects or fences leave the finding with the builder.
  const singleFence = parts.length === 3 && ![parts[0]!, parts[2]!].some(prose => /\{[\s\S]*\}/u.test(prose));
  return JSON.parse(singleFence ? parts[1]!.replace(/^json\s*/u, '') : text);
}

async function verifierDecision(text: string, format: string | undefined, cited: (citation: string) => Promise<boolean>): Promise<Verification | undefined> {
  const answer = responseObject(text);
  if (typeof answer?.reason !== 'string' || !answer.reason.trim()) return;
  if (format !== 'verdict') {
    if (typeof answer.confirmed === 'boolean' && typeof answer.evidence === 'string' && await cited(answer.evidence)) {
      return { verdict: answer.confirmed ? 'send_back' : 'refuted', evidence: answer.evidence, reason: answer.reason };
    }
    return;
  }
  const { verdict, reason } = answer;
  if (!['send_back', 'note_for_later', 'refuted'].includes(verdict)) return;
  for (const key of ['true_in_code', 'genuine_not_speculative', 'needed_for_brief', 'introduced_here', 'tangential', 'strong_case_here', 'effort', 'benefit', 'ship_without']) {
    const field = answer[key];
    if (!field || typeof field.evidence !== 'string' || (key === 'effort' || key === 'benefit'
      ? !['small', 'medium', 'large'].includes(field.answer) : typeof field.answer !== 'boolean')) return;
    const citations = field.evidence.matchAll(/(?:^|[\s`(])([\w@./-]+:\d+(?:-\d+)?)/gu);
    let valid = false;
    for (const [, citation] of citations) {
      if (await cited(citation!)) { valid = true; break; }
    }
    if (!valid) return;
  }
  return { verdict, reason, evidence: (verdict === 'note_for_later' ? answer.ship_without : answer.true_in_code).evidence };
}

// The worktree may have uncommitted changes. A historical message belongs here only if its commit has this tree.
async function matchingCommitMessage(ctx: JobContext, candidate: TicketCandidate, report: string) {
  for (const oid of new Set([...(report.match(/\b(?:[a-fA-F0-9]{64}|[a-fA-F0-9]{40})\b/gu) ?? []), ...(candidate.commit ? [candidate.commit] : []), candidate.base])) {
    try {
      if ((await git(ctx, '--no-replace-objects', 'cat-file', '-t', oid)).trim() !== 'commit') continue;
      const commit = await git(ctx, '--no-replace-objects', 'cat-file', 'commit', oid);
      if (commit.startsWith('tree ' + candidate.tree + '\n')) return oid + '\n' + commit.slice(commit.indexOf('\n\n') + 2).trimEnd();
    } catch { ctx.signal.throwIfAborted(); }
  }
  return undefined;
}

// A send-back carries its revision across rounds and restarts. Its stage's result data stays in the record.
type SavedRevision = NonNullable<Outcome['revision']> & { ticketHistory?: TicketHistory };
function withHeldFindings(result: Outcome, held: readonly string[], history?: TicketHistory): Outcome {
  if (!result.revision) return result;
  return { ...result, revision: { ...result.revision, ...(history && { ticketHistory: history }), findings: [
    ...result.revision.findings ?? [],
    ...held.map((evidence) => ({ evidence, decision: 'deferred' as const })),
  ] } };
}

export function reviewedBuild(config: Omit<TicketDeliveryConfig, 'ticket' | 'brief'>, options: RunOptions): Block<TicketBrief, ReviewedCommit> {
  return block('build', async input => {
    const { outcome } = await run(ticketBuild({ ...config, ...input }), options);
    if (outcome.status !== 'pass') throw new Error(outcome.summary ?? 'Build ended with ' + outcome.status);
    return (outcome.data as { reviewed: { data: ReviewedCommit } }).reviewed.data;
  });
}

export function ticketBuild(config: TicketDeliveryConfig): Job {
  if (!config.loop.commit) throw new TypeError('A reviewed build requires a local checkpoint commit');
  return deliveryJob(config, true);
}

export function ticketDelivery(config: TicketDeliveryConfig): Job { return deliveryJob(config, false); }

function deliveryJob(config: TicketDeliveryConfig, buildOnly: boolean): Job {
  const { body, session = 'continue', until, review: reviewer, max, commit } = config.loop;
  if (session !== 'continue' && session !== 'fresh') throw new TypeError('loop.session must be continue or fresh');
  const { route, progress } = config.decisions ?? {};
  if (commit !== undefined && typeof commit !== 'boolean') throw new TypeError('loop.commit must be a boolean');
  if (commit && typeof config.checkpoint !== 'function') throw new TypeError('loop.commit needs a local checkpoint binding');
  if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) throw new TypeError('loop.max must be a positive safe whole number');
  if (!config.ticket.trim() || !config.brief.trim() || !config.destination.trim()) throw new Error('Ticket, brief and destination are required');
  const panel = 'engine' in reviewer ? undefined : reviewer;
  if (panel && (config.reviewKind === 'correctness' || panel.length !== 3 ||
      new Set(panel.map(({ name }) => name)).size !== 3 || panel.some(({ name }) => !Object.hasOwn(reviewChecks, name)))) {
    throw new Error('Delivery review panel needs exactly one spec, standards and simplify reviewer');
  }
  const seats = 'engine' in reviewer ? [reviewer] : reviewer.map(({ seat }) => seat);
  const verifier = config.loop.verify;
  const synthesiser = config.loop.synthesise;
  if (synthesiser && !verifier) throw new Error('Review synthesis requires an item verifier');
  if (verifier && (!verifier.seat.identity.modelFamily || seats.some(({ identity }) => identity.modelFamily === verifier.seat.identity.modelFamily))) {
    throw new Error('The verifier must use a different model family from every reviewer so an independent model checks their findings');
  }
  if (!body.identity.modelFamily || seats.some(({ identity }) => !identity.modelFamily || body.identity.modelFamily === identity.modelFamily)) {
    throw new Error('Every reviewer must use a different model family from the builder');
  }
  if (!until.length || until.some((check) => 'kind' in check
      ? check.kind !== 'predicate' || typeof check.test !== 'function' || !check.reason.trim() : !check.command.trim())) {
    throw new Error('Supply at least one valid until check');
  }
  const files = filesFor(config);
  if (!panel && !files.review) throw new Error('Single-seat review needs a review prompt');
  const identity = JSON.stringify({
    ticket: config.ticket, brief: config.brief, destination: config.destination,
    until: until.map(check => 'kind' in check ? { kind: check.kind, reason: check.reason, test: check.test.toString() } : check), max,
    reviewKind: config.reviewKind ?? 'delivery', projectRules: config.projectRules ?? '', openItems: config.openItems ?? '',
    seats: [body, ...seats].map(seat => seat.identity),
    ...(session === 'fresh' && { session }),
    files,
    ...(config.decisions && { decisions: [route, progress].flatMap(stage => {
      if (!stage) return [];
      const { seat, ...definition } = stage;
      return [{ ...definition, seat: seat.identity }];
    }) }),
    ...(config.decisionOutputs && { decisionOutputs: config.decisionOutputs }),
    ...(synthesiser && { synthesise: { prompt: synthesiser.prompt, seat: synthesiser.seat.identity } }),
    ...(verifier && { verify: { prompt: verifier.prompt, seat: verifier.seat.identity } }),
    ...(config.loop.sameChange && { sameChange: config.loop.sameChange.identity }),
    ...(commit && { commit: true }),
    ...(config.landingRetrySafe === true && { landingRetrySafe: true }),
    ...(config.names && { names: config.names }),
    ...(panel && { reviewers: panel.map(({ name, prompt }) => ({ name, prompt })) }),
  });

  const build = fnJob(config.names?.buildLoop ?? 'build', async (ctx) => {
    const inputs = inputsOf(ctx);
    if (max === undefined && !hasHardTokenBudget(ctx)) return { status: 'paused', summary: 'Set a positive hard token budget for an uncapped ticket.' };
    const revision = ctx.lastReview?.revision as SavedRevision | undefined;
    const findings = revision?.findings ?? [];
    const feedback = [revision?.reason ?? ctx.lastReview?.summary, ...findings.filter((entry) => entry.decision !== 'deferred').map((entry) => entry.evidence)];
    const history: TicketHistory = revision?.ticketHistory ?? emptyHistory();
    const previous = history.builder;
    const nearContext = previous?.sessionHandle && previous.context && previous.context.usedTokens >= previous.context.limitTokens * 0.9;
    const freshReason = session === 'fresh' ? 'configured' : previous?.freshNext ? 'stall'
      : nearContext ? 'near-context' : previous?.sessionHandle ? undefined : revision ? 'unavailable' : 'initial';
    const handle = session === 'fresh' ? undefined : freshReason ? null : previous?.sessionHandle;
    let receipt: AgentResult | undefined;
    const usageEvents: { usage: UsageReceipt; failed?: boolean }[] = [];
    const buildContext: JobContext = { ...ctx, emit(event) {
      if (event.kind === 'engine:usage') usageEvents.push(event);
      ctx.emit(event);
    } };
    const start = performance.now();
    const result = await turn(body, 'write', renderPrompt(inputs.build, {
      ...promptData(inputs), feedback: [...new Set(feedback.filter(Boolean))].join('\n'),
    }), buildContext, config.names?.writer, { handle, record: value => { receipt = value; } });
    const substitute = receipt && (receipt.sessionFallback === 'substitute' ||
      receipt.requested.model !== body.identity.model || [receipt.requested, receipt.effective].some(selection =>
        selection.adapter !== body.identity.adapter || selection.provider !== body.identity.provider));
    const fallback = substitute ? 'substitute' : receipt?.sessionFallback;
    const usage = builderUsage(receipt ? [...usageEvents.filter(event => event.failed).map(event => event.usage), receipt.usage]
      : usageEvents.map(event => event.usage));
    const continued = typeof handle === 'string' && !!receipt && !fallback;
    const effective = receipt?.effective;
    const builderAttempt = {
      mode: !receipt && typeof handle === 'string' ? 'unknown' : continued ? 'continued' : 'fresh',
      reason: fallback ?? freshReason ?? (receipt ? 'repair' : 'unconfirmed'),
      ...(effective && { engine: { adapter: effective.adapter, provider: effective.provider, modelFamily: effective.modelFamily, model: effective.model } }),
      elapsedMs: Math.round(performance.now() - start), usage,
    };
    if (result.status !== 'pass') return { ...result, data: { builderAttempt, ...(result.data !== undefined && { result: result.data }) } };
    const nextHandle = session === 'continue' && receipt && !substitute
      ? receipt?.sessionHandle ?? (continued ? handle : undefined) : undefined;
    const context = receipt?.sessionContext;
    return { ...result, data: { builderAttempt, builderReport: typeof result.data === 'string' ? result.data : result.summary,
      history: { ...history, builder: { continued, ...(nextHandle && { sessionHandle: nextHandle }),
        ...(context && Number.isFinite(context.usedTokens) && context.usedTokens >= 0 && Number.isFinite(context.limitTokens) &&
          context.limitTokens > 0 && { context }),
        ...(previous?.triedFreshForStall && { triedFreshForStall: true }) } },
      held: findings.filter(entry => entry.decision === 'deferred').map(entry => entry.evidence) } };
  });

  const continueRepairs = (ctx: JobContext, tree: string, reason: string, open: string[]) => {
    const inputs = inputsOf(ctx);
    return approval('continue ticket repairs', {
      question: renderPrompt(inputs.continueRepairs, { ticket: inputs.ticket, reason, open: open.join('\n') }),
      input: { ticket: inputs.ticket, tree, open, attempt: ctx.graph?.attempt ?? 1 },
    })(ctx);
  };

  const checks = fnJob('checks', async (ctx) => {
    const { ticket, base, destination } = inputsOf(ctx);
    const candidate = { ticket, base, destination, tree: await tree(ctx) };
    if (candidate.tree === (await git(ctx, 'rev-parse', base + '^{tree}')).trim()) throw new Error('The builder produced no change');
    const receipts: ReviewedCommit['checks'][number][] = [];
    for (const check of until) {
      const job = 'kind' in check
        ? gateJob(check.reason, predicate(check.test, check.reason), { target: 'build' })
        : commandJob(check.script ?? 'check', [check.command, ...check.args, ...(check.script ? [inputsOf(ctx).scripts[check.script]!] : [])], { target: 'build', timeoutMs: check.timeoutMs });
      const result = await job({ ...ctx, lastOutcome: ctx.needs?.build });
      if (result.status !== 'pass') {
        const { held, history } = ctx.needs!.build!.data as { held: string[]; history?: TicketHistory };
        const name = 'kind' in check ? check.reason : JSON.stringify(check);
        let count = history?.failedCheck?.name === name ? history.failedCheck.count + 1 : 1;
        if (max === undefined && count >= 3) {
          const fresh = history && freshBeforeAsking(history);
          if (fresh) return withHeldFindings(result, held, { ...fresh, failedCheck: { name, count } });
          const answer = await continueRepairs(ctx, candidate.tree, 'The same check failed after two repairs.', [result.revision?.reason ?? result.summary ?? name]);
          if (answer.status !== 'pass') return answer;
          const note = (answer.data as { note?: string }).note;
          if (note && result.revision) {
            return withHeldFindings(kickback('build', note + '\n' + result.revision.reason), held,
              { ...(history ?? emptyHistory()), failedCheck: { name, count: 0 } });
          }
          count = 0;
        }
        return withHeldFindings(result, held, { ...(history ?? emptyHistory()), failedCheck: { name, count } });
      }
      receipts.push({ command: 'kind' in check ? check.reason : [check.command, ...check.args, ...(check.script ? [check.script] : [])].join(' '),
        status: 'pass', output: typeof result.data === 'string' ? result.data : result.summary ?? '' });
    }
    await verifyCandidate(ctx, candidate);
    const builderReport = (ctx.needs!.build!.data as BuildRecord).builderReport ?? '';
    const commitMessage = await matchingCommitMessage(ctx, candidate, builderReport);
    return { status: 'pass', data: { ...candidate, description: { builderReport, commitMessage, checks: receipts } } };
  });

  async function checkedDiff(ctx: JobContext) {
    const candidate = candidateOf(ctx);
    await verifyCandidate(ctx, candidate);
    return git(ctx, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', candidate.base, candidate.tree);
  }

  const reviewStages: PipelineStage[] = [];
  if ('engine' in reviewer) {
    reviewStages.push({ name: 'review', needs: ['inputs', 'build', 'checks'], job: fnJob('review', async (ctx) => {
      const inputs = inputsOf(ctx);
      const diff = await checkedDiff(ctx);
      const result = await turn(reviewer, 'read', renderPrompt(inputs.review!, { ...promptData(inputs), ...reviewerDescription(ctx), diff }), ctx);
      if (result.status !== 'pass') return result;
      const report = readTicketReview(result.data as string, config.reviewKind ?? 'delivery');
      return { status: 'pass', data: { ...report, tree: candidateOf(ctx).tree, ...(ctx.needs!.build!.data as BuildRecord) } };
    }) });
  } else {
    // Separate completed stages let a restarted worker reuse every finished read of the same tree.
    reviewStages.push({ name: 'review-change', needs: ['checks'], job: fnJob('review-change', async (ctx) =>
      ({ status: 'pass', data: await checkedDiff(ctx) })) });
    for (const [index, { name, seat }] of reviewer.entries()) {
      const previous = index === 0 ? [] : ['review-' + reviewer[index - 1]!.name];
      reviewStages.push({ name: 'review-' + name, needs: ['inputs', 'checks', 'review-change', ...previous], job: fnJob(name, async (ctx) => {
        const inputs = inputsOf(ctx);
        await verifyCandidate(ctx, candidateOf(ctx));
        const diff = ctx.needs!['review-change']!.data as string;
        const file = inputs.panel!.find(entry => entry.name === name)!.file;
        const result = await turn(seat, 'read', renderPrompt(file, { ...promptData(inputs), ...reviewerDescription(ctx), diff }), ctx);
        if (result.status !== 'pass') return result;
        return { status: 'pass', data: { ...readTicketReview(result.data as string, name), tree: candidateOf(ctx).tree } };
      }) });
    }
    const names = Object.keys(reviewChecks).map(name => 'review-' + name);
    reviewStages.push({ name: 'review', needs: ['build', 'review-change', ...names], job: fnJob('review', (ctx) => {
      const reports = names.map(name => ctx.needs![name]!.data as TicketReview & { tree: string });
      return { status: 'pass', data: { findings: reports.flatMap(report => report.findings), summary: reports.at(-1)!.summary,
        tree: reports[0]!.tree, ...(ctx.needs!.build!.data as BuildRecord) } };
    }) });
  }

  const synthesise = fnJob('synthesise', async ctx => {
    const inputs = inputsOf(ctx);
    const report = ctx.needs!.review!.data as Findings;
    const candidate = { base: inputs.base, tree: report.tree, destination: inputs.destination, ticket: inputs.ticket };
    const sources = report.findings.map((finding, index) => {
      const role = typeof finding === 'string' ? undefined : panel?.find(member => reviewChecks[member.name] === finding.check);
      return { id: 'F' + (index + 1), finding, reviewer: role?.name ?? 'review', seat: (role?.seat ?? seats[0]!).identity };
    });
    const ids = sources.map(source => source.id);
    const originals = sources.map(({ id, finding }) => ({ ...(typeof finding === 'string' ? { check: 'quality', issue: finding } : finding), id }));
    const packet = JSON.stringify(originals, (key, value) => key === 'confidence' ? undefined : value, 2);
    const prompt = renderPrompt(inputs.synthesise!, { brief: inputs.brief, findings: '```json\n' + packet + '\n```' });
    const errors: string[] = [];
    let items: ReviewItem[] = [];
    let attempts = 0;
    while (sources.length && attempts < 2) {
      await verifyCandidate(ctx, candidate);
      attempts++;
      const result = await turn(synthesiser!.seat, 'read', prompt, { ...ctx, skippedFindings: undefined });
      await verifyCandidate(ctx, candidate);
      if (result.status === 'aborted' || result.error?.code === 'BUDGET') return result;
      try {
        if (result.status !== 'pass') throw new Error(result.summary ?? result.status);
        items = readReviewItems(responseObject(String(result.data)), ids);
        break;
      } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
    }
    const fallback = attempts === 2 && !items.length;
    if (fallback) items = sources.map(({ id, finding }) => singletonItem(finding, id));
    return { status: 'pass', data: { sources, items, attempts, errors, fallback } };
  });

  const checkNames = new Set(until.map(check => 'kind' in check ? check.reason :
    [check.command, ...check.args, ...(check.script ? [check.script] : [])].join(' ')));
  const hasDecisionReads = Boolean(verifier || config.loop.sameChange);
  const routeFindings = fnJob('route-findings', async (ctx) => {
    const report = ctx.needs!.review!.data as Findings;
    const synthesis = ctx.needs!.synthesise?.data as { sources: { id: string; finding: TicketFinding }[]; items: ReviewItem[] } | undefined;
    const proposed: JudgedFinding[] = [];
    const held = new Set(report.held);
    for (const finding of report.findings) {
      let note = describeFinding(finding);
      if (typeof finding !== 'string' && finding.proof && checkNames.has(finding.proof)) {
        note += ' — Check “' + finding.proof + '” passed on tree ' + report.tree + '.';
      }
      if (typeof finding !== 'string' && finding.check === 'cut' && finding.startLine === undefined && !synthesis) held.add(note + ' (suggestion without a line range)');
      else proposed.push({ finding, note });
    }
    const itemFor = new Map<JudgedFinding, ReviewItem>();
    if (synthesis) {
      const originals = proposed.splice(0);
      for (const item of synthesis.items) {
        const originalsForItem = item.sources.map(id => originals[synthesis.sources.findIndex(s => s.id === id)]!);
        const first = originalsForItem[0]!;
        const receipts = originalsForItem.flatMap(({ finding }) => typeof finding !== 'string' && finding.proof && checkNames.has(finding.proof)
          ? ['Check “' + finding.proof + '” passed on tree ' + report.tree + '.'] : []);
        const location = item.path && (item.startLine === null ? item.path : item.path + ':' + item.startLine + '–' + item.endLine);
        const note = [...new Set([item.title, location, item.issue, item.evidence, item.fix, ...receipts].filter(Boolean))].join(' — ');
        const entry = { finding: first.finding, note, check: item.check };
        proposed.push(entry);
        itemFor.set(entry, item);
      }
    }
    const inputs = inputsOf(ctx);
    const compare = (entries: JudgedFinding[]) => config.loop.sameChange && inputs.sameChange
      ? compareFindings(entries, config.loop.sameChange, inputs.sameChange, ctx) : undefined;
    let comparison = inputs.verifyFirst ? undefined : await compare(proposed);
    if (comparison?.stopped) return comparison.stopped;
    const remaining = comparison?.retained ?? proposed;
    const retained: JudgedFinding[] = [];
    const confirmed: JudgedFinding[] = [];
    const verifications = [];
    const verifierHeld: VerifierHeld = { contradictions: [...report.history?.verifierHeld?.contradictions ?? []], note_for_later: [...report.history?.verifierHeld?.note_for_later ?? []], refuted: [...report.history?.verifierHeld?.refuted ?? []] };
    if (verifier && inputs.verify) {
      const candidate = { base: inputs.base, tree: report.tree, destination: inputs.destination, ticket: inputs.ticket };
      const diff = /\{\{\s*diff\s*\}\}/u.test(inputs.verify.source) ? await git(ctx, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', inputs.base, report.tree) : '';
      // A saved verifier prompt keeps the inputs it was originally given.
      const builderReport = inputs.omitVerifierDescription ? '' : report.builderReport ?? '';
      const commitMessage = !inputs.omitVerifierDescription && remaining.length && /\{\{\s*commitMessage\s*\}\}/u.test(inputs.verify.source)
        ? (await matchingCommitMessage(ctx, candidate, builderReport) ?? noCommitMessage) : '';
      for (const [index, entry] of remaining.entries()) {
        await verifyCandidate(ctx, candidate);
        const item = itemFor.get(entry);
        const originals = item && synthesis ? synthesis.sources.filter(source => item.sources.includes(source.id)).map(source => source.finding) : [entry.finding];
        const sourcePaths = [...new Set(originals.flatMap(finding => typeof finding !== 'string' && finding.path ? [finding.path] : []))];
        const checked = new Map<string, boolean>();
        const cited = async (citation: string) => {
          if (!checked.has(citation)) checked.set(citation, await hasCitedLines(ctx, report.tree, citation, sourcePaths));
          return checked.get(citation)!;
        };
        const others = synthesis?.items.filter(other => other !== item) ?? [];
        const conflicts = others.filter(other => other.sources.some(id => item!.contradicts.includes(id)) || item!.sources.some(id => other.contradicts.includes(id)));
        for (const other of conflicts) {
          if (synthesis!.items.indexOf(other) > index) {
            verifierHeld.contradictions!.push([item!, other].map(side => side.sources.join(', ') + ' — ' + side.title + ' — ' + side.fix + ' — ' + side.evidence).join('\n') + '\nChecked tree ' + report.tree);
          }
        }
        const packet = item ? { check: item.check, title: item.title, path: item.path, startLine: item.startLine, endLine: item.endLine,
          issue: item.issue, evidence: item.evidence, fix: item.fix, ...(conflicts.length && { contradictedBy: conflicts.map(other => other.title) }) } : entry.finding;
        const finding = JSON.stringify(packet, (key, value) => key === 'confidence' ? undefined : value, 2);
        const prompt = renderPrompt(inputs.verify, { brief: inputs.brief, builderReport, commitMessage,
          others: others.map(other => '- ' + other.check + ': ' + other.title).join('\n') || 'None: this is the only item.',
          finding: inputs.verifyFormat === 'verdict' ? '```json\n' + finding + '\n```' : finding,
          diff: inputs.verifyFormat === 'verdict' ? '```diff\n' + diff + '```' : diff });
        const result = await turn(verifier.seat, 'read', prompt, { ...ctx, skippedFindings: undefined });
        await verifyCandidate(ctx, candidate);
        if (result.status === 'aborted' || result.error?.code === 'BUDGET') return result;
        let decision: Verification | undefined;
        if (result.status === 'pass') {
          try { decision = await verifierDecision(String(result.data), inputs.verifyFormat, cited); }
          catch { ctx.signal.throwIfAborted(); }
        }
        verifications.push({ ...(item && { sources: item.sources }), finding: entry.note, ...decision, reason: decision?.reason ?? (result.status === 'pass' ? 'Missing verdict or checked citation' : result.summary ?? result.status), tree: report.tree });
        if (decision && decision.verdict !== 'send_back') {
          verifierHeld[decision.verdict].push(entry.note + ' — ' + decision.reason + ' — ' + decision.evidence + ' (checked tree ' + report.tree + ')');
        }
        else {
          retained.push(entry);
          if (decision?.verdict === 'send_back') confirmed.push(entry);
        }
      }
    }
    let routed = verifier && inputs.verify ? retained : remaining;
    if (inputs.verifyFirst && !synthesis) {
      comparison = await compare(confirmed);
      if (comparison?.stopped) return comparison.stopped;
      if (comparison) {
        const dropped = new Set(confirmed.filter(entry => !comparison!.retained.includes(entry)));
        routed = retained.filter(entry => !dropped.has(entry));
      }
    }
    const audit = { ...(synthesis && { synthesis }), ...(comparison && { sameChangeComparisons: comparison.comparisons }), ...(verifier && { verifications }) };
    return { status: 'pass', data: { proposed: routed, held: [...held], verifierHeld, ...audit } };
  });

  async function reviewRouting(ctx: JobContext): Promise<Outcome> {
    return ctx.needs!['route-findings'] ?? await routeFindings(ctx);
  }
  const reviewDependencies = ['inputs', 'review', ...(hasDecisionReads ? ['route-findings'] : [])];
  const decisionStages: PipelineStage[] = [];
  function outcomeOf(ctx: JobContext, stage?: TicketDecision) {
    return stage && ctx.needs?.[stage.name]?.data as { route: string; properties: DecisionOutput } | undefined;
  }
  async function ticketDecision(stage: TicketDecision, ctx: JobContext, phase: 'route' | 'progress'): Promise<Outcome> {
    const report = ctx.needs!.review!.data as Findings;
    const routed = await reviewRouting(ctx);
    if (routed.status !== 'pass') return routed;
    const result = routed.data as ReviewRouting;
    const history = report.history ?? emptyHistory();
    const round = nextRound(history, result.proposed);
    const prior = outcomeOf(ctx, route);
    if (phase === 'progress' && (!round.revise.length || prior?.route === 'done')) {
      return { status: 'pass', summary: 'No repair round to assess.' };
    }

    const { builder: _builder, ...previousRound } = history as TicketHistory;
    const { builder: _currentBuilder, ...currentRound } = round.history as TicketHistory;
    const facts = {
      checks: { status: 'pass', tree: report.tree, names: [...checkNames] },
      review: {
        tree: report.tree, findings: report.findings, synthesis: result.synthesis,
        verifications: result.verifications, contradictions: result.verifierHeld?.contradictions ?? [],
        repairs: round.revise, held: [...result.held, ...round.held],
      },
      'loop.history': { previous: previousRound, current: currentRound, stopped: round.pause ?? null },
      budget: ctx.needs!['progress-budget']?.data ?? null,
    };
    const previous: Readonly<Record<string, DecisionOutput>> = { ...config.decisionOutputs, ...(route && prior && { [route.name]: prior.properties }) };
    const structured = Object.fromEntries(Object.entries(stage.facts).map(([name, source]) => {
      const value = source.kind === 'fact' ? facts[source.name as keyof typeof facts] : previous[source.stage]?.[source.property];
      return [name, value ?? null];
    }));
    const property = stage.on.property;
    const observed = phase === 'route'
      ? { [property]: round.revise.length ? 'send_back' : 'seek_approval', hasContradictions: Boolean(result.verifierHeld?.contradictions?.length) }
      : { [property]: !round.pause, trend: round.pause ? 0 : round.history.stalled ? 1 : 2 };
    return evaluateDecision(stage, JSON.parse(JSON.stringify(structured)), observed, ctx);
  }
  if (route) decisionStages.push({ name: route.name, retrySafe: true, needs: reviewDependencies,
    job: fnJob(route.name, ctx => ticketDecision(route, ctx, 'route')) });
  if (progress) {
    const afterRoute = [...reviewDependencies, ...(route ? [route.name] : [])];
    // The decision's model call spends tokens. Keep the earlier budget fact stable while an answer is pending.
    decisionStages.push({ name: 'progress-budget', needs: afterRoute, job: fnJob('progress-budget', async ctx =>
      ({ status: 'pass', data: tokenBudgetSnapshot(ctx) ?? null })) });
    decisionStages.push({ name: progress.name, retrySafe: true, needs: [...afterRoute, 'progress-budget'],
      job: fnJob(progress.name, ctx => ticketDecision(progress, ctx, 'progress')) });
  }

  const applyReview = fnJob('apply-review', async ctx => {
    const report = ctx.needs!.review!.data as Findings;
    const routed = await reviewRouting(ctx);
    if (routed.status !== 'pass') return routed;
    const result = routed.data as ReviewRouting;
    const held = new Set(result.held);
    const round = nextRound(report.history ?? emptyHistory(), result.proposed);
    for (const note of round.held) held.add(note);
    const authoredRoute = outcomeOf(ctx, route)?.route;
    const seekApproval = authoredRoute === 'done';
    if (seekApproval) for (const note of round.revise) held.add(note);
    if (!seekApproval && round.revise.length) {
      const pause = round.pause ?? (outcomeOf(ctx, progress)?.route === 'pause' ? 'The repair progress decision paused this round.' : undefined);
      const history: TicketHistory = { ...round.history, verifierHeld: result.verifierHeld, failedCheck: undefined };
      if (history.builder && history.lowest !== report.history?.lowest) {
        const { triedFreshForStall: _tried, ...builder } = history.builder;
        history.builder = builder;
      }
      if (pause) {
        const fresh = freshBeforeAsking(history);
        if (fresh) return withHeldFindings(kickback('build', round.revise.join('\n')), [...held], fresh);
        const answer = await continueRepairs(ctx, report.tree, pause, round.revise);
        if (answer.status !== 'pass') return answer;
        const note = (answer.data as { note?: string }).note;
        if (note) round.revise.unshift(note);
        history.stalled = 0;
      }
      return withHeldFindings(kickback('build', round.revise.join('\n')), [...held], history);
    }
    const summary = authoredRoute === 'progress' ? 'No eligible repairs remain. Proceeding to human approval.' : 'Review complete';
    return { status: 'pass', summary, data: { held: [...held], verifierHeld: result.verifierHeld, summary: report.summary, history: { ...round.history, verifierHeld: result.verifierHeld, failedCheck: undefined } } };
  });

  const reviewedOutcome = fnJob('reviewed result', async (ctx) => {
    const candidate = candidateOf(ctx);
    await verifyCandidate(ctx, candidate);
    const { held, summary, verifierHeld } = ctx.needs!['apply-review']!.data as { held: string[]; summary?: ReviewSummary; verifierHeld?: VerifierHeld };
    const groups = [held.join('\n')];
    if (verifierHeld?.contradictions?.length) groups.push('Contradictions between reviewers\n' + [...new Set(verifierHeld.contradictions)].join('\n'));
    if (verifierHeld?.note_for_later.length) groups.push('Notes for another ticket\n' + [...new Set(verifierHeld.note_for_later)].join('\n'));
    if (verifierHeld?.refuted.length) groups.push('Rejected by the verifier\n' + [...new Set(verifierHeld.refuted)].join('\n'));
    const milestone = candidate.commit ? 'Milestone commit: ' + candidate.commit : '';
    const approvalPrompt = inputsOf(ctx).approve;
    let reviewedDiff = 'git diff ' + candidate.base + ' ' + candidate.tree;
    if (ctx.recordPath && /\{\{\s*reviewedDiff\s*\}\}/u.test(approvalPrompt.source)) {
      const file = ctx.recordPath + '.' + candidate.base + '-' + candidate.tree + '.diff';
      const diff = await git(ctx, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', candidate.base, candidate.tree);
      await writeFile(file, diff, { mode: 0o600 });
      reviewedDiff = pathToFileURL(file).href;
    }
    const description = checkedOf(ctx).description;
    const builderReport = description?.builderReport ?? '';
    const commitMessage = description?.commitMessage ?? (candidate.commit && await matchingCommitMessage(ctx, candidate, builderReport)) ?? noCommitMessage;
    const question = renderPrompt(approvalPrompt, { ...candidate, brief: inputsOf(ctx).brief,
      checks: description?.checks?.map(check => [check.command + ' passed', check.output].join('\n')).join('\n\n') || 'No check output recorded.',
      builderReport, commitMessage, milestone, reviewedDiff, report: describeReport(summary), held: groups.filter(Boolean).join('\n\n') || 'None' });
    return { status: 'pass', data: { candidate, brief: inputsOf(ctx).brief, briefVersion: createHash('sha256').update(inputsOf(ctx).brief).digest('hex'),
      evidence: question, builderReport, checks: description?.checks ?? [] } };
  });
  const approve = fnJob(config.names?.gate ?? 'signoff', async ctx => {
    const result = ctx.needs!.reviewed!.data as ReviewedCommit;
    await verifyCandidate(ctx, result.candidate);
    const answer = await config.signoff(result.candidate, result.evidence, ctx, config.names?.gate);
    const review = ctx.needs!['apply-review']!.data as { held: string[]; history?: TicketHistory };
    return withHeldFindings(answer, review.held, review.history);
  });

  const checkpoint: PipelineStage[] = commit ? [{
    name: 'checkpoint', needs: ['checks', 'apply-review'], job: fnJob('checkpoint', async (ctx) => {
      const original = candidateOf(ctx);
      await verifyCandidate(ctx, original);
      const oid = await config.checkpoint!(Object.freeze({ ...original }), ctx);
      if (!oid) throw new Error('Checkpoint returned no commit ID');
      const candidate = { ...original, commit: oid };
      await verifyCandidate(ctx, candidate);
      return { status: 'pass', data: { ...candidate, description: checkedOf(ctx).description } };
    }),
  }] : [];
  const reviewed = commit ? 'checkpoint' : 'checks';
  const stages: PipelineStage[] = [
    { name: 'inputs', job: fnJob('inputs', async (ctx) => ({ status: 'pass', data: await snapshot(config, ctx) })) },
    { name: 'build', desc: config.names?.buildNode, job: build, refine: review({ rounds: max === undefined ? 'unbounded' : max - 1 }) },
    { name: 'checks', job: checks, needs: ['inputs', 'build'], sendsBackTo: 'build' },
    ...reviewStages,
    ...(synthesiser ? [{ name: 'synthesise', job: synthesise, needs: ['inputs', 'review'] }] : []),
    ...(hasDecisionReads ? [{ name: 'route-findings', job: routeFindings, needs: ['inputs', 'review', ...(synthesiser ? ['synthesise'] : [])] }] : []),
    ...decisionStages,
    { name: 'apply-review', job: applyReview, needs: [...reviewDependencies, ...decisionStages.map(stage => stage.name)], sendsBackTo: 'build' },
    ...checkpoint,
    { name: 'reviewed', job: reviewedOutcome, needs: ['inputs', reviewed, 'apply-review'] },
    ...(buildOnly ? [] : [
    { name: 'signoff', desc: config.names?.approveNode, job: approve, sendsBackTo: 'build', needs: ['reviewed', 'apply-review'] },
    { name: 'land', retrySafe: config.landingRetrySafe, needs: [reviewed, 'signoff'], job: fnJob(config.names?.shipNode ?? 'land', async (ctx) => {
      const candidate = candidateOf(ctx);
      await verifyCandidate(ctx, candidate);
      return config.land(candidate, ctx);
    }) },
    ]),
  ];
  const name = config.names?.ticket ?? 'ticket-delivery';
  if (config.issue && !buildOnly) {
    if (!commit) throw new TypeError('A composed ticket issue requires a reviewed checkpoint commit');
    return composeTicket(name, stages, identity, config.issue, { ticket: config.ticket, brief: config.brief });
  }
  return pipeline(name, stages, { brief: identity });
}

function promptData(inputs: Inputs) {
  return { ticket: inputs.ticket, brief: inputs.brief, memory: inputs.memory, projectRules: inputs.projectRules, openItems: inputs.openItems };
}
