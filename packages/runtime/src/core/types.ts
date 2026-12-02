/**
 * The core contract: one universal runnable unit and two supporting types.
 *
 *   - a `Job`       — a unit of work that runs once and returns an `Outcome`.
 *                     Any size: a single agent turn, or a whole nested loop.
 *   - a `Condition` — a question answered against the current context (a `when`).
 *   - a `Loop`      — produced by `loop()`, and is itself a `Job`.
 *
 * Because a `Loop` is a `Job`, a loop's `body`/`review`/any stage can be
 * another `loop(...)`, so loop jobs nest.
 *
 * Jenkins mapping: Job≈job/pipeline, Engine≈agent/node (where it runs),
 * `start`≈trigger, `Condition`≈`when`, `review`+`onComplete`≈`post`,
 * `retry`≈`retry`/`catchError`. The stage/DAG machinery is not imported here:
 * the primitive is the loop, not a pipeline.
 */

import type { Engine, EngineRef, UsageReceipt } from '../engines/engine.js';
import type { Billing, CostReceipt } from '@obversa/api';
import type {
  AvailabilityStore,
  EngineFailureKind,
  EngineSelectionRecord,
  ExecutionTarget,
  Memory,
  SeatChoice,
  SeatRouteTarget,
  TeamSeat,
} from '@obversa/api';
import type { LoopError, LoopErrorCode } from './errors.js';
import type { TreeChange } from './git.js';
import type { Budget } from './budget.js';
import type { EnvHandle, Environment } from '../env/environment.js';
import type { JsonObject, JsonValue, RunBrief } from '../graph/value.js';
import type {
  CallbackEvent,
  ClaimResult,
  ReleaseResult,
  SubmitResult,
} from '../callback/client.js';
import type { CallbackRequest } from '../callback/gate.js';

export type InteractionResponse = JsonObject & {
  readonly feedback: JsonValue;
  readonly prompt: string;
  readonly decision?: 'approved' | 'changes-requested';
}

export interface InteractionBinding {
  readonly id: string;
  readonly responseSchema: JsonObject;
  /** Return no answer when the page is cancelled, interrupted or times out. */
  readonly answer?: (request: CallbackRequest, signal: AbortSignal) => Promise<InteractionResponse | undefined>;
}

/**
 * The client a run's questions go through: the in-memory `CallbackClient`,
 * or the stored client (`createStoredCallbackClient`) whose questions survive
 * a process exit. Each method may answer at once or as a promise; a step
 * that asks awaits both shapes alike. Written as the awaited shape here, so
 * the core types import no storage module.
 */
export interface RunCallbacks {
  post(request: CallbackRequest): void | Promise<void>;
  listPending(): readonly CallbackRequest[] | Promise<readonly CallbackRequest[]>;
  claim(requestId: string, routerId: string): ClaimResult | Promise<ClaimResult>;
  submit(
    requestId: string,
    claimToken: string,
    routerId: string,
    requestDigest: string,
    response: JsonValue,
  ): SubmitResult | Promise<SubmitResult>;
  release(requestId: string, claimToken: string): ReleaseResult | Promise<ReleaseResult>;
  supersede(requestId: string, supersededBy: string): void | Promise<void>;
  history(requestId?: string): readonly CallbackEvent[] | Promise<readonly CallbackEvent[]>;
}

/** Terminal disposition of a `Job`. */
export type OutcomeStatus =
  | 'pass' // the step achieved its goal
  | 'fail' // the step ran but did not achieve its goal (a loop can keep going)
  | 'aborted' // an early-exit signal or `stopOn` cut the work short
  | 'exhausted' // a loop hit `max` iterations without passing
  | 'paused'; // a limit stopped the run before completion

/**
 * How the run reacts to a provider rate limit, account/usage allowance, or its
 * own token budget. `auto` (the default) waits when the reset is known and
 * within `maxWaitMs`, else pauses the run.
 */
export type LimitPolicy = 'auto' | 'wait' | 'exit' | 'fail';

export interface Outcome {
  status: OutcomeStatus;
  /** 0..1 confidence, when the outcome was decided by an agent validator. */
  confidence?: number;
  /**
   * True when an engine finished after its soft timeout but before the hard
   * timeout/grace boundary. The result is usable, but supervisors can still
   * surface that it landed late.
   */
  late?: boolean;
  /** One-line human summary for logs and host status views. */
  summary?: string;
  /** Arbitrary payload threaded to the next step / surfaced to the caller. */
  data?: unknown;
  /** Present when `status` is driven by a failure. */
  error?: LoopError;
  /**
   * Present when a loop ended `exhausted` because its `noProgress` detector
   * tripped: the evidence that the last `window` iterations reached no state
   * the run had not already seen. Lets a supervisor distinguish a stall from a
   * hit iteration cap without parsing the summary.
   */
  stall?: StallReport;
  /**
   * Structured feedback asking an earlier unit of work for another pass, and the
   * single channel for it. When `revision.target` is set, the enclosing `dag`
   * re-runs that node and its transitive dependents with `revision.reason`
   * threaded in as `lastReview`, bounded by the target node's `refine` and
   * allowed only where the sender declares it in `sendsBackTo`. The re-run
   * happens in execution only; the graph stays acyclic. `rounds` or a decision's
   * `cap` bounds the re-runs; a decision with no cap re-runs until it stops the
   * rounds or the review passes. Produce one with
   * `revisionRequest({ target, findings })` or `kickback(to, reason)`.
   */
  revision?: RevisionRequest;
  /**
   * Fork branches this step deleted while they still held commits that never
   * landed, each with the sha of its last commit. Present only when such work
   * was thrown away, so the record says what was lost.
   */
  discarded?: ReadonlyArray<{ readonly branch: string; readonly sha: string }>;
  /**
   * The review findings still open when a decision let the work stand after
   * the last review its cap allows.
   */
  openFindings?: readonly FeedbackFinding[];
  /**
   * The findings a decision held back: every finding that did not go back to
   * the builder, each with the round it was held back in, collected for a
   * person to read before the work lands. Present on a pass while the
   * collected list is not empty.
   */
  minorFindings?: readonly FeedbackFinding[];
  /**
   * True on the send-back a product answer bought: the decision asked a person
   * after the last review the cap allows, so this one round was granted for
   * their answer, past the cap.
   */
  productDecision?: true;
  /**
   * True on the send-back a spent cap granted on the decision's say-so: the
   * findings it acted on fell from the round before, so the run is still
   * converging and one more round was granted past the cap.
   */
  converging?: true;
  /** Present on a `commandJob` outcome: the command it ran and how it ended. */
  command?: CommandRun;
  /**
   * On a writer's answer to a failed check that changed no file: the
   * command line of the check it answered. The writer says the change does
   * not cause the failure, and its reply is the evidence. That check runs
   * again on the same tree.
   */
  answeredWithoutChange?: string;
  /**
   * On a run's outcome when the run was asked to commit its work: the commit
   * it made, or why the work was left uncommitted.
   */
  commit?: { readonly sha: string } | { readonly uncommitted: string };
}

/** One command a `commandJob` ran, pass or fail. */
export interface CommandRun {
  /** The executable, exactly as given. */
  readonly command: string;
  /** Every argument, one per entry. */
  readonly args: readonly string[];
  /** The exit code, or null when the command did not run or did not exit. */
  readonly exitCode: number | null;
  readonly durationMs: number;
  /** True when the command ran past its timeout and was stopped. */
  readonly timedOut?: true;
  /** True when the command failed, then passed when run again on the same tree. */
  readonly flaky?: true;
}

export type RecordedStage =
  /** `rebuilds` is the line of the finished run this start runs again, when
   * it runs a finished step again: nothing under it from that run stands. */
  | { readonly kind: 'interrupted'; readonly startLine: number; readonly rebuilds?: number }
  | { readonly kind: 'completed'; readonly outcome: Outcome; readonly line: number; readonly wrote?: readonly string[] };

export interface ResumedStageRecords {
  /** `line` is where the record saved it, and `progressLine` where the
   * rounds saved there last advanced; both absent for one saved in this run. */
  readonly interactions: ReadonlyMap<string, { identity: string; workspace: string; data: JsonObject; progress?: boolean; line?: number; progressLine?: number }>;
  readonly anchors: ReadonlyMap<string, { readonly identity: string; readonly workspace: string; readonly recordId: string }>;
  readonly stages: ReadonlyMap<string, RecordedStage>;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/**
 * Where a job's code lives: a working directory and (when it is a git repo) the
 * branch checked out there. Sequential jobs share one `Workspace`; concurrent
 * writers can fork into isolated worktrees. Default: the process working directory.
 */
export interface Workspace {
  /** Absolute path to the working tree this job operates in. */
  readonly dir: string;
  /** The branch checked out in `dir`, when known (undefined on detached HEAD). */
  readonly branch?: string;
}

export type FeedbackActionSeverity =
  | 'block'
  | 'should-fix'
  | 'nice-to-have'
  | 'approve';

export type FeedbackSeverity = FeedbackActionSeverity;

export type FeedbackDecision =
  | 'accepted'
  | 'rejected'
  | 'deferred'
  | 'escalated';

export interface FeedbackFinding {
  reviewer?: string;
  severity?: FeedbackSeverity;
  decision?: FeedbackDecision;
  /**
   * The ownership surface this finding belongs to. A review/fix loop may be
   * scoped to a smaller surface and escalate findings outside it instead of
   * counting them against convergence.
   */
  scope?: string;
  evidence: string;
  recommendation?: string;
  /** Every panel reviewer who raised this finding, set when a panel synthesises its reviews. */
  raisedBy?: string[];
  /** The other reviewers' answers in a synthesising panel's cross-review round. */
  votes?: FindingVote[];
  /** Kept although the cross-review round did not settle it: a tie, a block most voters disagree with, or a finding whose dissenters do not outnumber the reviewers who raised or backed it. */
  disputed?: boolean;
  /** Why a decision sent this finding back, when a decision decided it. */
  decisionReason?: string;
  /** The level a decision's score landed this finding on, set on a `minorFindings` entry and on a finding sent back unsure. */
  decisionLevel?: FindingLevel;
  /** The confidence that score answer carried, set the same way. */
  decisionConfidence?: number;
  /** The finding's id in its review round (`finding-2`), set when a decision decided each finding. */
  id?: string;
  /** The review round a decision held this finding back in, set on a `minorFindings` entry. */
  round?: number;
}

/** One reviewer's answer on a finding another reviewer raised. */
export interface FindingVote {
  reviewer: string;
  vote: 'agree' | 'disagree' | 'better fix';
  /** One line. */
  reason: string;
  /** The fix the reviewer would make instead, for `better fix`. */
  fix?: string;
}

/**
 * What a synthesising panel did with one finding after the merge and the
 * cross-review round. `kept` and `better fix` go on; `disputed` goes on
 * marked; `dropped` stays only in the record, with the voters' reasons.
 */
export interface PanelSynthesisEntry {
  result: 'kept' | 'better fix' | 'disputed' | 'dropped';
  finding: FeedbackFinding;
}

/** A finding a decision held back, kept across rounds so reviewers do not raise it again. */
export interface SkippedFinding {
  /** The review round the finding was held back in. */
  readonly round: number;
  readonly finding: FeedbackFinding;
  readonly reason: string;
  /** The level the decision's score landed on, when it scored the finding. */
  readonly level?: FindingLevel;
  /** The confidence that score answer carried, in [0,1]. */
  readonly confidence?: number;
}

/** One requirement a goal check found in the brief, with its verdict and the evidence for it. */
export interface GoalRequirement {
  readonly requirement: string;
  readonly verdict: 'met' | 'unmet';
  /** For `met`, a file and line or a test that shows it; for `unmet`, what is missing. */
  readonly evidence: string;
}

/** The level a finding's score can land on, lowest to highest. */
export type FindingLevel = 'cosmetic' | 'minor' | 'impactful' | 'blocking';

/**
 * The decision's decision on one finding. `act` sends it back to the builder:
 * the decision's score landed on `impactful` or `blocking` at a confidence its
 * level's send-back bar clears — or its answer sat under the hand-off
 * floor while another finding was already going back, in which case the
 * level and confidence on the call say it went back unsure. `hold` stays
 * with the decision and is collected on `minorFindings`, with the level and
 * confidence its answer carried, for a person to read before the work
 * lands. `pending` is only what a question saved before unsure calls
 * routed with the round can still hold: the person's call settles it, and
 * an unnamed one is held.
 */
export interface FindingDecision {
  readonly id: string;
  readonly decision: 'act' | 'hold' | 'pending';
  /** The level the decision's score landed on, when it scored the finding. */
  readonly level?: FindingLevel;
  /** The confidence the score answer carried, in [0,1]. */
  readonly confidence?: number;
  readonly reason: string;
}

/**
 * A finding raised again, computed by the runtime — the same reviewer, the
 * same file and the same claim — so no question asks the model to compare
 * rounds.
 */
export interface RepeatFinding {
  /** This round's id of the finding raised again. */
  readonly id: string;
  /** The first round the same claim was raised in. */
  readonly sinceRound: number;
  readonly reviewer?: string;
  readonly file?: string;
}

/** One round of the work the decision is watching converge. */
export interface DecisionRound {
  readonly round: number;
  readonly findings: readonly FeedbackFinding[];
  readonly counts: Readonly<Record<FeedbackActionSeverity, number>>;
  /**
   * Lines added or removed since the decision last read the work: in the file,
   * when the target names one, or else in the git workspace.
   */
  readonly changedLines?: number;
  /** The git workspace's files as the decision read them, when it is a git repository. */
  readonly tree?: string;
  /** What the decision decided about this round: its reason, and its decision on each finding when it made one. */
  readonly assessment?: { readonly reason: string; readonly findings?: readonly FindingDecision[] };
}

/** One check's result in the round the decision reads: a step that ran a command. */
export interface DecisionCheck {
  /** The step's name. */
  readonly name: string;
  /** The command it ran, when the step is a command. */
  readonly command?: string;
  readonly status: Outcome['status'];
  /** The command's output, when the check did not pass. */
  readonly output?: string;
}

/** What a decision reads, in the order it reads it. */
export interface DecisionPacket {
  /** What the work is for. The brief itself is not sent whole: each finding carries the lines of it the finding touches. */
  readonly why: {
    readonly useCase?: string;
    readonly desc?: string;
    readonly gate?: string;
    /** A person's answers to the decision's earlier product decisions. */
    readonly productFeedback?: readonly InteractionResponse[];
  };
  /** The change under review. */
  readonly what: {
    /** The files changed since the work began, in a git workspace. */
    readonly changedFiles?: readonly TreeChange[];
    readonly file?: string;
    readonly draft?: string;
  };
  /** This round's evidence. */
  readonly how: {
    readonly checks?: readonly DecisionCheck[];
    readonly goal?: readonly GoalRequirement[];
    /**
     * This round's findings, by the id each one's question uses. Each
     * carries the brief lines it touches and the diff hunk it cites, when
     * there are any — the only evidence its question needs.
     */
    readonly findings: readonly (FeedbackFinding & { readonly id: string; readonly brief?: string; readonly diff?: string })[];
  };
  /** Where the rounds stand: the counts and repeats the runtime computed, so no question asks the model to count or compare. */
  readonly when: {
    readonly round: number;
    readonly cap?: number;
    readonly lastRound?: true;
    readonly limit?: string;
    /** This round's open findings, counted in code. */
    readonly openFindings?: number;
    /** Findings this round's answers send back, counted in code once they are decided. */
    readonly actedOnThisRound?: number;
    /** Findings acted on in the last judged round, counted in code. */
    readonly actedOnLastRound?: number;
    /** Findings acted on in the judged round before that, counted in code. */
    readonly actedOnRoundBefore?: number;
    /** Whether the acted-on count is falling, computed in code: this round against the last when `actedOnThisRound` is set, else the last two judged rounds. */
    readonly actedCountFalling?: boolean;
    /** This round's findings that repeat an earlier one, computed in code. */
    readonly repeats?: readonly RepeatFinding[];
    readonly rounds: readonly unknown[];
    readonly skipped?: readonly SkippedFinding[];
    /** The files changed since the decision last read the work, in a git workspace. */
    readonly changedSinceLastRound?: readonly TreeChange[];
  };
  /** What the size limit cut, when it cut anything. */
  readonly cut?: readonly string[];
}

/** What the work under review is for, and the file a decision reads, when there is one. */
export interface DecisionWork {
  /** The brief or ticket text the work answers. */
  readonly brief?: string;
  readonly useCase?: string;
  /** The target's own `desc` and `gate`. */
  readonly desc?: string;
  readonly gate?: string;
  /** The file being refined, relative to the workspace. */
  readonly file?: string;
  /** The git workspace's files when the work began, when it is a git repository. */
  readonly base?: string;
}

export type RevisionRerun = 'target-and-dependents';

export interface RevisionRequest {
  target?: string;
  reason: string;
  findings?: FeedbackFinding[];
  rerun?: RevisionRerun;
  source?: string;
  decision?: FeedbackDecision;
  /** `true` when no decision decides this revision: it always goes back to its target, within the budget. */
  skipDecision?: true;
  /**
   * On a send-back a failed check made: the check's command line. The
   * writer may answer it with no change and its evidence that the change
   * does not cause the failure; that check then runs again on the same tree.
   */
  check?: string;
}

/**
 * What a reviewer on a panel with a send-back `target` reads beyond its own
 * prompt: the round, and from round 2 its own findings from the last round
 * it answered and the diff of the worktree since that round. With a `base`,
 * an agent job then appends the change itself, sized to its engine's input
 * limit.
 */
export interface ReviewInput {
  /** What the change is measured against; without one the reviewer reads no change from the runtime. */
  readonly base?: string;
  /** This review round, from 1. */
  readonly round: number;
  /** The last round this reviewer answered, when there is one. */
  readonly previous?: {
    readonly round: number;
    /** Its findings from that round still open: the decision skipped none of them. */
    readonly findings: readonly FeedbackFinding[];
    /** The diff of the worktree since that round; `undefined` when git could not compute it. */
    readonly diff: string | undefined;
  };
}

/** A proof the proof check accepted, kept until the files it covers change. */
export interface AcceptedProof {
  /** The brief item it answers, quoted. */
  readonly item: string;
  /** The worktree tree it was accepted on. */
  readonly tree: string;
  /** The files the proof exercises. Empty means the whole change. */
  readonly files: readonly string[];
}

/** What a run read from the record of an earlier run on the same work (`run`'s `carryFrom`). */
export interface CarriedWork {
  /** The record it was read from. */
  readonly record: string;
  /** The last finished review's findings that were never resolved. */
  readonly openFindings: readonly FeedbackFinding[];
  /** Every proof the earlier run's proof check accepted. */
  readonly acceptedProofs: readonly AcceptedProof[];
  /** How the earlier run ended: the step that stopped it, its status and why. */
  readonly ended?: { readonly node?: string; readonly status: OutcomeStatus; readonly reason: string };
}

export interface GraphPosition {
  dag: string;
  node: string;
  /** Which run of this node the DAG is executing, starting at 1. */
  attempt?: number;
  path: readonly string[];
  needs: readonly string[];
  dependents: readonly string[];
  /** One sentence describing what this node does, when declared. */
  desc?: string;
  /** The written acceptance criterion for this node, when declared. */
  gate?: string;
}

/**
 * Threaded into every `Job`. Carries the engine, the abort signal, the event
 * sink, a mutable scratchpad shared across the run, the workspace the work
 * happens in, and the position in the loop tree (used by hosts and stats).
 */
export interface JobContext {
  /** Default engine for this run, when the host supplied one. */
  readonly engine?: Engine;
  /**
   * Resolve an engine for a step. A name comes only from the host-supplied
   * map; a ready-made `Engine` passes through; no argument uses the run default.
   */
  resolveEngine(ref?: EngineRef): Engine;
  readonly signal: AbortSignal;
  /** Stable id for this run when one was assigned by the runner. */
  readonly runId?: string;
  /**
   * The run's own files: its record, the records kept beside it and its
   * check output. Leave them out of any snapshot of the workspace, so they
   * never read as a change.
   */
  readonly fingerprintExcludePaths?: string[];
  emit(event: LoopEvent): void;
  /** Immutable run brief shared by every job in this run. */
  readonly params: RunBrief;
  /** Shared mutable state for the whole run (e.g. accumulating notes). */
  readonly state: Record<string, unknown>;
  /** Memory available to jobs in this run, when the caller supplied it. */
  readonly memory?: Memory;
  /**
   * Remembered candidate unavailability for this run, when the host supplied
   * a store. A step whose seat names `candidates` reads it before trying
   * them and writes it only for a billing or quota failure with a proven
   * reset. A step with one seat never touches it.
   */
  readonly availability?: AvailabilityStore;
  /**
   * The run's callbacks client: where a step posts a question for a person or
   * an outside router, and where the answer is found again on a resume. Every
   * run has one, a fresh in-memory client by default; pass `callbacks` to
   * `run` to keep questions across runs.
   */
  readonly callbacks?: RunCallbacks;
  /** @internal Save enclosing work before a deliberate interactive pause, or
   * as a loop's rounds advance (`progress`). */
  readonly interactionCheckpoint?: (progress?: boolean) => void;
  /** Wait for an outside answer, or return paused (the default). */
  readonly onCallback?: 'wait' | 'exit';
  /** Where this job's code lives — the working dir and branch (the substrate). */
  readonly workspace: Workspace;
  /** The record this run writes, when it writes one. */
  readonly recordPath?: string;
  /**
   * What an earlier run on the same work left: its open findings and
   * accepted proofs. Set when `run` was given `carryFrom`.
   */
  readonly carried?: CarriedWork;
  /** Set for a reviewer on a panel with a send-back target: see `ReviewInput`. */
  readonly reviewInput?: ReviewInput;
  /** The running environment for this workspace, when one is up (gate target). */
  readonly environment?: EnvHandle;
  /**
   * Env vars pinned for this scope and everything beneath it — gate commands,
   * decision calls, and the subprocesses agent leaves spawn. Layered over
   * `ctx.environment?.env`; set via `withEnv()`.
   */
  readonly envOverlay?: Record<string, string>;
  /** 1-based iteration index within the enclosing loop; 0 outside a loop. */
  readonly iteration: number;
  /** Nesting depth (root steps are 0). */
  readonly depth: number;
  /** Loop/step names from the root down to here. */
  readonly path: readonly string[];
  /** The current DAG node position, when this job is running inside a dag node. */
  readonly graph?: GraphPosition;
  /** @internal The current DAG node's acceptance criterion, only for its reviewer. */
  readonly reviewerGate?: string | null;
  /** @internal The nearest DAG node's acceptance criterion across nested jobs. */
  readonly stageGate?: string | null;
  /**
   * Timeout inherited by jobs in this scope. A node can set it once and agent
   * leaves beneath it receive the same cap unless they override it directly.
   */
  readonly timeoutMs?: number;
  /** Extra hard-timeout window after `timeoutMs` for accepting a completed turn. */
  readonly timeoutGraceMs?: number;
  /** Memory cap, in bytes, inherited by an agent job that sets none of its own. */
  readonly maxMemoryBytes?: number;
  /** Output cap, in bytes, inherited by an agent job that sets none of its own. */
  readonly maxOutputBytes?: number;
  /**
   * Inside a `dag` node: the outcomes of the nodes this node `needs`, by the
   * same names its config uses (`needs: ['test']` gives `ctx.needs.test`). A
   * branch's `when` reads the deciding node's outcome here, so a command can
   * choose the path the graph takes next with no agent deciding. Undefined
   * outside a dag node.
   */
  readonly needs?: Readonly<Record<string, Outcome>>;
  /** The previous body outcome in the enclosing loop (used by `review`/gates). */
  readonly lastOutcome?: Outcome;
  /** The most recent failed-review outcome, so a restart can act on it. */
  readonly lastReview?: Outcome;
  /**
   * The findings a decision held back as minor in earlier rounds, with its
   * reasons. Set on
   * the review that sent the work back, and on every job inside it. An agent
   * job adds them to its prompt and asks the agent not to raise them again.
   */
  readonly skippedFindings?: readonly SkippedFinding[];
  /**
   * The previous iteration's explicit `until`-gate evaluation (met or not),
   * including its diagnostic `output`. Undefined when the loop has no explicit
   * `until`, on the first iteration, and outside loop jobs.
   */
  readonly lastGate?: ConditionResult;
  /** The run's token budget, when one is set; engine call sites guard on it. */
  /** @internal */
  readonly budget?: Budget;
  /** How a loop reacts to a rate/quota/budget limit. Default `auto`. */
  readonly onLimit: LimitPolicy;
  /** Cap on an interruptible limit-wait under `auto`/`wait`. */
  readonly maxWaitMs: number;
  /** How many characters, counted as JSON, a decision reads. Default 50000. */
  readonly decisionContextLimit?: number;
  log(message: string, level?: LogLevel): void;
}

export interface NoProgressConfig {
  /** Consecutive no-progress iterations before the loop stalls out. Default 3. */
  window?: number;
  /** Confidence improvement required to count as progress. Default 0.02. */
  minConfidenceDelta?: number;
  /** Optional progress state outside the workspace. */
  signal?: (
    ctx: JobContext,
    last: Outcome | undefined,
  ) => string | number | undefined | Promise<string | number | undefined>;
  /** Read the workspace fingerprint each iteration. Default true. */
  workspace?: boolean;
  /** Fingerprint a failing deterministic gate's output. Default false. */
  gate?: boolean;
}

export type NoProgressInput = number | NoProgressConfig;

export interface StallReport {
  readonly window: number;
  readonly iterations: number[];
  readonly reason: string;
  readonly evidence: string[];
}

export type Job = (ctx: JobContext) => Promise<Outcome>;

/**
 * The introspectable shape of a `Job`, attached by the builders (`loop`, `dag`,
 * `agentJob`, ...) and read back by validation and description tools or any
 * agent that wants to inspect a loop without running it. Held in a side table
 * (see `core/describe.ts`), so the `Job` type stays a plain function. `kind`
 * names the builder; the rest is builder-specific (a loop carries its gate and
 * body, a dag carries its nodes).
 */
export interface JobMeta {
  kind: 'loop' | 'dag' | 'agent' | 'fn' | (string & {});
  name?: string;
  [key: string]: unknown;
}

export interface ConditionResult {
  met: boolean;
  /** 0..1 when an agent decided this; undefined for deterministic checks. */
  confidence?: number;
  reason: string;
  /**
   * Verbatim diagnostic output backing the verdict — the evidence, not the
   * one-line `reason` (a failing command's stdout/stderr, a decision's full
   * findings). Producers truncate and secret-scrub it. Flows into
   * `loop:condition` events and to the next loop body via `ctx.lastGate`.
   */
  output?: string;
  /** The command a command check ran and how it ended. */
  command?: CommandRun;
  /**
   * The commands the checks inside a combined check (`all`, `any`, `not`,
   * `quorum`, or an array) ran, in the order they ran. Absent when none ran.
   */
  commands?: readonly CommandRun[];
  /**
   * How a combined check (`all`, `any`, `not`, `quorum`, or an array)
   * requires each command it was built from, whether or not this
   * evaluation ran it: `all` stops at its first failure and `any` at its
   * first success. Absent when it holds no command.
   */
  requires?: CheckRequirement;
}

/**
 * How a check's result depends on the commands it was built from: one
 * command, or `all`, `any`, `not` or `quorum` of other parts. `other` is a
 * part with no command, such as a predicate.
 */
export type CheckRequirement =
  | { readonly command: string; readonly args: readonly string[] }
  | { readonly all: readonly CheckRequirement[] }
  | { readonly any: readonly CheckRequirement[] }
  | { readonly not: CheckRequirement }
  | { readonly quorum: number; readonly of: readonly CheckRequirement[] }
  | { readonly other: true };

/**
 * The single condition primitive. A question answered against the context and
 * the most recent body outcome. Both deterministic checks and agent validators
 * are this same type — `agentCheck(...)` simply returns one.
 */
export type Condition = (
  ctx: JobContext,
  last: Outcome | undefined,
) => Promise<ConditionResult>;

/** A bare deterministic predicate — accepted anywhere a `Condition` is. */
export type RawPredicate = (
  ctx: JobContext,
  last: Outcome | undefined,
) => boolean | Promise<boolean>;

/**
 * What a gate (`start`/`until`/`stopOn`) accepts: one item or many, freely
 * mixing deterministic predicates and agent conditions. Arrays are reduced to
 * the single `Condition` primitive by `toCondition` (default: all must hold;
 * wrap in `any(...)` for or-semantics).
 */
export type ConditionInput = Condition | RawPredicate | ConditionInput[];

export interface RetryPolicy {
  /** On a thrown error in the body: keep looping, or end the loop as failed. */
  onError: 'continue' | 'fail';
  /** Cap on consecutive errored iterations before forcing 'fail'. */
  maxConsecutive?: number;
  backoffMs?: number;
}

export interface LoopConfig {
  name: string;
  /** The work done each iteration. Pass another `loop(...)` to nest. */
  body: Job;
  /** Gate before iterating; one or many checks. Unmet => loop is `aborted`. */
  start?: ConditionInput;
  /** After each body run; one or many checks. Met => stop (then `review`). */
  until?: ConditionInput;
  /**
   * Evaluate the explicit `until` gate once at iteration 0, before the body.
   * A met gate completes immediately (after `review`, when configured); an
   * unmet verdict is exposed to the first body iteration as `ctx.lastGate`.
   * Requires `until`.
   */
  checkFirst?: boolean;
  /** Hard early-exit per iteration; one or many checks. Met => `aborted`. */
  stopOn?: ConditionInput;
  /**
   * Iteration cap. Reached without passing => `exhausted`, except that a
   * `review` that rejects the last round `max` allows ends the loop `fail`
   * with that review's findings.
   */
  max?: number;
  /**
   * The third hard stop, alongside `max` and `budget`: end the loop `exhausted`
   * when this many consecutive iterations make no observable progress — no
   * workspace state the run has not already visited, no custom `signal` value
   * not already seen, no gate confidence beating its previous best. A bare
   * number is the window (`3` ⇒ three flat iterations); pass a `NoProgressConfig`
   * for the full knobs. Off by default: a polling loop legitimately makes no
   * progress until the outside world changes, so this is opt-in like `commit`.
   * The stalled outcome carries the evidence as `Outcome.stall`.
   */
  noProgress?: NoProgressInput;
  /**
   * Runs when `until` is met. If it returns `pass`, the loop completes.
   * Any other status re-enters the loop while rounds remain — this is the
   * "review fails, run the main loop again" behaviour, and `review` may itself
   * be a `loop(...)`. A review that rejects the last round `max` allows ends
   * the loop `fail` with its findings. The failed review outcome is exposed to
   * the next iteration as `ctx.lastReview`.
   */
  review?: Job;
  /**
   * Cap on consecutive failed reviews before giving up with `exhausted`.
   * Bounds the review-restart cycle independently of `max`; strongly advised
   * when `review` is set with no `max` (otherwise a worker/reviewer standoff
   * never terminates). Default: unbounded (relies on `max`).
   */
  maxReviewRestarts?: number;
  /** Delay between iterations (polling intervals). Interruptible by abort. */
  delayMs?: number;
  retry?: RetryPolicy;
  /** Side-effect hook after each iteration (logging, custom stats). */
  onIteration?: (outcome: Outcome, ctx: JobContext) => void | Promise<void>;
  /**
   * Post-action run exactly once when the loop ends, whatever the status
   * (Jenkins `post { always }`). For cleanup, notifications, final logging.
   */
  onComplete?: (outcome: Outcome, ctx: JobContext) => void | Promise<void>;
}

// ── DAG / stages ────────────────────────────────────────────────────────────
// A DAG of jobs is itself a `Job`, so it composes with `loop()` both ways: a
// node can be a loop, and a loop body can be a DAG. This is the "stages" layer,
// generalised — sequential stages, parallel stages, and arbitrary dependencies
// are all expressed as nodes + `needs`.

/**
 * One seat on a review panel: the seat itself — or one seat with its ordered
 * candidates — the name its verdicts carry, and the part of the work it
 * reads when the panel divides the work by scope. Candidates are one logical
 * reviewer tried in order, never extra reviewers or extra votes.
 */
export interface ReviewerSeat {
  readonly name: string;
  readonly seat: SeatChoice;
  readonly scope?: string;
}

/**
 * What `review()` takes. The node's checks run first each round, in order; a
 * red one sends the work straight back with no reviewers and no decision that
 * round. The goal check follows, then the reviewers as one panel, then the
 * decision between their verdict and the send-back.
 */
export interface ReviewConfig {
  /**
   * Commands run through `commandJob` as it ships: a string (no shell syntax)
   * or an argv array. A failed check sends the work back under `checkRounds`
   * and skips the reviewers for that round; no decision or vote waives it.
   */
  readonly checks?: readonly (string | readonly string[])[];
  /**
   * The job `goalCheck()` returns, run after the checks and before the
   * reviewers each round. An unmet requirement sends the work back with its
   * evidence, and no decision decides it.
   */
  readonly goal?: Job;
  /**
   * The panel that reviews the work each round. Every reviewer must be a
   * different model family than the node's agent and each other's, as the
   * panel rules require — every candidate a seat can resolve to counts.
   */
  readonly reviewers?: readonly (SeatChoice | ReviewerSeat)[];
  /**
   * How many reviewers must pass for a round to pass: `'all'` (the default)
   * or a count, as `reviewPanel`'s `pass`.
   */
  readonly pass?: 'all' | number;
  /**
   * As `reviewPanel`'s `synthesise`: this seat, or with `true` the first
   * reviewer's, merges the reviews into one before anything reads them.
   */
  readonly synthesise?: TeamSeat | true;
  /**
   * The value `decision()` returns: a seat asked about each round between the
   * review's verdict and the send-back. Its own `cap` bounds the rounds; with
   * none, the rounds end when the decision stops them or the review passes.
   */
  readonly decision?: Decision;
  /**
   * The most review send-backs after the first build when there is no
   * decision: `rounds: N` allows N, so the review budget pays for at most N+1
   * builds. A red check or a missing file can add up to `checkRounds`
   * more. Use 'unbounded' when the review itself decides when to stop.
   * Required when `decision` is left out, and not allowed with one.
   */
  readonly rounds?: number | 'unbounded';
  /**
   * The most times a failed check sends the work back. Default 3. A red
   * check draws on this count, not on `rounds` or the decision's cap; an
   * unmet goal counts as a review round, the same round a send-back from
   * a standalone goal check counts as.
   */
  readonly checkRounds?: number;
  /**
   * The seat that repairs the work after a rejected round, on the kept
   * findings under the node's own `writes` scope. Default the node's `agent`.
   */
  readonly fixer?: TeamSeat;
}

/**
 * The value `review()` returns: what a `dag()` node's `refine` holds — the
 * checks, goal check, reviewers, decision and round limits of the refinement the
 * node owns, including the send-backs later nodes may declare to it.
 */
export interface Review {
  readonly kind: 'review';
  readonly checks: readonly (string | readonly string[])[];
  readonly goal?: Job;
  readonly reviewers?: readonly ReviewerSeat[];
  readonly pass: 'all' | number;
  readonly synthesise?: TeamSeat | true;
  readonly decision?: Decision;
  readonly rounds?: number | 'unbounded';
  readonly checkRounds: number;
  readonly fixer?: TeamSeat;
}

export interface DagNode {
  /**
   * What the node runs: `agent` for a seat that does the work, `job` for a
   * node that runs code (`commandJob`, `fnJob`, a nested `dag()`). A node
   * takes one or the other, never both and never neither.
   */
  job?: Job;
  /**
   * The seat that does the work, compiled to an `agentJob` whose prompt is
   * assembled from the graph's brief and the node's `desc` and `gate`, with
   * the findings the kept send-backs carry. `{ seat, candidates }` names the
   * seat's ordered alternatives: a billing or quota failure on one runs the
   * next in the same step. `writes` scopes what it may write; left out, the
   * agent reads but does not write.
   */
  agent?: SeatChoice;
  /**
   * What the agent may write: `'workspace'` for the whole run workspace, or a
   * list of files it owns. A declaration, not a sandbox: it feeds the
   * unchanged-work check and tells the reviewers what to read.
   */
  writes?: 'workspace' | string | readonly string[];
  /**
   * The refinement the node owns, built by `review()`: its own checks, goal
   * check and reviewers each round, and the policy — `rounds` or `decision` —
   * that also governs the send-backs later nodes declare to it.
   */
  refine?: Review;
  /**
   * Names of nodes that must finish before this one runs; a required producer
   * must pass, a failed optional producer does not block.
   */
  needs?: string | string[];
  /** One sentence describing what this node does. */
  desc?: string;
  /** The written acceptance criterion for this node. */
  gate?: string;
  /** Gate (one or many) — when unmet the node is skipped, not failed. */
  when?: ConditionInput;
  /** A failure here does not fail the DAG, and does not block dependents. */
  optional?: boolean;
  /**
   * Run this node in its own git worktree on a fork branch (branches-as-teams).
   * Concurrent writers then never collide on files or the index, and the node's
   * committed work lands back into the parent branch on pass. Defaults to the
   * DAG's `isolation`. Opt-in: forking a worktree has a real setup cost, and a
   * read-only node never needs it.
   */
  isolate?: boolean;
  /**
   * Timeout inherited by this node's subtree. Agent leaves and agent judges use
   * it unless they set their own timeout.
   */
  timeoutMs?: number;
  /** Extra hard-timeout window after `timeoutMs` for completed-but-late leaves. */
  timeoutGraceMs?: number;
  /** Memory cap, in bytes, for an agent job in this node that sets none of its own. */
  maxMemoryBytes?: number;
  /** Output cap, in bytes, for an agent job in this node that sets none of its own. */
  maxOutputBytes?: number;
  /**
   * The nodes this node may send work back to, declared when the graph is
   * built; each must be one of the nodes it depends on, and each must declare
   * `refine`, whose `rounds` or `decision` governs what it receives. A send-back
   * to a node not in this list fails this node with an error that names both.
   */
  sendsBackTo?: string | string[];
  /**
   * The file this node builds, relative to the workspace. A decision of work
   * sent back to this node reads it as it stands, and each earlier round it
   * was asked about records how many lines that round changed. A writer sent
   * back to this node that leaves its scope as it was returns the work
   * unchanged: that check reads `writes` when the node declares it, and this
   * file only when `writes` is left out. Nothing checks that the node writes
   * it, but a resume runs a finished node again when the file is missing,
   * and asks a person first when the node is not `retrySafe`.
   */
  file?: string;
  /** An interrupted attempt may run again on resume without a person's reconciliation. */
  retrySafe?: boolean;
}

/**
 * One question put to a decision, in the decision engine's own shape: `noul` asks
 * for a probability, `choice` asks for one of the named criteria, `score`
 * asks for a 0..1 rating per named criterion. `instructions` is what the
 * decision reads; `criteria` are the standards it answers against.
 */
export type DecisionQuestion =
  | { readonly type: 'noul'; readonly instructions: string; readonly criteria: { readonly true: string; readonly false: string } }
  | { readonly type: 'choice'; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: 'score'; readonly instructions: string; readonly criteria: readonly string[] };

export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

/** One answer, in whichever of these fields its question type fills. */
export interface DecisionAnswer {
  readonly noul?: number;
  readonly probability?: number;
  readonly choice?: string;
  /** The rating a `score` question's engine reports, when it reports one number. */
  readonly score?: number;
  readonly probabilities?: Readonly<Record<string, number>> | readonly { readonly label: string; readonly probability: number }[];
  /**
   * How sure the engine is in this answer, in [0,1]. The runtime gates
   * every action on it; an answer that carries none reads as uncertain.
   */
  readonly confidence?: number;
  /** A one-line reason, when the decision gives one with its answer. */
  readonly reason?: string;
}

/**
 * A decision, in place of a plain round count, on a `workflow()` stage's
 * `refine` or inside a `dag()` node's `review()`: a seat that answers typed
 * questions about the work and the rounds so far, between a review's
 * verdict and the send-back. With no `cap`, the rounds end when the decision
 * stops them or the review passes. A `cap` is an optional backstop:
 * `cap: N` allows at most N refinements after the first build, and the
 * decision's answer about the review of the last build decides the outcome.
 * Built with `decision()`, never by hand.
 */
export interface Decision {
  readonly kind: 'decision';
  readonly seat: TeamSeat;
  readonly cap?: number;
  readonly questions: DecisionQuestions;
  /**
   * Ask the decision to score each finding from cosmetic to blocking, and send
   * the builder only a finding scored impactful or blocking whose answer
   * clears the send-back bar for its level. True by default; false by
   * default for a caller's own question set, which then routes on the
   * whole round.
   */
  readonly perFinding: boolean;
  readonly interaction?: InteractionBinding;
}

export interface DagConfig {
  name: string;
  /** Node name → a `DagNode`, or a bare `Job` (shorthand for no deps/gates). */
  nodes: Record<string, DagNode | Job>;
  /** Max nodes running at once. Default: 4. */
  concurrency?: number;
  /** When a required node fails, abort the rest. Default: true. */
  stopOnError?: boolean;
  /**
   * Default isolation for nodes that do not set `isolate`. `'worktree'` runs each
   * such node in its own worktree + fork branch, landed back on pass. Off by
   * default — the shared workspace.
   */
  isolation?: 'worktree';
  /**
   * Give each ISOLATED node its own environment, brought up when its worktree
   * forks and torn down when it joins — so every branch-team gets its own stage,
   * named by the provider from the workspace branch. Requires isolation; a
   * non-isolated node shares the workspace and gets no per-team env.
   */
  environment?: Environment;
  /**
   * What to do when an isolated node's land-back conflicts. `'fail'` (default)
   * fails the node. `'synthesize'` runs `mergeSynthesis`: an agent resolves the
   * conflict and writes a synthesised merge body.
   */
  onConflict?: 'fail' | 'synthesize';
  /** What the work is for, in a sentence or two. A node's `refine` decision reads it. */
  useCase?: string;
  /** The brief or ticket text the work answers. A node's `refine` decision reads it. */
  brief?: string;
  /**
   * Ask a run of this graph to commit its work when it passes, with the
   * message the node `from` wrote: the last fenced block marked `commit` in
   * its output. `run`'s own `commit` option says the same and wins.
   */
  commit?: { readonly from: string };
}

/** Per-node disposition within a DAG run. */
export type NodePhase = 'start' | 'skip' | 'done';

export type ProofKind = 'html' | 'image' | 'markdown' | 'table' | 'json';

export interface ProofArtifact {
  kind: ProofKind;
  title?: string;
  description?: string;
  mediaType?: string;
  meta?: Record<string, string | number | boolean | null>;
  path?: string;
  data?: JsonValue;
}

export interface ProofRecord {
  name: string;
  path: string[];
  artifact: ProofArtifact;
}

/** The token totals a run reports. */
export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheReadInputTokens?: number;
  /** Calls that reported no usage, so a total can say what it is missing. */
  readonly unmeasuredCalls?: number;
}

/** The dollars a set of engine calls cost, summed from each call's `cost`. */
export interface CostTotals {
  /** Every reported and estimated figure added up. */
  readonly usd: number;
  /** The part of `usd` the engines reported. */
  readonly reportedUsd: number;
  /** The part of `usd` estimated from the price table. */
  readonly estimatedUsd: number;
  /** Calls with no figure, which `usd` leaves out. */
  readonly unknownCalls: number;
  /** The models of those calls, each named once. */
  readonly unknownModels: readonly string[];
}

/** One file a round changed, in lines added and removed. */
export interface RoundFileChange {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
}

// ── Events ──────────────────────────────────────────────────────────────────
// One discriminated union drives streaming, recorders, and the stats collector.
// Every event carries the loop `path` so consumers can
// place it in the tree.

export type ConditionKind = 'start' | 'until' | 'stopOn';

export type LoopEvent =
  | {
      kind: 'run:start';
      ts: number;
      path: [];
      runId?: string;
      recordPath?: string;
      /** 1 for a fresh record, one more on each resume of it. Set when the run writes a record. */
      session?: number;
      /** The workflow file the run named as its `source`, with its SHA-256. */
      source?: { readonly path: string; readonly sha256: string };
    }
  | {
      kind: 'run:end';
      ts: number;
      path: [];
      outcome: Outcome;
      usage: UsageTotals;
      /** The dollars the run's engine calls cost, in this session and every earlier session of the record. */
      cost?: CostTotals;
      /** The tokens of the run's engine calls, in this session and every earlier session of the record. `usage` counts this session only. */
      totalUsage?: UsageTotals;
      runId?: string;
      recordPath?: string;
    }
  | {
      /** The process got SIGINT or SIGTERM while the run was going. */
      kind: 'run:abort';
      ts: number;
      path: [];
      signal: 'SIGINT' | 'SIGTERM';
    }
  /** The run is still going; written at the run's `heartbeatMs` interval. */
  | { kind: 'heartbeat'; ts: number; path: [] }
  | {
      kind: 'workflow:start';
      ts: number;
      path: string[];
      identity: string;
      workspace: string;
      recordId: string;
      /**
       * The round of each loop or step on this path that ran past round 1,
       * by its position in the path. A resume reads the record by path and
       * rounds, so the same step in two rounds has two records. Absent when
       * every one ran in round 1.
       */
      rounds?: Record<string, number>;
    }
  | {
      kind: 'loop:start';
      ts: number;
      path: string[];
      depth: number;
      max?: number;
    }
  | { kind: 'loop:iteration'; ts: number; path: string[]; iteration: number }
  | {
      kind: 'loop:condition';
      ts: number;
      path: string[];
      which: ConditionKind;
      /** The enclosing loop iteration; 0 for start and check-first gates. */
      iteration?: number;
      result: ConditionResult;
    }
  | {
      /** A Condition executed outside loop start/stop/until control flow. */
      kind: 'condition:result';
      ts: number;
      path: string[];
      label: string;
      iteration: number;
      result: ConditionResult;
    }
  | {
      kind: 'loop:review';
      ts: number;
      path: string[];
      outcome: Outcome;
      /** The tokens of this round's engine calls: the build and its review. */
      usage?: UsageTotals;
      /** The dollars of this round's engine calls. */
      cost?: CostTotals;
      /**
       * Whether the loop will re-enter to act on a failing review (the review's
       * revision was accepted), vs give up because it exhausted its iterations or
       * `maxReviewRestarts`. Mirrors `dag:kickback`'s `accepted`. Only meaningful
       * for a non-pass review; a downstream consumer that omits it (e.g. a test
       * fixture) is treated as accepted.
       */
      accepted?: boolean;
    }
  | {
      kind: 'loop:end';
      ts: number;
      path: string[];
      outcome: Outcome;
      iterations: number;
    }
  | {
      // The noProgress detector tripped: `window` consecutive iterations reached
      // no state the run had not already seen. The loop ends `exhausted` with
      // the same report on `Outcome.stall`.
      kind: 'loop:stall';
      ts: number;
      path: string[];
      iteration: number;
      report: StallReport;
    }
  | {
      // A limit was hit and the policy is waiting out its reset before retrying.
      kind: 'limit:wait';
      ts: number;
      path: string[];
      code: string;
      waitMs: number;
      /** Wall-clock epoch ms the wait ends at (ts + waitMs). */
      resumeAt: number;
    }
  | {
      // A limit stopped the run.
      kind: 'limit:pause';
      ts: number;
      path: string[];
      code: string;
      reason: string;
    }
  | {
      kind: 'dag:start';
      ts: number;
      path: string[];
      depth: number;
      nodes: string[];
      /**
       * The nodes whose rounds a decision decides: a node with its own decision, and
       * each target of a send-back with a decision. Present when there is one,
       * whether or not any decision is asked in the run.
       */
      decisionNodes?: string[];
    }
  | {
      kind: 'dag:node';
      ts: number;
      path: string[];
      node: string;
      phase: NodePhase;
      /** The node dependencies, normalised to an array when present. */
      needs?: string[];
      /** The node's declared purpose, when present. */
      desc?: string;
      /** The node's declared acceptance criterion, when present. */
      gate?: string;
      /**
       * What the node produced, on a done or a skip. One attempt can emit this
       * twice: a gate waiting for a person records its pause before it waits, so
       * a live consumer sees a paused outcome and then, if an answer arrives, the
       * answered one. A record keeps the latest outcome emitted for the node, so
       * when a waiting run is killed the stored outcome is the pause itself,
       * which is what lets a resumed run return that same still-pending question
       * rather than treating the stage as interrupted and asking a person to
       * reconcile it.
       */
      outcome?: Outcome;
      /** Soft timeout in force for this node, when one is configured. */
      timeoutMs?: number;
      /**
       * Which run of this node this is: 1 on the first pass, incremented each time
       * a kickback re-runs it. Lets a records consumer tell a re-run's completion
       * from the original and correlate it with the revision that caused it.
       */
      attempt?: number;
      /**
       * The round of each loop or step on `path` followed by `node` that ran
       * past round 1, by its position there; the node's own position holds
       * its attempt. A resume reads the record by path and rounds, so the
       * same step in two rounds has two records. Absent when every one ran
       * in round 1.
       */
      rounds?: Record<string, number>;
      /**
       * The files the node declares it wrote, on a done that passed. A resume
       * checks they are still in the workspace before it reuses the node.
       * Absent when the node declares none.
       */
      wrote?: string[];
      /** On a done after a start: the time from that start to the attempt's first done. */
      durationMs?: number;
      /** On a done after a start: the tokens of the node's engine calls in this attempt. */
      usage?: UsageTotals;
      /** On a done after a start: the dollars of the node's engine calls in this attempt. */
      cost?: CostTotals;
    }
  | { kind: 'dag:end'; ts: number; path: string[]; outcome: Outcome }
  /** The run's monitor page is up at `url`; emitted once, before the job starts. */
  | { kind: 'monitor'; ts: number; path: string[]; url: string }
  | {
      // A node sent work back to an earlier node. `accepted` distinguishes a
      // honoured kickback (the subgraph re-runs) from a rejected one (non-ancestor,
      // disallowed target, or budget exhausted — `note` says which).
      kind: 'dag:kickback';
      ts: number;
      path: string[];
      from: string;
      to: string;
      reason: string;
      accepted: boolean;
      /** The one-based request count for this target in this DAG run. */
      count: number;
      /** The configured limit for this target, including the numeric form. Absent for a decision with no cap. */
      limit?: number;
      note?: string;
    }
  | {
      kind: 'job:start';
      ts: number;
      path: string[];
      label: string;
      /** Soft timeout in force for this job, when one is configured. */
      timeoutMs?: number;
    }
  | {
      kind: 'advisor:consult';
      ts: number;
      path: string[];
      label: string;
      call: number;
      question: string;
      reply: string;
      model?: string;
    }
  | {
      kind: 'proof';
      ts: number;
      path: string[];
      name: string;
      artifact: ProofArtifact;
    }
  | {
      kind: 'job:end';
      ts: number;
      path: string[];
      label: string;
      outcome: Outcome;
      /** The time since the matching `job:start`. */
      durationMs?: number;
      /**
       * On an `approval` step: the question it put to a person, or found
       * already answered. Two steps that ask the same question about the same
       * input share one request, and each names it here under its own path.
       */
      asked?: { requestId: string; gateId: string; question: string };
    }
  | { kind: 'engine:text'; ts: number; path: string[]; delta: string }
  | { kind: 'engine:thinking'; ts: number; path: string[]; delta: string }
  | {
      kind: 'engine:tool';
      ts: number;
      path: string[];
      name: string;
      phase: 'use' | 'result';
      /** The file, command, URL or pattern the tool acted on, when known. */
      target?: string;
    }
  | {
      /** A seat's candidates moved the step to another model, or remembered
       * unavailability skipped one without a call: what the step asked for,
       * what it selected, and why. Absent `selected` means no candidate
       * could run. The model that actually answered is on `engine:usage`,
       * never here. */
      kind: 'seat:route';
      ts: number;
      path: string[];
      /** The candidate that failed or was skipped. */
      requested: SeatRouteTarget;
      /** The next candidate that runs, when one can. */
      selected?: SeatRouteTarget;
      /** Why the requested candidate did not run. */
      failure: EngineFailureKind;
      /** The known reset the failure or the memory entry gave, epoch ms. */
      reset?: number;
      /** The skip came from remembered unavailability, not a fresh failure. */
      remembered?: true;
      /** What went wrong, in words: a stall, a timeout, a moved CLI version, a login error. */
      reason?: string;
    }
  | {
      kind: 'engine:usage';
      ts: number;
      path: string[];
      model: string;
      usage: UsageReceipt;
      /** What the call cost: the engine's figure, an estimate from the price table, or unknown. */
      cost?: CostReceipt;
      /** How the call was paid for. */
      billing?: Billing;
      /** The call failed. The run's token budget counts its tokens when it reported them. */
      failed?: true;
      role?: 'writer' | 'reviewer';
      stage?: string;
      /**
       * The round of each loop or step on this path that ran past round 1,
       * by its position in the path. A resume reads the record by path and
       * rounds, so the same step in two rounds has two records. Absent when
       * every one ran in round 1.
       */
      rounds?: Record<string, number>;
    }
  | {
      // A decision's answer, between a review's verdict and the send-back: what
      // it answered and which way the runtime went. Emitted whether the
      // answer sends the work back or lets it stand.
      kind: 'refine:decision';
      ts: number;
      path: string[];
      // The node or stage the decision decides about: the one a send-back
      // would rebuild.
      target: string;
      // The round whose review the decision read; round 1 is the first build.
      round: number;
      answers: Readonly<Record<string, DecisionAnswer>>;
      reason: string;
      // `again` sends the work back for another round; `stop` ends the
      // rounds. A round the spent cap grants for a falling acted-on count
      // routes `again` too.
      route: 'again' | 'stop';
      // The answer that decided the route: the chosen reason
      // (`stop_reason: continue`), the probability answer it fell back to
      // (`worth_another_round: 0.49`), or `no clear answer`.
      rule: string;
      // The status a stop gives the node: `pass` when the work stands,
      // `fail` when the review's failure stands. Absent on `again`, and on
      // `stop_reason: product_decision`, which asks a person. Their answer
      // goes to the builder, and the decision is asked again once that round
      // is reviewed. After the last round a cap allows, a change the
      // person asks for on an answered product decision buys exactly one
      // more round, marked `productDecision`; an answer that sends
      // nothing back lets the work stand.
      // `paused` ends the decision step with a failure (`failure` keeps the
      // original error): a decision call that did not pass, a reply that did
      // not parse, or a reply that left an asked question without a usable
      // answer — never empty answers routed as `no clear answer`.
      status?: 'pass' | 'fail' | 'paused';
      // When the decision stage checks each finding: every finding of the round, by
      // its id, with `act` (scored impactful or blocking at a confidence its
      // level's bar clears, or under the hand-off floor while another
      // finding was already going back — sent back to the builder) or
      // `hold` (stays with the decision), the level and confidence its answer
      // carried, and why. A saved event can still hold `pending` (its
      // answer sat under the hand-off floor, so a person was asked): the
      // person's call settles it, and an unnamed one is held.
      findings?: readonly { readonly id: string; readonly decision: 'act' | 'hold' | 'pending'; readonly level?: FindingLevel; readonly confidence?: number; readonly reason: string }[];
      // The findings of this round that did not go back to the builder,
      // collected for a person to read before the work lands, each with
      // its reviewer, severity and evidence.
      minorFindings?: readonly FeedbackFinding[];
      // The findings still open when the decision lets the work stand after
      // the last review its cap allows.
      openFindings?: readonly FeedbackFinding[];
      // How many characters the decision read, and what the size limit cut,
      // when it cut anything.
      packet?: { readonly size: number; readonly cut?: readonly string[] };
      // The model identity the decision's engine result reported. Its
      // `modelSource` says whether the engine named the model that answered
      // (`reported`) or the record keeps the requested id (`requested`).
      effective?: EngineSelectionRecord;
      // The error a stopped decision step kept: the engine failure's own code
      // and message, or the validation error for a bad reply.
      failure?: { readonly code: LoopErrorCode; readonly message: string };
    }
  | {
      // What the decision was sent, recorded before its engine call: the
      // bounded packet, the complete question set (round questions plus the
      // generated per-finding ones), the question-set identity and the
      // decision seat's declared model identity. Secret shapes and injected env
      // values in the packet and questions are kept as `[redacted]`; the
      // decision itself reads them in full. A call that fails still leaves the
      // request.
      kind: 'refine:decision-request';
      ts: number;
      path: string[];
      target: string;
      round: number;
      // The digest of the question set the decision was sent plus the options
      // that shape the decision (`cap`, `perFinding`): two asks that put
      // the same questions under the same rules share it, whatever brief
      // or round they came from.
      identity: string;
      // The bounded packet, as sent, with secrets redacted.
      packet: DecisionPacket;
      // The complete expanded question set, with secrets redacted.
      questions: DecisionQuestions;
      // The decision seat's declared model identity.
      seat: ExecutionTarget;
    }
  | {
      // A review panel's synthesis: each finding after the merge and the
      // cross-review round, including the ones the votes dropped.
      kind: 'review:synthesis';
      ts: number;
      path: string[];
      label: string;
      entries: PanelSynthesisEntry[];
      /** The merger failed or sent no readable reply, so no findings were merged. */
      mergeFailed?: true;
      /** Reviewers asked to vote that failed or sent no readable reply. A finding shown to one of them is never dropped by the others' votes. */
      noVotesFrom?: string[];
    }
  | {
      // What one build round changed in a git workspace: after each build
      // round of a `workflow()` refine loop (`round` is the loop's
      // iteration), and after each node run a `dag()` kickback causes
      // (`node` is set, and `round` is the node's attempt).
      kind: 'round:change';
      ts: number;
      path: string[];
      node?: string;
      round: number;
      /** Each file that changed since the round began. A binary file counts 0 lines. */
      files: readonly RoundFileChange[];
      added: number;
      removed: number;
      /** The ids of the findings the round was sent back to answer, in the round that raised them. */
      findings: readonly string[];
    }
  | {
      // A goal check's verdict on each requirement of the brief, one event
      // per round. Any `unmet` requirement sends the round back before the
      // reviews run.
      kind: 'goal:check';
      ts: number;
      path: string[];
      label: string;
      round: number;
      requirements: readonly GoalRequirement[];
    }
  | {
      kind: 'interaction:checkpoint';
      ts: number;
      path: string[];
      identity: string;
      workspace: string;
      data: import('../graph/value.js').JsonObject | null;
      /**
       * Set when the data is a graph's rounds so far, saved as they advance,
       * and not a step waiting on a person. A resume does not run the steps
       * around it again without asking.
       */
      progress?: true;
      /**
       * The round of each loop or step on this path that ran past round 1,
       * by its position in the path. A resume reads the record by path and
       * rounds, so the same step in two rounds has two records. Absent when
       * every one ran in round 1.
       */
      rounds?: Record<string, number>;
    }
  | {
      kind: 'log';
      ts: number;
      path: string[];
      level: LogLevel;
      message: string;
    }
  | {
      kind: 'error';
      ts: number;
      path: string[];
      message: string;
      code: string;
    };

export type LoopEventKind = LoopEvent['kind'];
