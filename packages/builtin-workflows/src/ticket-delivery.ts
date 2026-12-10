import { createHash } from 'node:crypto';
import { collectAssessment, checkedDoneList, type ObligationLedger, type BrowserProof, type ObligationReview } from './obligation-review.js';
import { modelIdentity } from '@obversa/api';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  run, agentJob, approval, commandJob, fnJob, gateJob, kickback, pipeline, predicate, review, workspaceTree,
  type AgentResult, type UsageReceipt, type Job, type JobContext, type Outcome, type PipelineStage, type TeamSeat, type RunOptions,
} from '@obversa/runtime';
import { decisionCheckpoint, hasHardTokenBudget, tokenBudgetSnapshot } from '@obversa/runtime/workflow-support';
import type { TestCommand } from './types.js';
import { evaluateDecision } from './typed-decision.js';
import { describeFinding, describeReport, readTicketReview, readReviewItems, singletonItem, type ReviewItem, reviewChecks, type ReviewName, type TicketFinding, type TicketReview, type ReviewSummary } from './ticket-review.js';
import { emptyHistory, nextRound, type RoundHistory, type JudgedFinding } from './ticket-judgment.js';
import { readContinuePrompt, readSameChangeQuestion, readPrompt, renderPrompt } from './workflow-files.js';

import { block, type Block } from './factory-block.js';
import { reportedProjectDecisions } from './project-brief.js';
import { composeTicket, type TicketBrief, type IssueComposition, type TicketCandidate, type ReviewedCommit } from './ticket-issue.js';

export type { BrowserProof } from './obligation-review.js';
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

interface RepairFinding { readonly id: string; readonly text: string }
interface RepairRequest {
  readonly ticket: string;
  readonly tree: string;
  readonly lastFullTree: string;
  readonly diff: string;
  readonly brief: string;
  readonly projectRules: string;
  readonly findings: readonly RepairFinding[];
}
interface LocalReview { scope: 'local'; open: string[]; notes: string[]; summary?: ReviewSummary }
function localRepair(data: unknown, findings: readonly RepairFinding[]): LocalReview | undefined {
  const answer = data as Record<string, unknown> | null;
  if (answer?.scope !== 'local') return;
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string' && s.trim());
  const { resolved, unresolved, blockers, notes } = answer;
  if (!strings(resolved) || !strings(unresolved) || !strings(blockers) || !strings(notes)) return;
  const ids = [...resolved, ...unresolved];
  if (ids.length !== findings.length || !findings.every(f => ids.includes(f.id))) return;
  return { scope: 'local', open: [...findings.filter(f => unresolved.includes(f.id)).map(f => f.text), ...blockers], notes };
}
export interface TicketDeliveryConfig {
  initialBuilderSession?: string;
  initialBuilderTree?: {base:string;tree:string};
  outcomeBuilderSession?: (candidate: TicketCandidate, instruction: string) => string | undefined;
  readonly normalizeWorktree?: (ctx:JobContext, comparisonBase:string) => Promise<Outcome | void>;
  readonly checkEnvironment?: (comparisonBase:string) => Record<string,string>;
  readonly finalWideCheck?: (candidate:TicketCandidate, ctx:JobContext) => Promise<Outcome>;
  /** Add a browser check for affected screens when obligationReview is configured. */
  readonly browserVerification?: {
    /** Inspect the full change from candidate.base to candidate.tree, including affected shared UI dependencies. */
    affected(candidate: TicketCandidate, ctx: JobContext): Promise<boolean>;
    /** Open the affected screens on this tree and record what was done and seen. */
    verify(candidate: TicketCandidate, ctx: JobContext): Promise<BrowserProof>;
  };
  readonly obligationReview?: ObligationReview;
  /** The host may confirm an explicit handoff answer for this reviewed ticket and tree. */
  readonly approveReviewHandoff?: (candidate: { ticket: string; tree: string }, ctx: JobContext) => Promise<boolean>;
  /** On a designated final review, only a person can start another repair of the listed blockers. */
  readonly finalReview?: (candidate: { ticket: string; tree: string; findings: readonly string[] }, ctx: JobContext) => Promise<{ blockers: readonly string[]; notes?: readonly string[] } | undefined>;
  /** Check a repair against the last full review. An uncertain answer widens to the full panel. */
  readonly reviewRepair?: (input: RepairRequest, ctx: JobContext) => Promise<Outcome>;
  /** Two matching host diagnoses on the same tree stop the check before a builder repair. */
  readonly classifyCheckFailure?: (candidate:TicketCandidate, receipt:{command:string;output:string},ctx:JobContext)=>Promise<{fingerprint:string;action:string}|undefined>;
  /** An independently diagnosed failed check can ask a person before another repair. */
  readonly checkBlocker?: (candidate: TicketCandidate, ctx: JobContext) => Promise<string | undefined>;
  /** Check agreed criteria on this reviewed tree, including rounds with no findings. */
  readonly verifyCriteria?: (candidate: TicketCandidate, ctx: JobContext, builderReport: string) => Promise<Outcome>;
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
    readonly review: TeamSeat | readonly { readonly name: string; readonly format?: 'findings'; readonly seat: TeamSeat; readonly prompt: string }[];
    readonly sameChange?: TeamSeat;
    readonly synthesise?: { readonly seat: TeamSeat; readonly prompt: string };
    readonly verify?: { readonly seat: TeamSeat; readonly prompt: string };
    /** Total builds, including the first attempt. */
    readonly max?: number;
    readonly commit?: boolean;
  };
  readonly reviewKind?: 'delivery' | 'correctness';
  readonly projectRules?: string;
  readonly projectBrief?: string;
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
  /** The operator confirms all checks can run again after interruption. */
  readonly checksRetrySafe?: boolean;
  /** The host isolates partial builder edits and can repeat every other pre-landing step,
   * including checkpoint creation and posting the same stored approval. */
  readonly isolatedWorkRetrySafe?: boolean;
  /** Preserve a serial panel for a run recorded with ordered reviewer dependencies. */
  readonly serialReviews?: boolean;
  readonly editablePrompts?: { readonly projectRules: string };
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
  const initialTree = await tree(ctx);
  const accepted = config.initialBuilderTree;
  if (initialTree !== (await git(ctx, 'rev-parse', base + '^{tree}')).trim() && !(accepted?.base === base && accepted.tree === initialTree)) throw new Error('The ticket must start in a clean worktree');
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
    ...(config.initialBuilderSession && {initialBuilderSession: config.initialBuilderSession}),
    verify,
    synthesise: config.loop.synthesise && readPrompt(files.workflowUrl, config.loop.synthesise.prompt),
    verifyFirst: Boolean(verify),
    omitVerifierDescription: true,
    verifyFormat: verify && !/"confirmed"\s*:/u.test(verify.source) ? 'verdict' : undefined,
    sameChange: !config.loop.synthesise && config.loop.sameChange ? readSameChangeQuestion(files.workflowUrl, config.files?.sameChange) : undefined,
    continueRepairs: readContinuePrompt(files.workflowUrl, config.files?.continueRepairs),
    projectRules: config.projectRules ?? '', openItems: config.openItems ?? '', projectBrief: config.projectBrief ?? '',
    base, ticket: config.ticket, brief: config.brief, destination: config.destination,
    build: readPrompt(files.workflowUrl, files.build),
    review: 'engine' in reviewers ? readPrompt(files.workflowUrl, files.review!) : undefined,
    panel,
    approve: readPrompt(files.workflowUrl, files.approve),
  };
  validateTemplates(inputs, config.loop.commit);
  const recalled = await config.memory(config.ticket, ctx.signal);
  const memory = typeof recalled === 'string' ? recalled : recalled.log;
  const projectRules = typeof recalled === 'string' ? inputs.projectRules : [inputs.projectRules, recalled.rules].filter(Boolean).join('\n\n');
  const doneList = config.obligationReview && checkedDoneList(await config.obligationReview.doneList({ ticket: inputs.ticket, brief: inputs.brief, projectRules }, ctx),config.obligationReview.expectedCriteria);
  return { ...inputs, memory, projectRules, ...(doneList && { doneList }) };
}

type Inputs = Awaited<ReturnType<typeof snapshot>>;
function validateTemplates(inputs: Omit<Inputs, 'memory'>, commit?: boolean) {
  // Render once with empty values, so even an error in the last step is found before the first model call.
  const fields = { ticket: '', brief: '', memory: '', projectRules: '', openItems: '', projectBrief: '' };
  renderPrompt(inputs.continueRepairs, { ticket: '', reason: '', open: '' });
  renderPrompt(inputs.build, { ...fields, feedback: '' });
  if (inputs.synthesise) renderPrompt(inputs.synthesise, { brief: '', findings: '', projectBrief: '' });
  if (inputs.verify) renderPrompt(inputs.verify, { brief: '', projectBrief: '', others: '', finding: '', diff: '', checkEvidence: '', memory: '', builderReport: '', commitMessage: '', projectRules: '' });
  for (const file of inputs.review ? [inputs.review] : inputs.panel.map(({ file }) => file)) renderPrompt(file, { ...fields, diff: '', checkEvidence: '', builderReport: '', commitMessage: '' });
  renderPrompt(inputs.approve, { ticket: '', projectBrief: '', destination: '', brief: '', checks: '', base: '', tree: '', held: '', report: '', milestone: '', reviewedDiff: '', builderReport: '', commitMessage: '' });
  if (commit && !/\{\{\s*milestone\s*\}\}/u.test(inputs.approve.source)) {
    throw new Error(inputs.approve.path + ':1: checkpoint approval requires {{milestone}}');
  }
}
interface VerifierHeld { contradictions?: string[]; note_for_later: string[]; refuted: string[] }
type TicketHistory = RoundHistory & {
  preGreen?: {attempts:Record<string,number>; rounds:number; scheduled?:string[]};
  obligations?: ObligationLedger;
  repair?: { tree: string; findings: RepairFinding[]; summary?: ReviewSummary };
  lastCheckFailure?: string;
  verifierHeld?: VerifierHeld;
  builder?: {
    sessionHandle?: string;
    sharedWithOwner?: boolean;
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
interface Findings extends TicketReview, BuildRecord { readonly local?: LocalReview; readonly reviewers?: string[]; readonly checkEvidence?: string; readonly tree: string }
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
  const { description, tree } = checkedOf(ctx);
  const checks = description?.checks?.map(check => check.status + ': ' + check.command);
  const checkEvidence = ['Checked tree ' + tree, ...(checks?.length ? checks : ['No check commands were recorded.'])].join('\n');
  return { checkEvidence, builderReport: description?.builderReport ?? '', commitMessage: description?.commitMessage ?? noCommitMessage };
}

function renderTicketPrompt(file: Inputs['build'], fields: Record<string, string>) {
  const prompt = renderPrompt(file, { projectBrief: '', ...fields });
  return fields.projectBrief && !/\{\{\s*projectBrief\s*\}\}/u.test(file.source)
    ? prompt + '\n\n' + fields.projectBrief : prompt;
}

function renderReviewPrompt(file: Inputs['build'], fields: Record<string, string> & { checkEvidence: string }) {
  const prompt = renderTicketPrompt(file, fields);
  // Older saved prompts can still receive the receipts from their checked tree.
  return /\{\{\s*checkEvidence\s*\}\}/u.test(file.source) ? prompt : prompt + '\n\n' + fields.checkEvidence;
}

async function verifyCandidate(ctx: JobContext, candidate: TicketCandidate, allowOutcomeEdits = false) {
  if ((await git(ctx, 'rev-parse', 'HEAD')).trim() !== candidate.base || (!allowOutcomeEdits && await tree(ctx) !== candidate.tree)) {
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
  session?: { handle: string | null | undefined; record: (result: AgentResult) => void; allowUnchangedRepair?: boolean; requireSessionContinuation?:boolean }): Promise<Outcome> {
  const tools = [...seat.identity.tools].filter((tool) => mode === 'write' || (mode === 'read' && /^(read|read_file|list_dir|grep|glob)$/i.test(tool)));
  const result = await agentJob({
    label, engine: seat.engine, identity: seat.identity, model: seat.identity.model, prompt, workspaceMode: mode,
    tools, allowedTools: tools,
    ...(session?.requireSessionContinuation && {requireSessionContinuation:true}),
    ...(session?.allowUnchangedRepair && {allowUnchangedRepair:true}),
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

function unresolvedSummary(count: number): string {
  return count+' obligation'+(count === 1 ? '' : 's')+' unresolved';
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
      new Set(panel.map(({ name }) => name)).size !== 3 || panel.some(({ name, format }) => !/^[a-z][a-z0-9-]*$/.test(name) || !(format === 'findings' || (format === undefined && Object.hasOwn(reviewChecks, name)))))) {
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
    ...(config.projectBrief !== undefined && { projectBrief: config.projectBrief }),
    seats: [body, ...seats].map(seat => seat.identity),
    ...(config.obligationReview ? { obligationReview: true, ...(config.browserVerification && {browserVerification:true}), ...(config.normalizeWorktree && { normalizeWorktree:true }), ...(config.checkEnvironment && {checkEnvironment:true}), ...(config.finalWideCheck && {finalWideCheck:true}) } : config.reviewRepair && { reviewRepair: true }),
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
    ...(panel && { reviewers: panel.map(({ name, prompt, format }) => ({ name, prompt, ...(format && { format }) })) }),
  });

  // A person's accepted change to the brief survives every later repair and restart.
  const ownerChanges = new WeakMap<JobContext['state'], Set<string>>();
  function amendments(ctx: JobContext) {
    let changes = ownerChanges.get(ctx.state);
    if (changes) return changes;
    changes = new Set<string>();
    const graphPath = JSON.stringify(ctx.graph?.path.slice(0, -1));
    if (ctx.recordPath && existsSync(ctx.recordPath)) {
      for (const line of readFileSync(ctx.recordPath, 'utf8').split('\n').filter(Boolean)) {
        const event = JSON.parse(line);
        if (event.kind === 'dag:node' && event.node === 'signoff' && event.phase === 'done' &&
          JSON.stringify(event.path) === graphPath && event.outcome?.revision?.target === 'build' && event.outcome.revision.reason) {
          changes.add(event.outcome.revision.reason);
        }
      }
    }
    ownerChanges.set(ctx.state, changes);
    return changes;
  }
  function reviewBrief(ctx: JobContext, inputs: Inputs) {
    const changes = [...amendments(ctx)];
    return changes.length ? inputs.brief + '\n\nOwner-requested revisions:\n' + changes.join('\n') : inputs.brief;
  }

  const currentInputs = new WeakMap<JobContext['state'], Inputs>();
  function inputsOf(ctx: JobContext): Inputs {
    const saved = ctx.needs!.inputs!.data as Inputs;
    if (!config.editablePrompts) return saved;
    const cached = currentInputs.get(ctx.state);
    if (cached) return cached;
    const changes: string[] = [];
    function refresh(file: Inputs['build']) {
      const current = readPrompt(files.workflowUrl, file.path);
      if (current.sha256 !== file.sha256) changes.push('Operator updated ' + file.path + ' from ' + file.sha256 + ' to ' + current.sha256 + '\n' + current.source);
      return current;
    }
    const originalRules = config.projectRules ?? '';
    const recalledRules = saved.projectRules.slice(originalRules.length).trimStart();
    const projectRules = [config.editablePrompts.projectRules, recalledRules].filter(Boolean).join('\n\n');
    if (projectRules !== saved.projectRules) changes.push('Operator updated project rules\n' + projectRules);
    const current = { ...saved, build: refresh(saved.build), review: saved.review && refresh(saved.review),
      panel: saved.panel.map(role => ({ ...role, file: refresh(role.file) })),
      verify: saved.verify && refresh(saved.verify), synthesise: saved.synthesise && refresh(saved.synthesise),
      approve: refresh(saved.approve), projectRules };
    validateTemplates(current, config.loop.commit);
    for (const change of changes) ctx.log(change);
    currentInputs.set(ctx.state, current);
    return current;
  }

  const build = fnJob(config.names?.buildLoop ?? 'build', async (ctx) => {
    const inputs = inputsOf(ctx);
    if (max === undefined && !hasHardTokenBudget(ctx)) return { status: 'paused', summary: 'Set a positive hard token budget for an uncapped ticket.' };
    const revision = ctx.lastReview?.revision as SavedRevision | undefined;
    const findings = revision?.findings ?? [];
    const feedback = [revision?.reason ?? ctx.lastReview?.summary, ...findings.filter((entry) => entry.decision !== 'deferred').map((entry) => entry.evidence)];
    const history: TicketHistory = revision?.ticketHistory ?? emptyHistory();
    const previous = history.builder;
    const nearContext = previous?.sessionHandle && previous.context && previous.context.usedTokens >= previous.context.limitTokens * 0.9;
    const ownerSession = Boolean(inputs.initialBuilderSession || previous?.sharedWithOwner);
    const savedHandle = previous?.sessionHandle ?? (!revision ? inputs.initialBuilderSession : undefined);
    const freshReason = session === 'fresh' ? 'configured' : !ownerSession && previous?.freshNext ? 'stall'
      : !ownerSession && nearContext ? 'near-context' : savedHandle ? undefined : revision ? 'unavailable' : 'initial';
    const handle = session === 'fresh' ? undefined : freshReason ? null : savedHandle;
    let receipt: AgentResult | undefined;
    const usageEvents: { usage: UsageReceipt; failed?: boolean }[] = [];
    const buildContext: JobContext = { ...ctx, emit(event) {
      if (event.kind === 'engine:usage') usageEvents.push(event);
      ctx.emit(event);
    } };
    const start = performance.now();
    const prompt = renderTicketPrompt(inputs.build, {
      ...promptData(inputs), ...(inputs.doneList && {brief: inputs.brief + '\n\nDone list\n' + inputs.doneList.map(o => o.id + ': ' + o.text).join('\n')}), feedback: [...new Set(feedback.filter(Boolean))].join('\n'),
    });
    const decisions = config.projectBrief !== undefined
      ? '\n\nIf you made technical decisions that matter for later issues, list each decision and its reason as a bullet under ## Decisions in your report.'
      : '';
    const result = await turn(body, 'write', prompt + decisions, buildContext, config.names?.writer, { handle, requireSessionContinuation: Boolean(handle && ownerSession), record: value => { receipt = value; }, allowUnchangedRepair: Boolean(config.obligationReview && revision) });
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
      reason: fallback ?? freshReason ?? (receipt ? (revision ? 'repair' : 'brief') : 'unconfirmed'),
      ...(effective && { engine: { adapter: effective.adapter, provider: effective.provider, modelFamily: effective.modelFamily, model: effective.model } }),
      elapsedMs: Math.round(performance.now() - start), usage,
    };
    if (result.status !== 'pass') return { ...result, data: { builderAttempt, ...(result.data !== undefined && { result: result.data }) } };
    const nextHandle = session === 'continue' && receipt && !substitute
      ? receipt?.sessionHandle ?? (continued ? handle : undefined) : undefined;
    const context = receipt?.sessionContext;
    const builderReport = typeof result.data === 'string' ? result.data : result.summary;
    const review = config.obligationReview;
    const missingReportRows = inputs.doneList && review?.checkBuilderReport?.(builderReport ?? '', inputs.doneList);
    if (missingReportRows?.some(row => !inputs.doneList!.some(o=>o.id===row.id) || !row.reason?.trim())) throw Error('Missing report rows must name a frozen obligation and the proof needed.');
    let checkedReport=builderReport;
    if (missingReportRows?.length) {
      checkedReport='';
      const sameSession=!substitute && (receipt?.sessionHandle ?? (continued ? handle : undefined));
      if (sameSession && review?.reportCorrectionPrompt && inputs.doneList) {
        const before=await tree(ctx);
        const prompt=[review.reportCorrectionPrompt,'Frozen obligations',...inputs.doneList.map(o=>o.id+' · '+o.text),
          'Table errors',...missingReportRows.map(row=>row.id+' · '+row.reason)].join('\n');
        let sameWriter=false;
        const correction=await turn(body,'read',prompt,ctx,'Correct builder evidence table',{
          handle:sameSession,requireSessionContinuation:true,record:value=>{
            sameWriter=!value.sessionFallback && !!effective && (['adapter','provider','modelFamily','model'] as const)
              .every(key=>effective[key]===value.effective[key]);
          },
        });
        if(await tree(ctx)!==before) throw Error('The table correction changed the builder worktree.');
        if(correction.status==='paused' || correction.status==='aborted' || correction.error?.code==='BUDGET') return correction;
        if(sameWriter && correction.status==='pass' && typeof correction.data==='string' && !review.checkBuilderReport!(correction.data,inputs.doneList).length) checkedReport=correction.data;
      }
    }
    return { ...result, data: { builderAttempt, builderReport:checkedReport, ...(missingReportRows?.length && {originalBuilderReport:builderReport,reportErrors:missingReportRows}),
      history: { ...history, builder: { continued, ...(ownerSession && {sharedWithOwner:true}), ...(nextHandle && { sessionHandle: nextHandle }),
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

  const comparisonBase = (ctx:JobContext) => {
    const previous=(ctx.needs!.build!.data as BuildRecord).history?.obligations;
    return previous?.lastGreenTree || previous?.firstTree || inputsOf(ctx).base;
  };
  const normalization = config.obligationReview && config.normalizeWorktree ? [{
    name:'normalize',needs:['inputs','build'],job:fnJob('Generate and format affected files',async ctx=>{
      const before=await tree(ctx);
      const base=comparisonBase(ctx);
      const outcome=await config.normalizeWorktree!(ctx,base);
      if(outcome && outcome.status!=='pass') return outcome;
      const after=await tree(ctx);
      const paths=(await git(ctx,'diff','--name-only','--no-renames','-z',before,after)).split('\0').filter(Boolean);
      const changes=paths.length ? 'Generated or formatted: '+paths.join(', ') : 'Normalization changed no files.';
      return {status:'pass',summary:[outcome?.summary,changes].filter(Boolean).join('\n'),
        data:{comparisonBase:base,before,after,paths,receipt:outcome?.data ?? null}};
    })
  }] : [];
  const wide = config.obligationReview && config.finalWideCheck ? [{
    name:'final-wide-check',needs:['checks','apply-review'],job:fnJob('Check the final tree',async ctx=>{
      const candidate=candidateOf(ctx);
      await verifyCandidate(ctx,candidate);
      const result=await config.finalWideCheck!(candidate,ctx);
      await verifyCandidate(ctx,candidate);
      if(result?.status==='paused' || result?.status==='aborted' || result?.error?.code==='BUDGET') return result;
      const proven=result?.status==='pass' && typeof result.summary==='string' && Boolean(result.summary.trim());
      return {status:'pass',summary:proven?result.summary:'Final checks unresolved: '+(result?.summary || 'No proof returned.'),
        data:{tree:candidate.tree,proven,receipt:result?.data ?? null}};
    })
  }] : [];

  const checks = fnJob('checks', async (ctx) => {
    const { ticket, base, destination } = inputsOf(ctx);
    const candidate = { ticket, base, destination, tree: await tree(ctx) };
    if (candidate.tree === (await git(ctx, 'rev-parse', base + '^{tree}')).trim()) throw new Error('The builder produced no change');
    const receipts: ReviewedCommit['checks'][number][] = [];
    const checkEnv=config.obligationReview && config.checkEnvironment?.(comparisonBase(ctx));
    for (const check of until) {
      const command = 'kind' in check ? check.reason : [check.command, ...check.args, ...(check.script ? [check.script] : [])].join(' ');
      const diagnoses:({fingerprint:string;action:string}|undefined)[]=[];
      const classify=config.classifyCheckFailure;
      const job = 'kind' in check
        ? gateJob(check.reason, predicate(check.test, check.reason), { target: 'build' })
        : commandJob(check.script ?? 'check', [check.command, ...check.args, ...(check.script ? [inputsOf(ctx).scripts[check.script]!] : [])], { target: 'build', timeoutMs: check.timeoutMs, ...(config.obligationReview && {outputLimit: 5_000}), ...(classify && {afterFailedAttempt:async failure=>{
          const diagnosis=await classify(candidate,{command,output:failure.reason ?? failure.output ?? 'Check failed.'},ctx);
          if(diagnosis) await verifyCandidate(ctx,candidate);
          diagnoses.push(diagnosis);
        }}), ...(checkEnv && {env:checkEnv}) });
      const result = await job({ ...ctx, lastOutcome: ctx.needs?.build });
      if (result.status !== 'pass') {
        if(diagnoses.length===2 && diagnoses[0]?.fingerprint.trim() && diagnoses[0].fingerprint===diagnoses[1]?.fingerprint && diagnoses[1].action.trim()){
          return {status:'paused',summary:'Host check stopped: '+diagnoses[1].action.trim().replace(/\s+/g,' '),
            data:{tree:candidate.tree,command,fingerprint:diagnoses[0].fingerprint}};
        }
        const { held, history } = ctx.needs!.build!.data as { held: string[]; history?: TicketHistory };
        if (config.obligationReview && result.revision) {
          receipts.push({command,status:'fail',output:result.summary ?? result.revision.reason});
          continue;
        }
        const name = 'kind' in check ? check.reason : JSON.stringify(check);
        let count = history?.failedCheck?.name === name ? history.failedCheck.count + 1 : 1;
        const blocker = result.revision && await config.checkBlocker?.(candidate, ctx);
        if (blocker) {
          const answer = await continueRepairs(ctx, candidate.tree, 'Required checks could not finish.', [blocker]);
          if (answer.status !== 'pass') return answer;
          const note = (answer.data as { note?: string }).note;
          return withHeldFindings(kickback('build', [note, blocker].filter(Boolean).join('\n')), held,
            { ...(history ?? emptyHistory()), lastCheckFailure: blocker });
        }
        if (max === undefined && count >= 3) {
          const fresh = history && freshBeforeAsking(history);
          if (fresh) return withHeldFindings(result, held, { ...fresh, lastCheckFailure: result.revision?.reason ?? result.summary ?? name, failedCheck: { name, count } });
          const answer = await continueRepairs(ctx, candidate.tree, 'The same check failed after two repairs.', [result.revision?.reason ?? result.summary ?? name]);
          if (answer.status !== 'pass') return answer;
          const note = (answer.data as { note?: string }).note;
          if (note && result.revision) {
            return withHeldFindings(kickback('build', note + '\n' + result.revision.reason), held,
              { ...(history ?? emptyHistory()), failedCheck: { name, count: 0 } });
          }
          count = 0;
        }
        return withHeldFindings(result, held, { ...(history ?? emptyHistory()), lastCheckFailure: result.revision?.reason ?? result.summary ?? name, failedCheck: { name, count } });
      }
      receipts.push({ command: 'kind' in check ? check.reason : [check.command, ...check.args, ...(check.script ? [check.script] : [])].join(' '),
        status: 'pass', output: typeof result.data === 'string' ? result.data : result.summary ?? '' });
    }
    await verifyCandidate(ctx, candidate);
    const builderReport = (ctx.needs!.build!.data as BuildRecord).builderReport ?? '';
    const commitMessage = await matchingCommitMessage(ctx, candidate, builderReport);
    const failures = receipts.filter(receipt => receipt.status === 'fail').length;
    return { status: 'pass', ...(failures && {summary: failures+(failures === 1 ? ' check failed' : ' checks failed')}),
      data: { ...candidate, description: { builderReport, commitMessage, checks: receipts } } };
  });

  async function checkedDiff(ctx: JobContext) {
    const candidate = candidateOf(ctx);
    await verifyCandidate(ctx, candidate);
    return git(ctx, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', candidate.base, candidate.tree);
  }

  const reviewStages: PipelineStage[] = [];
  const scopeNeeds = config.reviewRepair ? ['repair-scope'] : [];
  const scoped = (ctx: JobContext) => ctx.needs?.['repair-scope']?.data as LocalReview | undefined;
  if (config.reviewRepair) reviewStages.push({ name: 'repair-scope', needs: ['inputs', 'build', 'checks'], job: fnJob('check repair scope', async ctx => {
    const repair = (ctx.needs!.build!.data as BuildRecord).history?.repair;
    const candidate = candidateOf(ctx);
    await verifyCandidate(ctx, candidate);
    const full = { status: 'pass', summary: 'Full review required.' } as const;
    if (!repair) return full;
    const paths = async (from: string, to: string) => (await git(ctx, 'diff', '--no-renames', '--name-only', '-z', from, to)).split('\0').filter(Boolean);
    const original = new Set(await paths(candidate.base, repair.tree));
    if ((await paths(repair.tree, candidate.tree)).some(path => !original.has(path))) return full;
    const inputs = inputsOf(ctx);
    const result = await config.reviewRepair!({ ticket: candidate.ticket, tree: candidate.tree, lastFullTree: repair.tree,
      brief: reviewBrief(ctx, inputs), projectRules: inputs.projectRules, findings: repair.findings,
      diff: await git(ctx, 'diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index', repair.tree, candidate.tree) }, ctx);
    await verifyCandidate(ctx, candidate);
    if (result.status !== 'pass') return result;
    const local = localRepair(result.data, repair.findings);
    return local ? { status: 'pass', data: { ...local, summary: repair.summary, lastFullTree: repair.tree, checkedTree: candidate.tree, findings: repair.findings, verdict: result.data } } : full;
  }) });
  if ('engine' in reviewer) {
    reviewStages.push({ name: 'review', needs: ['inputs', 'build', 'checks', ...scopeNeeds], job: fnJob('review', async (ctx) => {
      const inputs = inputsOf(ctx);
      const local = scoped(ctx);
      if (local) return { status: 'pass', data: { local, summary: local.summary, findings: [], tree: candidateOf(ctx).tree, ...(ctx.needs!.build!.data as BuildRecord) } };
      const diff = await checkedDiff(ctx);
      const description = reviewerDescription(ctx);
      const result = await turn(reviewer, 'read', renderReviewPrompt(inputs.review!, { ...promptData(inputs), ...description, brief: reviewBrief(ctx, inputs), diff }), ctx);
      if (result.status !== 'pass') return result;
      const report = readTicketReview(result.data as string, config.reviewKind ?? 'delivery');
      return { status: 'pass', data: { ...report, checkEvidence: description.checkEvidence, tree: candidateOf(ctx).tree, ...(ctx.needs!.build!.data as BuildRecord) } };
    }) });
  } else {
    // Separate completed stages let a restarted worker reuse every finished read of the same tree.
    reviewStages.push({ name: 'review-change', needs: ['checks', ...scopeNeeds], job: fnJob('review-change', async (ctx) =>
      ({ status: 'pass', data: scoped(ctx) ? '' : await checkedDiff(ctx) })) });
    // Custom roles review independently. The original panel preserves its declared call order.
    const independent = !config.serialReviews && reviewer.every(role => role.format === 'findings');
    for (const [index, { name, seat, format }] of reviewer.entries()) {
      const previous = independent || index === 0 ? [] : ['review-' + reviewer[index - 1]!.name];
      reviewStages.push({ name: 'review-' + name, needs: ['inputs', 'checks', 'review-change', ...previous, ...scopeNeeds], job: fnJob(name, async (ctx) => {
        const inputs = inputsOf(ctx);
        await verifyCandidate(ctx, candidateOf(ctx));
        if (scoped(ctx)) return { status: 'pass', data: { findings: [], tree: candidateOf(ctx).tree } };
        const diff = ctx.needs!['review-change']!.data as string;
        const file = inputs.panel!.find(entry => entry.name === name)!.file;
        const description = reviewerDescription(ctx);
        const result = await turn(seat, 'read', renderReviewPrompt(file, { ...promptData(inputs), ...description, brief: reviewBrief(ctx, inputs), diff }), ctx);
        if (result.status !== 'pass') return result;
        return { status: 'pass', data: { ...readTicketReview(result.data as string, format ?? name as ReviewName), checkEvidence: description.checkEvidence, tree: candidateOf(ctx).tree } };
      }) });
    }
    const roles = reviewer.every(role => role.format === undefined) ? Object.keys(reviewChecks) : reviewer.map(role => role.name);
    const names = roles.map(name => 'review-' + name);
    reviewStages.push({ name: 'review', needs: ['build', 'review-change', ...names, ...scopeNeeds], job: fnJob('review', (ctx) => {
      const reports = names.map(name => ctx.needs![name]!.data as Findings);
      return { status: 'pass', data: { ...(scoped(ctx) && { local: scoped(ctx) }), findings: reports.flatMap(report => report.findings), reviewers: reports.flatMap((report, index) => report.findings.map(() => roles[index]!)), summary: scoped(ctx)?.summary ?? reports.find(report => report.summary)?.summary,
        checkEvidence: reports.find(report => report.checkEvidence)?.checkEvidence, tree: reports[0]!.tree, ...(ctx.needs!.build!.data as BuildRecord) } };
    }) });
  }

  const synthesise = fnJob('synthesise', async ctx => {
    const inputs = inputsOf(ctx);
    const report = ctx.needs!.review!.data as Findings;
    const candidate = { base: inputs.base, tree: report.tree, destination: inputs.destination, ticket: inputs.ticket };
    const sources = report.findings.map((finding, index) => {
      const role = report.reviewers ? panel?.find(member => member.name === report.reviewers![index])
        : typeof finding === 'string' ? undefined : panel?.find(member => reviewChecks[member.name as ReviewName] === finding.check);
      return { id: 'F' + (index + 1), finding, reviewer: role?.name ?? 'review', seat: (role?.seat ?? seats[0]!).identity };
    });
    const ids = sources.map(source => source.id);
    const originals = sources.map(({ id, finding }) => ({ ...(typeof finding === 'string' ? { check: 'quality', issue: finding } : finding), id }));
    const packet = JSON.stringify(originals, (key, value) => key === 'confidence' ? undefined : value, 2);
    const prompt = renderTicketPrompt(inputs.synthesise!, { brief: reviewBrief(ctx, inputs), projectBrief: inputs.projectBrief ?? '', findings: '```json\n' + packet + '\n```' });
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
    if (report.local) return { status: 'pass', data: {
      proposed: report.local.open.map(note => ({ finding: note, note })),
      held: [...report.held, ...report.local.notes], verifierHeld: report.history?.verifierHeld,
    } };
    const synthesis = ctx.needs!.synthesise?.data as { sources: { id: string; finding: TicketFinding; reviewer: string }[]; items: ReviewItem[] } | undefined;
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
    const reviewerVerdicts = Object.fromEntries((panel ?? []).map(role => [role.name,
      { send_back: 0, note_for_later: 0, refuted: 0, unresolved: 0 }]));
    const sourceLabel = (id: string) => id + ' (' + (synthesis?.sources.find(source => source.id === id)?.reviewer ?? 'review') + ')';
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
            verifierHeld.contradictions!.push([item!, other].map(side => side.sources.map(sourceLabel).join(', ') + ' — ' + side.title + ' — ' + side.fix + ' — ' + side.evidence).join('\n') + '\nChecked tree ' + report.tree);
          }
        }
        const packet = item ? { check: item.check, title: item.title, path: item.path, startLine: item.startLine, endLine: item.endLine,
          issue: item.issue, evidence: item.evidence, fix: item.fix, ...(conflicts.length && { contradictedBy: conflicts.map(other => other.title) }) } : entry.finding;
        const finding = JSON.stringify(packet, (key, value) => key === 'confidence' ? undefined : value, 2);
        const prompt = renderReviewPrompt(inputs.verify, { checkEvidence: report.checkEvidence ?? 'Checked tree ' + report.tree + '\nNo check commands were recorded in this review.', brief: reviewBrief(ctx, inputs), projectBrief: inputs.projectBrief ?? '', memory: inputs.memory, projectRules: inputs.projectRules, builderReport, commitMessage,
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
        const sourceReviewers = item && synthesis ? item.sources.map(id => synthesis.sources.find(source => source.id === id)!.reviewer)
          : [report.reviewers?.[report.findings.indexOf(entry.finding)] ?? 'review'];
        for (const reviewer of sourceReviewers) {
          const counts = reviewerVerdicts[reviewer];
          if (counts) counts[decision?.verdict ?? 'unresolved']++;
        }
        verifications.push({ reviewers: sourceReviewers, ...(item && { sources: item.sources }), finding: entry.note, ...decision, reason: decision?.reason ?? (result.status === 'pass' ? 'Missing verdict or checked citation' : result.summary ?? result.status), tree: report.tree });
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
    const audit = { ...(synthesis && { synthesis }), ...(comparison && { sameChangeComparisons: comparison.comparisons }), ...(verifier && { verifications, reviewerVerdicts }) };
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

  const obligationReviewJob = fnJob('review the frozen obligations', async ctx => {
    const inputs = inputsOf(ctx);
    const candidate = checkedOf(ctx);
    const buildRecord = ctx.needs!.build!.data as BuildRecord;
    const checks = [...candidate.description!.checks!];
    const prior = buildRecord.history?.obligations;
    const ledger: ObligationLedger = prior ? structuredClone(prior) : {
      firstTree: candidate.tree, firstChecks: checks, firstBuilderReport: buildRecord.builderReport ?? '', rounds: 0, notes: [], open: {}, missing: {}, evidence: {}, attempts: {...buildRecord.history?.preGreen?.attempts},discoveryPasses:0,
      obligations: [...inputs.doneList!, ...checks.map((check,i) => ({id:'check:'+(i+1),text:check.command}))],
    };
    const browser=config.browserVerification;
    const browserId='ui:browser';
    const browserObligation={id:browserId,text:'Open the changed screens in a real browser and verify that they behave as the brief says.'};
    if (browser && inputs.doneList!.some(row=>row.id===browserId)) throw Error(browserId+' is reserved for host browser verification.');
    let affectsUI=false;
    let selectionFailure:Extract<BrowserProof,{status:'unavailable'}>|undefined;
    if(browser) {
      try { affectsUI=await browser.affected(candidate,ctx); }
      catch(error) {
        if(ctx.signal.aborted || (error as {code?:string})?.code==='BUDGET') throw error;
        affectsUI=true;
        selectionFailure={tree:candidate.tree,status:'unavailable',reason:'Could not identify affected screens: '+(error instanceof Error?error.message:String(error))};
      }
    }
    if(browser) {
      ledger.obligations=ledger.obligations.filter(row=>row.id!==browserId);
      delete ledger.browserProof;
      delete ledger.open[browserId];
      delete ledger.missing[browserId];
      if (ledger.currentEvidence) delete ledger.currentEvidence[browserId];
    }
    // Each target can get two continued repairs plus one fresh repair. Even alternating
    // regressions cannot spend more batches than all frozen targets' combined allowance.
    const batchLimit=3*(ledger.obligations.length+(affectsUI?1:0));
    if (!prior && checks.some(c=>c.status==='fail')) {
      // No green tree exists yet, so there is no panel verdict or confirmed passing check to freeze.
      const initial=structuredClone(buildRecord.history?.preGreen ?? {attempts:{},rounds:0});
      ledger.attempts=initial.attempts;
      ledger.firstTree='';
      ledger.firstChecks=[];
      for(const [i,check] of checks.entries()) if(check.status==='fail') ledger.open['check:'+(i+1)]=[check.output];
      for(const id of initial.scheduled ?? []) if(ledger.open[id]) initial.attempts[id]=(initial.attempts[id]??0)+1;
      const eligible=Object.keys(ledger.open).filter(id=>(initial.attempts[id]??0)<3);
      const history:TicketHistory={...buildRecord.history ?? emptyHistory(),preGreen:initial};
      if(eligible.length && initial.rounds<batchLimit) {
        initial.rounds++;
        const fresh=eligible.some(id=>initial.attempts[id]===2);
        if(fresh && history.builder) history.builder={...history.builder,freshNext:true};
        initial.scheduled=eligible;
        return withHeldFindings(kickback('build',eligible.flatMap(id=>[id,...ledger.open[id]!]).join('\n')),[],history);
      }
      for(const o of inputs.doneList!) if(!ledger.open[o.id]) ledger.missing[o.id]=['No first green tree to verify '+o.text];
      if(affectsUI) {
        ledger.obligations.push(browserObligation);
        ledger.missing[browserId]=[selectionFailure?.reason ?? 'No first green tree to verify the changed screens.'];
        ledger.browserProof={tree:candidate.tree,status:'unavailable',reason:ledger.missing[browserId]![0]!};
      }
      ledger.rounds=initial.rounds;
      const held=['No first green tree. Review did not start.',...Object.values(ledger.open).flat(),
        ...Object.values(ledger.missing).flat(),'Checked tree '+candidate.tree];
      return {status:'pass',summary:unresolvedSummary(Object.keys(ledger.open).length+Object.keys(ledger.missing).length),data:{held,history:{...history,obligations:ledger}}};
    }
    if(checks.every(c=>c.status==='pass')) ledger.lastGreenTree=candidate.tree;
    const normalizationNote=ctx.needs?.normalize?.summary;
    if(normalizationNote && !ledger.notes.includes(normalizationNote)) ledger.notes.push(normalizationNote);
    const phase = prior ? 'repair' : 'discovery';
    const brief = reviewBrief(ctx,inputs);
    const diff = await git(ctx,'diff','--no-ext-diff','--no-textconv','--binary','--full-index', prior ? ledger.firstTree : candidate.base,candidate.tree);
    const snapshotKey = (pass:number,part:string) => 'sha256:'+createHash('sha256').update(JSON.stringify(
      [identity, 'obligation-review', candidate.tree, ledger.rounds, brief, inputs.projectRules, pass, part])).digest('hex');
    const examined=new Set<string>();
    let pass = 0;
    while (true) {
      await verifyCandidate(ctx,candidate);
      const findings: string[] = [];
      if (!prior) {
        const readers = 'engine' in reviewer ? [{name:'review',seat:reviewer,file:inputs.review!,format:config.reviewKind ?? 'delivery' as const}]
          : reviewer.map(role => ({...role,file:inputs.panel.find(p=>p.name===role.name)!.file,format:role.format ?? role.name as ReviewName}));
        const readRole = async (role: typeof readers[number]) => {
          const key = snapshotKey(pass,'panel:'+role.name);
          let saved = decisionCheckpoint(ctx,key);
          if (!saved) {
            const label = 'Discovery pass '+(pass+1)+' · '+role.name;
            ctx.log(label);
            const result = await turn(role.seat,'read',renderReviewPrompt(role.file,{...promptData(inputs),...reviewerDescription(ctx),brief,diff}),ctx,label);
            if (result.status!=='pass') return {failure:result};
            await verifyCandidate(ctx,candidate);
            const report = readTicketReview(String(result.data),role.format);
            saved = {findings:report.findings.map(f => role.name+': '+describeFinding(f)),summary:report.summary ? describeReport(report.summary) : ''};
            decisionCheckpoint(ctx,key,saved);
          }
          return {findings:saved.findings as string[],summary:saved.summary};
        };
        const results = [];
        if (!config.serialReviews && readers.every(role=>role.format==='findings')) {
          // Finish and save independent reads even when another role returns a malformed report.
          const settled = await Promise.allSettled(readers.map(readRole));
          for (const result of settled) {
            if (result.status==='rejected') throw result.reason;
            results.push(result.value);
          }
        } else {
          for (const role of readers) {
            const result=await readRole(role);
            if (result.failure) return result.failure;
            results.push(result);
          }
        }
        for (const result of results) {
          if (result.failure) return result.failure;
          findings.push(...result.findings);
          if(result.summary && result.summary!=='None' && !ledger.notes.includes(String(result.summary))) ledger.notes.push(String(result.summary));
        }
      }
      const key = snapshotKey(pass,'assessment');
      let answer = decisionCheckpoint(ctx,key)?.answer as Awaited<ReturnType<ObligationReview['assess']>> | undefined;
      if (!answer) {
        answer = await config.obligationReview!.assess({ticket:inputs.ticket,brief,projectRules:inputs.projectRules,tree:candidate.tree,
          firstTree:ledger.firstTree,builderReport:buildRecord.builderReport ?? '',firstBuilderReport:ledger.firstBuilderReport,diff,phase,obligations:ledger.obligations,findings,open:prior ? Object.fromEntries([...new Set([...Object.keys(ledger.open),...Object.keys(ledger.missing)])].map(id=>[id,[...ledger.open[id] ?? [],...ledger.missing[id] ?? []]])) : ledger.open,evidence:ledger.evidence,
          checks,firstChecks:ledger.firstChecks},ctx);
        await verifyCandidate(ctx,candidate);
        decisionCheckpoint(ctx,key,{answer:JSON.parse(JSON.stringify(answer))});
      }
      const newlyHit = collectAssessment(ledger,answer,!prior);
      for (const [i,c] of checks.entries()) if(c.status==='fail') {
        const details = ledger.open['check:'+(i+1)] ??= [];
        if(!details.includes(c.output)) details.push(c.output);
      }
      for(const id of answer.examined ?? []) examined.add(id);
      // Older assessors declare demonstrated defects directly. New assessors explicitly name examined IDs.
      if (!answer.examined) for(const defect of answer.defects) examined.add(defect.id);
      for(const [i,c] of checks.entries()) if(c.status==='fail') examined.add('check:'+(i+1));
      if(!prior) ledger.discoveryPasses=pass+1;
      if(prior || !newlyHit) break;
      pass++;
    }
    if (browser && affectsUI) {
      ledger.obligations.push(browserObligation);
      const key='sha256:'+createHash('sha256').update(JSON.stringify([identity,'browser',candidate.base,candidate.tree,brief])).digest('hex');
      let proof=selectionFailure ?? decisionCheckpoint(ctx,key)?.proof as BrowserProof|undefined;
      if(!proof) {
        await verifyCandidate(ctx,candidate);
        proof=await browser.verify(candidate,ctx);
        await verifyCandidate(ctx,candidate);
        if(proof.tree!==candidate.tree) proof={tree:candidate.tree,status:'unavailable',reason:'Browser evidence belongs to a different tree.'};
        else if(proof.status==='unavailable' ? !proof.reason?.trim() : !['verified','defect'].includes(proof.status)
          || !proof.observations?.length || !proof.screenshots?.length
          || ![...proof.observations,...proof.screenshots].every(value=>typeof value==='string'&&value.trim())) {
          proof={tree:candidate.tree,status:'unavailable',reason:'Browser verification returned no usable observations or screenshots.'};
        }
        decisionCheckpoint(ctx,key,{proof:JSON.parse(JSON.stringify(proof))});
      }
      ledger.browserProof=proof;
      if(proof.status==='unavailable') ledger.missing[browserId]=[proof.reason];
      else {
        const evidence=[...proof.observations,...proof.screenshots];
        if(proof.status==='defect') { ledger.open[browserId]=evidence; examined.add(browserId); }
        else (ledger.currentEvidence ??= {})[browserId]=evidence;
      }
    }
    const open = Object.keys(ledger.open);
    const pending = [...new Set([...open,...Object.keys(ledger.missing)])];
    const scheduled=new Set(prior?.scheduled ?? []);
    for(const id of pending) if(scheduled.has(id) && examined.has(id)) ledger.attempts[id]=(ledger.attempts[id]??0)+1;
    const eligible = pending.filter(id=>(!browser || id!==browserId || ledger.browserProof?.status==='defect') && (ledger.attempts[id]??0)<3 && (!prior || examined.has(id)));
    const details = (ids:string[]) => ids.flatMap(id=>[id+' · '+ledger.obligations.find(o=>o.id===id)!.text,...ledger.open[id] ?? []]);
    const missingProof = (id:string) => ledger.missing[id]?.length ? [id+' · Missing evidence on tree '+candidate.tree,...ledger.missing[id]!] : [];
    const history: TicketHistory = {...buildRecord.history ?? emptyHistory(),obligations:ledger};
    const batchesUsed=(buildRecord.history?.preGreen?.rounds ?? 0)+ledger.rounds;
    if (eligible.length && batchesUsed<batchLimit) {
      ledger.rounds++;
      const fresh = eligible.some(id=>ledger.attempts[id]===2);
      ledger.scheduled=eligible;
      if(fresh && history.builder) history.builder={...history.builder,freshNext:true};
      const repair = eligible.flatMap(id => {
        const obligation = ledger.obligations.find(item => item.id === id)!;
        const instructions = new Set<string>();
        const prose = obligation.text.split('\n').filter(line => !/^\s*(?:[^:]+:\s*)?\[\s*\{/.test(line));
        const wording = [...prose, ...(obligation.parts ?? []).map(part => part.description)];
        for (const text of wording) {
          for (const match of text.matchAll(/\bor\s+((?:explicitly\s+)?(?:mark|document|record|note|state|write|label|flag|explain)\b[^\n]*?)(?=[.!?](?:\s|"|$)|$)/gim)) {
            instructions.add('Written alternative: ' + match[1]!.trim() + '.');
          }
        }
        return [...details([id]), ...missingProof(id), ...instructions];
      });
      return withHeldFindings(kickback('build',repair.join('\n')),ledger.notes,history);
    }
    if(eligible.length && batchesUsed>=batchLimit) ledger.notes.push('Repair batch limit reached after '+batchesUsed+' batches across '+ledger.obligations.length+' frozen obligations and checks.');
    const unresolved = new Set([...open,...Object.keys(ledger.missing)]);
    const summary = unresolved.size ? unresolvedSummary(unresolved.size) : 'All obligations met in '+ledger.rounds+(ledger.rounds === 1 ? ' repair round' : ' repair rounds');
    const missing = Object.entries(ledger.missing).flatMap(([id,items])=>[id+' · Missing evidence on tree '+candidate.tree,...items]);
    const counts = (ledger.discoveryPasses ?? 0)+' discovery pass'+(ledger.discoveryPasses===1?'':'es')+', '+ledger.rounds+' post-discovery repair round'+(ledger.rounds===1?'':'s');
    const browserEvidence=[...ledger.browserProof?.observations ?? [],...ledger.browserProof?.screenshots ?? []];
    const held=[...details(open),...missing,...browserEvidence,counts,'Done list',...ledger.obligations.map(o=>o.id+' · '+o.text),...ledger.notes];
    return {status:'pass',summary,data:{held,history}};
  });

  const applyReview = fnJob('apply-review', async ctx => {
    const report = ctx.needs!.review!.data as Findings;
    const routed = await reviewRouting(ctx);
    if (routed.status !== 'pass') return routed;
    const result = routed.data as ReviewRouting;
    const held = new Set(result.held);
    const round = nextRound(report.history ?? emptyHistory(), result.proposed);
    for (const note of round.held) held.add(note);
    const candidate = { ticket: inputsOf(ctx).ticket, tree: report.tree };
    const findings = result.proposed.map(item => item.note);
    const handoff = (): Outcome => ({
      status: 'pass', summary: 'Handed the checked tree to its owner with outstanding review findings.',
      data: { held: [...new Set([...held, ...findings])], verifierHeld: result.verifierHeld, summary: report.summary,
        history: { ...round.history, repair: undefined, verifierHeld: result.verifierHeld, failedCheck: undefined } },
    });
    const authorisedHandoff = async (answer: Outcome) => {
      const response = answer.data as { approved?: boolean; note?: string } | undefined;
      return response?.approved === true && response.note === 'Hand this checked candidate to its owner with the remaining review findings.'
        && await config.approveReviewHandoff?.(candidate, ctx) === true;
    };
    const digest = 'sha256:' + createHash('sha256').update(JSON.stringify(['final-review', candidate, findings, ctx.graph?.attempt])).digest('hex');
    const savedFinal = decisionCheckpoint(ctx, digest) as { blockers: string[]; notes?: string[] } | undefined;
    const final = savedFinal ?? await config.finalReview?.({ ...candidate, findings }, ctx);
    if (final) {
      if (!Array.isArray(final.blockers) || final.blockers.some(note => typeof note !== 'string' || !note.trim())) {
        throw new Error('Each final review blocker must describe the outstanding issue or regression.');
      }
      if (final.notes !== undefined && (!Array.isArray(final.notes) || final.notes.some(note => typeof note !== 'string' || !note.trim()))) {
        throw new Error('Each final review note must be a non-empty string.');
      }
      for (const note of final.notes ?? []) held.add(note);
      if (!savedFinal) decisionCheckpoint(ctx, digest, { blockers: [...final.blockers], ...(final.notes && { notes: [...final.notes] }) });
      if (!final.blockers.length) return handoff();
      const answer = await continueRepairs(ctx, report.tree, 'The final review found an outstanding issue or regression. Start another repair?', [...final.blockers, ...final.notes ?? []]);
      if (answer.status !== 'pass') return answer;
      for (const finding of [...findings, ...final.blockers]) held.add(finding);
      if (await authorisedHandoff(answer)) return handoff();
      const instruction = (answer.data as { note?: string }).note;
      return withHeldFindings(kickback('build', [instruction, ...final.blockers].filter(Boolean).join('\n')), [...held],
        { ...round.history, verifierHeld: result.verifierHeld });
    }
    const authoredRoute = outcomeOf(ctx, route)?.route;
    if (report.local) {
      // An unresolved repair remains open when the ordinary repeat limit asks the owner.
      for (const note of report.local.open) if (!round.revise.includes(note)) {
        round.revise.push(note);
        round.repeatedRequests.push(note);
      }
    }
    const repeated = round.repeatedRequests.length > 0;
    const seekApproval = !report.local && !repeated && authoredRoute === 'done';
    if (seekApproval) for (const note of round.revise) held.add(note);
    if (!seekApproval && (round.revise.length || repeated)) {
      const pause = repeated ? 'The same finding on the same file was proposed for repair again. Review both sides before another build.' : round.pause ?? (outcomeOf(ctx, progress)?.route === 'pause' ? 'The repair progress decision paused this round.' : undefined);
      const history: TicketHistory = { ...round.history, verifierHeld: result.verifierHeld, failedCheck: undefined };
      if (config.reviewRepair) history.repair = { tree: report.local ? report.history!.repair!.tree : report.tree,
        summary: report.summary, findings: round.revise.map(text => ({ id: createHash('sha256').update(text).digest('hex'), text })) };
      if (history.builder && history.lowest !== report.history?.lowest) {
        const { triedFreshForStall: _tried, ...builder } = history.builder;
        history.builder = builder;
      }
      if (pause) {
        const fresh = repeated ? undefined : freshBeforeAsking(history);
        if (fresh) return withHeldFindings(kickback('build', round.revise.join('\n')), [...held], fresh);
        const context = repeated ? [...round.repeatedRequests, ...(report.summary ? [describeReport(report.summary)] : []), 'Builder response: ' + (report.builderReport || 'No report recorded.'),
          'Checked tree: ' + report.tree, ...(result.verifierHeld?.contradictions ?? []),
          ...(result.verifications ? ['Verifier evidence: ' + JSON.stringify(result.verifications)] : []),
          ...(report.history?.lastCheckFailure ? ['Earlier check failure: ' + report.history.lastCheckFailure] : [])] : round.revise;
        const answer = await continueRepairs(ctx, report.tree, pause, context);
        if (answer.status !== 'pass') return answer;
        if (await authorisedHandoff(answer)) return handoff();
        const note = (answer.data as { note?: string }).note;
        if (note) round.revise.unshift(note);
        history.stalled = 0;
      }
      return withHeldFindings(kickback('build', round.revise.join('\n')), [...held], history);
    }
    const summary = authoredRoute === 'progress' ? 'No eligible repairs remain. Proceeding to human approval.' : 'Review complete';
    return { status: 'pass', summary, data: { held: [...held], verifierHeld: result.verifierHeld, summary: report.summary, history: { ...round.history, repair: undefined, verifierHeld: result.verifierHeld, failedCheck: undefined } } };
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
    const inputs = inputsOf(ctx);
    const approvalPrompt = inputs.approve;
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
    const question = renderTicketPrompt(approvalPrompt, { ...candidate, brief: reviewBrief(ctx, inputs), projectBrief: inputs.projectBrief ?? '',
      checks: description?.checks?.map(check => [check.command + (check.status === 'pass' ? ' passed' : ' failed'), check.output].join('\n')).join('\n\n') || 'No check output recorded.',
      builderReport, commitMessage, milestone, reviewedDiff, report: describeReport(summary), held: groups.filter(Boolean).join('\n\n') || 'None' });
    const criteria = ctx.needs?.criteria;
    let ending = '';
    if (config.obligationReview) {
      const reviewed = ctx.needs!['apply-review']!;
      const ledger = (reviewed.data as {history:TicketHistory}).history.obligations!;
      const unresolved = new Set([...Object.keys(ledger.open),...Object.keys(ledger.missing)]);
      const check = criteria?.data as {independentOpen?:boolean;verification?:unknown;results?:unknown} | undefined;
      const verified = (check?.verification ?? check) as {results?:{criterion:number;verdict:string;reason:string}[]} | undefined;
      const details:string[] = [];
      const finalCheck=ctx.needs?.['final-wide-check'];
      if(finalCheck) {
        if(!(finalCheck.data as {proven:boolean}).proven) unresolved.add('Final checks');
        details.push(finalCheck.summary!);
      }
      for(const row of Array.isArray(verified?.results) ? verified.results : []) if(row.verdict==='open') {
        const id='AC-'+row.criterion;
        unresolved.add(ledger.obligations.find(o=>o.id.toLowerCase()===id.toLowerCase())?.id ?? id);
        details.push(id+' · '+row.reason);
      }
      if(check?.independentOpen && !details.length) {unresolved.add('Independent criteria');details.push(criteria!.summary ?? 'Independent proof is missing.');}
      ending = [unresolved.size ? unresolvedSummary(unresolved.size) : reviewed.summary,...details,...held,'',''].join('\n');
    }
    const projectDelivery = config.projectBrief !== undefined ? {
      files: (await git(ctx, 'diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', candidate.base, candidate.tree)).split('\x00').filter(Boolean),
      decisions: [...amendments(ctx), ...reportedProjectDecisions(builderReport)],
      summary: builderReport.split(/\r?\n/).map(line => line.trim()).find(line => line && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(line)) ||
        (commitMessage === noCommitMessage ? '' : commitMessage.split(/\r?\n/)[1]),
    } : undefined;
    return { status: 'pass', data: { candidate, brief: inputs.brief, briefVersion: createHash('sha256').update(inputsOf(ctx).brief).digest('hex'),
      evidence: ending + (criteria?.summary ? question + '\n\n' + criteria.summary : question), builderReport, checks: description?.checks ?? [], ...(projectDelivery && { projectDelivery }) } };
  });
  const approve = fnJob(config.names?.gate ?? 'signoff', async ctx => {
    const result = ctx.needs!.reviewed!.data as ReviewedCommit;
    const editable = !!config.outcomeBuilderSession;
    await verifyCandidate(ctx, result.candidate, editable);
    let answer = await config.signoff(result.candidate, result.evidence, ctx, config.names?.gate);
    if (editable && answer.status === 'pass' && !answer.revision && await tree(ctx) !== result.candidate.tree) {
      answer = kickback('build', 'Keep the edits agreed in the outcome session. Run checks and independent review on the updated code.');
    }
    const review = ctx.needs!['apply-review']!.data as { held: string[]; history?: TicketHistory };
    let history = review.history;
    if (answer.revision?.target === 'build' && answer.revision.reason) {
      const instruction = answer.revision.reason;
      amendments(ctx).add(instruction);
      const handle = config.outcomeBuilderSession?.(result.candidate, instruction);
      if (handle) history = { ...history ?? emptyHistory(), builder: { continued: true, sharedWithOwner: true, sessionHandle: handle } };
    }
    return withHeldFindings(answer, review.held, history);
  });

  const checkpoint: PipelineStage[] = commit ? [{
    name: 'checkpoint', needs: ['checks', 'apply-review',...wide.map(s=>s.name)], job: fnJob('checkpoint', async (ctx) => {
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
    { name: 'build', desc: config.names?.buildNode, job: build, refine: review({ rounds: config.obligationReview || max === undefined ? 'unbounded' : max - 1 }) },
    ...normalization,
    { name: 'checks', retrySafe: config.checksRetrySafe, job: checks, needs: ['inputs', 'build',...normalization.map(s=>s.name)], sendsBackTo: 'build' },
    ...(config.obligationReview ? [{name:'apply-review',needs:['inputs','build','checks',...normalization.map(s=>s.name)],job:obligationReviewJob,sendsBackTo:'build'}] : [...reviewStages,
    ...(synthesiser ? [{ name: 'synthesise', job: synthesise, needs: ['inputs', 'review'] }] : []),
    ...(hasDecisionReads ? [{ name: 'route-findings', job: routeFindings, needs: ['inputs', 'review', ...(synthesiser ? ['synthesise'] : [])] }] : []),
    ...decisionStages,
    { name: 'apply-review', job: applyReview, needs: [...reviewDependencies, ...decisionStages.map(stage => stage.name)], sendsBackTo: 'build' }]),
    ...wide,
    ...checkpoint,
    ...(config.verifyCriteria ? [{ name: 'criteria', needs: [reviewed, 'apply-review'], sendsBackTo: 'build',
      job: fnJob('Verify acceptance criteria', async ctx => {
        const candidate = candidateOf(ctx);
        await verifyCandidate(ctx,candidate);
        const outcome = await config.verifyCriteria!(candidate,ctx,checkedOf(ctx).description?.builderReport ?? '');
        await verifyCandidate(ctx,candidate);
        const review = ctx.needs!['apply-review']!.data as {held:string[]; history?:TicketHistory};
        if (config.obligationReview && outcome.revision) return {status:'pass',summary:'Independent criteria remain OPEN. '+(outcome.revision.reason ?? outcome.summary),
          data:{independentOpen:true, verification:outcome.data}};
        return withHeldFindings(outcome,review.held,review.history);
      }) }] : []),
    { name: 'reviewed', job: reviewedOutcome, needs: ['inputs', reviewed, 'apply-review',...wide.map(s=>s.name), ...(config.verifyCriteria ? ['criteria'] : [])] },
    ...(buildOnly ? [] : [
    { name: 'signoff', desc: config.names?.approveNode, job: approve, sendsBackTo: 'build', needs: ['reviewed', 'apply-review'] },
    { name: 'land', retrySafe: config.landingRetrySafe, needs: [reviewed, 'signoff'], job: fnJob(config.names?.shipNode ?? 'land', async (ctx) => {
      const candidate = candidateOf(ctx);
      await verifyCandidate(ctx, candidate);
      return config.land(candidate, ctx);
    }) },
    ]),
  ];
  const recoveredStages = config.isolatedWorkRetrySafe ? stages.map(stage =>
    stage.name === 'checks' || stage.name === 'land' ? stage : { ...stage, retrySafe: true }) : stages;
  const name = config.names?.ticket ?? 'ticket-delivery';
  if (config.issue && !buildOnly) {
    if (!commit) throw new TypeError('A composed ticket issue requires a reviewed checkpoint commit');
    return composeTicket(name, recoveredStages, identity, config.issue, { ticket: config.ticket, brief: config.brief });
  }
  return pipeline(name, recoveredStages, { brief: identity });
}

function promptData(inputs: Inputs) {
  return { ticket: inputs.ticket, brief: inputs.brief, memory: inputs.memory, projectRules: inputs.projectRules, openItems: inputs.openItems, projectBrief: inputs.projectBrief ?? '' };
}
