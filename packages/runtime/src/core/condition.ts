/**
 * Conditions answer a yes/no question against the run context and the latest
 * body outcome. They power a loop's `start`, `until`, and `stopOn` gates.
 *
 * Two flavours, same type:
 *   - deterministic (`predicate`, `bodyPassed`, `maxConfidence`)
 *   - agent-validated (`agentCheck`): a model returns a verdict + confidence,
 *     and the gate opens only above a threshold.
 *
 * `gateJob` lifts any Condition into a `Job`, so a reviewer can be expressed
 * as a condition and still slot into `loop({ review })`.
 */

import type {
  CheckRequirement,
  CommandRun,
  Condition,
  ConditionInput,
  ConditionResult,
  Outcome,
  RawPredicate,
  Job,
  JobContext,
} from './types.js';
import type { EngineRef } from '../engines/engine.js';
import { isInfrastructureError, LoopError } from './errors.js';
import { resolveEnv } from './env-overlay.js';
import { jobMeta, setLabel, setMeta } from './describe.js';
import { assertBudget } from './budget.js';
import { resolveSystem, type AgentDef } from './agent.js';
import { truncate } from './text.js';
import { redactSecrets, redactEnvValues, scrubCapture } from './redact.js';
import {
  attemptRequestMeta,
  logEngineTransportFailure,
} from './engine-meta.js';
import { requireFinalResultText } from '../runtime/result-parts.js';
import { processText, runRuntimeProcess } from './process.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import { checkOutputDir, checkOutputExcerpt } from './check-output.js';

/**
 * Coerce any `ConditionInput` — a `Condition`, a bare predicate, or an array
 * mixing both — into the single `Condition` primitive. This is what lets
 * `until`/`start`/`stopOn` accept one or many items of either flavour.
 *
 * Arrays default to `all` (every item must hold); pass `'any'` for or-semantics.
 */
export function toCondition(
  input: ConditionInput,
  combine: 'all' | 'any' = 'all',
): Condition {
  if (Array.isArray(input)) {
    const conds = input.map((i) => toCondition(i, combine));
    return combine === 'any' ? any(...conds) : all(...conds);
  }
  return coerceOne(input);
}

type ConditionPreparation = (
  ctx: JobContext,
) => Condition | Promise<Condition>;

const conditionPreparations = new WeakMap<Function, ConditionPreparation>();

// How a check requires the commands it was built from, so a combined check
// can say how it requires every command it holds, also the ones a round
// does not reach.
const REQUIRES = new WeakMap<Function, CheckRequirement>();

function requiring<T extends Function>(condition: T, requirement: CheckRequirement | undefined): T {
  if (requirement !== undefined) REQUIRES.set(condition, requirement);
  return condition;
}

/** Internal lifecycle hook for conditions that need state from loop entry. */
export function withConditionPreparation(
  condition: Condition,
  prepare: ConditionPreparation,
): Condition {
  conditionPreparations.set(condition, prepare);
  return condition;
}

/** Prepare a condition tree once for one loop invocation. */
export async function prepareCondition(
  input: ConditionInput,
  ctx: JobContext,
  combine: 'all' | 'any' = 'all',
): Promise<Condition> {
  if (Array.isArray(input)) {
    const prepared = await Promise.all(
      input.map((item) => prepareCondition(item, ctx, combine)),
    );
    return combine === 'any' ? any(...prepared) : all(...prepared);
  }
  const prepare = conditionPreparations.get(input);
  return prepare ? prepare(ctx) : toCondition(input, combine);
}

/**
 * A single function input is ambiguous at the type level (a `Condition` and a
 * `RawPredicate` are both 2-arg functions), so we disambiguate at call time by
 * inspecting the return value: a boolean is a predicate, a `{met}` object is a
 * full condition result.
 */
function coerceOne(fn: Condition | RawPredicate): Condition {
  return requiring(async (ctx, last) => {
    const r = await (fn as (c: JobContext, l: Outcome | undefined) => unknown)(
      ctx,
      last,
    );
    if (typeof r === 'boolean') {
      return { met: r, reason: `predicate: ${r}` };
    }
    if (r && typeof r === 'object' && 'met' in r) {
      const res = r as { met: unknown };
      if (typeof res.met !== 'boolean') {
        throw new LoopError({
          code: 'VALIDATION',
          message: `condition returned a non-boolean "met": ${String(res.met)}`,
        });
      }
      return r as ConditionResult;
    }
    return { met: Boolean(r), reason: `coerced: ${String(r)}` };
  }, REQUIRES.get(fn));
}

/** Deterministic predicate over context + last outcome. */
export function predicate(
  fn: (
    ctx: JobContext,
    last: Outcome | undefined,
  ) => boolean | Promise<boolean>,
  reason = 'predicate',
): Condition {
  return async (ctx, last) => {
    const met = await fn(ctx, last);
    return { met, reason: met ? `${reason}: true` : `${reason}: false` };
  };
}

/** Met when the most recent body outcome passed. */
export function bodyPassed(): Condition {
  return async (_ctx, last) => ({
    met: last?.status === 'pass',
    confidence: last?.confidence,
    reason: `last body status = ${last?.status ?? 'none'}`,
  });
}

/** Met when the last outcome carries confidence at or above `threshold`. */
export function minConfidence(threshold: number): Condition {
  return async (_ctx, last) => {
    const c = last?.confidence ?? 0;
    return {
      met: c >= threshold,
      confidence: c,
      reason: `confidence ${c.toFixed(2)} ${c >= threshold ? '>=' : '<'} ${threshold}`,
    };
  };
}

interface CommandCheckOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  captureOutput?: boolean;
  outputLimit?: number;
}

/** One run of a command check: its result, and both streams whole and scrubbed. */
interface CommandCheckRun {
  readonly result: ConditionResult;
  readonly stdout?: string;
  readonly stderr?: string;
  /** On a failed run: the reason without the output, and the exit the excerpt names. */
  readonly failure?: { readonly reason: string; readonly exit: string };
}

async function runCommandCheck(
  ctx: JobContext,
  command: string,
  args: readonly string[],
  opts: CommandCheckOptions,
): Promise<CommandCheckRun> {
  const startedAt = Date.now();
  const ran = (exitCode: number | null, timedOut = false): CommandRun => ({
    command,
    args: [...args],
    exitCode,
    durationMs: Date.now() - startedAt,
    ...(timedOut ? { timedOut: true as const } : {}),
  });
  try {
    const env = resolveEnv(ctx, opts.env);
    const r = await runRuntimeProcess({
      executable: command,
      args: [...args],
      cwd: opts.cwd ?? ctx.workspace.dir,
      timeoutMs: opts.timeoutMs,
      signal: ctx.signal,
      env,
    });
    if (r.exitCode === 0 && !r.timedOut) {
      return { result: { met: true, reason: `\`${command}\` exited 0`, command: ran(0) } };
    }
    // Scrubbed (`scrubCapture`) because it flows into JSONL event records —
    // a failing command often echoes its config, and a pinned credential's
    // shape is unknowable to pattern scrubbing.
    const stdout = scrubCapture(processText(r.stdout), env);
    const stderr = scrubCapture(processText(r.stderr), env);
    const baseReason = r.timedOut
      ? `\`${command}\` timed out after ${opts.timeoutMs} ms`
      : `\`${command}\` exited ${r.exitCode ?? '?'}`;
    // The evidence behind the failure: the failing tests and the lines
    // that report the failure, then the end of stdout and of stderr, each
    // on its own, as much as `outputLimit` allows.
    const exit = String(r.exitCode ?? '(command did not run)');
    const output = checkOutputExcerpt({
      exit,
      stdout,
      stderr,
      ...(opts.outputLimit === undefined ? {} : { limit: opts.outputLimit }),
    });
    return {
      result: {
        met: false,
        reason: opts.captureOutput ? `${baseReason}\n\n${output}` : baseReason,
        output,
        command: ran(r.exitCode, r.timedOut),
      },
      stdout,
      stderr,
      failure: { reason: baseReason, exit },
    };
  } catch (e) {
    return {
      result: {
        met: false,
        reason: `\`${command}\` failed to run: ${e instanceof Error ? e.message : String(e)}`,
        command: ran(null),
      },
    };
  }
}

/**
 * Deterministic gate that runs a shell command and is met on exit code 0. This
 * is the deterministic convergence signal for coding loop jobs: pair it with an
 * `agentCheck` in an `until` array so the loop stops only when the tests ACTUALLY
 * pass AND a decision agrees the work matches intent, never on a model's self-report
 * alone.
 * Runs in `cwd` (default: the process working dir), inherits the run's abort
 * signal, and never throws (a spawn failure counts as "not met"). A command's
 * `timeoutMs` is explicit: node/agent turn timeouts do not become hard shell
 * kills for deterministic gates.
 * `opts.env` pins vars for this one gate command; it is the most specific
 * layer, over any `withEnv` overlay and the running environment's vars.
 * A failed command's `output` names the failing tests a test runner's output
 * names, quotes the lines that report the failure, then the end of stdout and
 * of stderr, each on its own: both whole, or as much as `opts.outputLimit`
 * characters allow. `opts.captureOutput` adds the same output to the reason.
 */
export function commandSucceeds(
  command: string,
  args: string[] = [],
  opts: CommandCheckOptions = {},
): Condition {
  return requiring(setLabel(async (ctx) => (await runCommandCheck(ctx, command, args, opts)).result,
    `${command}${args.length ? ` ${args.join(' ')}` : ''}`), { command, args: [...args] });
}

export const always: Condition = async () => ({ met: true, reason: 'always' });
export const never: Condition = async () => ({ met: false, reason: 'never' });

// ── Combinators ───────────────────────────────────────────────────────────

/** The commands the checks inside a combined check ran, in the order they ran. */
function commandsOf(results: readonly ConditionResult[]): { commands?: CommandRun[] } {
  const commands = results.flatMap((r) => r.commands ?? (r.command === undefined ? [] : [r.command]));
  return commands.length === 0 ? {} : { commands };
}

/** How a combined check requires its parts, when one of them holds a command. */
function combined(
  conds: readonly Condition[],
  make: (parts: CheckRequirement[]) => CheckRequirement,
): CheckRequirement | undefined {
  const parts = conds.map((c) => REQUIRES.get(c));
  return parts.some((part) => part !== undefined)
    ? make(parts.map((part) => part ?? { other: true }))
    : undefined;
}

/** The `requires` field of a combined check's result, when it holds a command. */
function requiresOf(condition: Condition): { requires?: CheckRequirement } {
  const requirement = REQUIRES.get(condition);
  return requirement === undefined ? {} : { requires: requirement };
}

/** Inverts a condition. The inner result's `output` is carried through unchanged. */
export function not(c: ConditionInput): Condition {
  const cond = toCondition(c);
  const condition: Condition = requiring(async (ctx, last) => {
    const r = await cond(ctx, last);
    return {
      met: !r.met,
      confidence: r.confidence,
      reason: `not(${r.reason})`,
      output: r.output,
      ...commandsOf([r]),
      ...requiresOf(condition),
    };
  }, combined([cond], ([part]) => ({ not: part! })));
  setMeta(condition, { kind: 'condition', name: 'not', inputs: [c] });
  return withConditionPreparation(condition, async (ctx) =>
    not(await prepareCondition(c, ctx)),
  );
}

/**
 * Met only when every input holds (short-circuits on the first failure).
 * On failure the FAILING item's `output` is carried; a success carries none.
 */
export function all(...inputs: ConditionInput[]): Condition {
  const conds = inputs.map((i) => toCondition(i));
  const condition: Condition = requiring(async (ctx, last) => {
    const results: ConditionResult[] = [];
    for (const c of conds) {
      const r = await c(ctx, last);
      results.push(r);
      if (!r.met)
        return {
          met: false,
          reason: `all -> failed: ${r.reason}`,
          output: r.output,
          ...commandsOf(results),
          ...requiresOf(condition),
        };
    }
    return {
      met: true,
      reason: `all(${results.map((r) => r.reason).join(' & ')})`,
      ...commandsOf(results),
      ...requiresOf(condition),
    };
  }, combined(conds, (parts) => ({ all: parts })));
  setMeta(condition, { kind: 'condition', name: 'all', inputs });
  return withConditionPreparation(condition, async (ctx) =>
    all(...(await Promise.all(inputs.map((input) => prepareCondition(input, ctx))))),
  );
}

/**
 * Met when any input holds (short-circuits on the first success).
 * On success THAT item's `output` is carried; on failure, the first defined
 * `output` among the collected failures.
 */
export function any(...inputs: ConditionInput[]): Condition {
  const conds = inputs.map((i) => toCondition(i));
  const condition: Condition = requiring(async (ctx, last) => {
    const results: ConditionResult[] = [];
    let output: string | undefined;
    for (const c of conds) {
      const r = await c(ctx, last);
      results.push(r);
      if (r.met)
        return {
          met: true,
          confidence: r.confidence,
          reason: `any -> ${r.reason}`,
          output: r.output,
          ...commandsOf(results),
          ...requiresOf(condition),
        };
      output ??= r.output;
    }
    return {
      met: false,
      reason: `any(${results.map((r) => r.reason).join(' | ')})`,
      output,
      ...commandsOf(results),
      ...requiresOf(condition),
    };
  }, combined(conds, (parts) => ({ any: parts })));
  setMeta(condition, { kind: 'condition', name: 'any', inputs });
  return withConditionPreparation(condition, async (ctx) =>
    any(...(await Promise.all(inputs.map((input) => prepareCondition(input, ctx))))),
  );
}

/**
 * Met when at least `k` of the inputs hold. A hedge against a single agent
 * decision's self-reported confidence: ask N independent judges and require a
 * quorum (e.g. `quorum(2, j, j, j)`). All inputs run in parallel; a decision that
 * throws counts as a "no" vote rather than sinking the whole gate. Each input
 * may hit a model, so size N with cost in mind. Reported confidence is the mean
 * of the holding inputs' confidences. On failure the first defined `output`
 * among the non-holding voters is carried; a success carries none.
 */
export function quorum(k: number, ...inputs: ConditionInput[]): Condition {
  if (k < 1 || k > inputs.length)
    throw new LoopError({
      code: 'CONFIG',
      message: `quorum requires 1 <= k <= inputs (got k=${k}, n=${inputs.length})`,
    });
  const conds = inputs.map((i) => toCondition(i));
  const condition: Condition = requiring(setLabel(async (ctx, last) => {
    const settled = await Promise.allSettled(conds.map((c) => c(ctx, last)));
    const engineErrors = settled
      .filter(
        (s): s is PromiseRejectedResult =>
          s.status === 'rejected' && isInfrastructureError(s.reason),
      )
      .map((s) => s.reason);
    const results: ConditionResult[] = settled.map((s) => {
      if (s.status === 'fulfilled') return s.value;
      return {
        met: false,
        reason: `decision errored: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`,
      };
    });
    const held = results.filter((r) => r.met);
    const output = results.find((r) => !r.met && r.output !== undefined)?.output;
    if (held.length < k && held.length + engineErrors.length >= k) {
      const first = engineErrors[0]!;
      if (!output) throw first;
      throw new LoopError({
        code: first.code,
        message: first.message,
        phase: first.phase,
        path: first.path,
        iteration: first.iteration,
        retryable: first.retryable,
        retryAfterMs: first.retryAfterMs,
        resetAt: first.resetAt,
        resetProven: first.resetProven,
        cause: { error: first, output },
      });
    }
    const confs = held
      .map((r) => r.confidence)
      .filter((c): c is number => typeof c === 'number');
    const confidence = confs.length
      ? confs.reduce((a, b) => a + b, 0) / confs.length
      : undefined;
    const met = held.length >= k;
    return {
      met,
      confidence,
      reason: `quorum ${held.length}/${inputs.length} held (need ${k})`,
      output: met ? undefined : output,
      ...commandsOf(results),
      ...requiresOf(condition),
    };
  }, `quorum ${k}/${inputs.length}`), combined(conds, (parts) => ({ quorum: k, of: parts })));
  setMeta(condition, { kind: 'condition', name: 'quorum', inputs });
  return withConditionPreparation(condition, async (ctx) =>
    quorum(
      k,
      ...(await Promise.all(inputs.map((input) => prepareCondition(input, ctx)))),
    ),
  );
}

// ── Agent-validated condition ──────────────────────────────────────────────

export interface AgentCheckConfig {
  /** The yes/no question the validator must answer. */
  question: string;
  /** Open the gate only at/above this confidence (0..1). Default 0.8. */
  threshold?: number;
  /** Cheap model recommended. A bare string, provider-agnostic. */
  model?: string;
  /**
   * Give the decision a persona — an `AgentDef` whose resolved system (persona +
   * skills) is prepended to the validator's scoring instructions, so a reviewer
   * can be a named specialist (e.g. an adversarial reviewer) instead of an
   * anonymous yes/no. The validator's output contract stays authoritative (it
   * comes last); `model` falls back to the agent's `model`. Mirrors `agentJob`.
   */
  agent?: AgentDef;
  /** Engine for validation: a registered name, your own `Engine`, or default. */
  engine?: EngineRef;
  /**
   * Working directory for the decision's engine turn — a tool-using decision may
   * need the workspace to read the artifact it is ruling on. Absent means the
   * engine's default; deliberately NOT defaulted to the loop workspace.
   */
  cwd?: string;
  /**
   * Time cap on the decision turn, passed through to the engine. The
   * anthropic-api engine ignores it.
   */
  timeoutMs?: number;
  /**
   * What the validator sees. By default: the last outcome's summary/data plus
   * the shared state. Override to feed something bespoke; may be async, since a
   * decision often gathers evidence (read the artifact, ground on the history, run a
   * probe) before ruling. Give it the thing it is meant to be reviewing.
   */
  context?: (ctx: JobContext, last: Outcome | undefined) => string | Promise<string>;
  maxTokens?: number;
  /**
   * Score these named dimensions (0..1 each) instead of a single yes/no
   * confidence. The gate opens when the GEOMETRIC MEAN of the scores is
   * >= `threshold`, so one weak dimension drags the whole verdict down. Stricter
   * than a lone self-reported number, e.g.
   * `['intent match', 'evidence quality', 'outcome coherence']`.
   */
  dimensions?: string[];
  /**
   * Parse a free-form review that closes with `<confidence>N%</confidence>`
   * (N is 0-100) instead of forcing a JSON shape. The gate opens at/above
   * `threshold`; the reviewer's prose before the tag becomes the gate's `reason`,
   * so a failing review carries its findings to the next iteration (`lastReview`).
   * More robust than scraping JSON, and the natural fit for a report-then-rate
   * reviewer persona. Takes precedence over `dimensions`.
   */
  confidenceTag?: boolean;
  /**
   * Cap on the findings excerpt embedded in the `confidenceTag` gate `reason`.
   * Default 280. The FULL findings always travel via `ConditionResult.output`.
   */
  maxReasonChars?: number;
}

interface Verdict {
  verdict: 'yes' | 'no';
  confidence: number;
  reason: string;
}

function defaultContext(ctx: JobContext, last: Outcome | undefined): string {
  const parts: string[] = [];
  if (last?.summary) parts.push(`Last outcome summary: ${last.summary}`);
  if (last?.status) parts.push(`Last outcome status: ${last.status}`);
  if (last?.data !== undefined)
    parts.push(`Last outcome data: ${safeJson(last.data)}`);
  const stateKeys = Object.keys(ctx.state);
  if (stateKeys.length) parts.push(`Shared state: ${safeJson(ctx.state)}`);
  return parts.join('\n') || '(no prior context)';
}

function safeJson(value: unknown, limit = 4000): string {
  try {
    const s = JSON.stringify(value, null, 2) ?? String(value);
    return s.length > limit ? `${s.slice(0, limit)}… (truncated)` : s;
  } catch {
    return String(value);
  }
}

/** Yield each top-level *balanced* JSON object in the text (strings/escapes aware). */
function* balancedObjects(text: string): Generator<string> {
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start === -1) return;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end === -1) return; // unbalanced tail — nothing more to find
    yield text.slice(start, end + 1);
    cursor = end + 1;
  }
}

function toVerdict(obj: Record<string, unknown>): Verdict {
  const verdict = obj.verdict === 'yes' ? 'yes' : 'no';
  // Confidence is mandatory (the validator system prompt demands it). A missing
  // or non-numeric confidence is a low-quality verdict, NOT an implicit "fully
  // confident" — so it defaults to 0 and a thresholded gate fails closed. For a
  // convergence/quality gate a false "done" (opening when the work isn't really
  // finished) is worse than one more iteration, so the sceptical default is the
  // correct one; the strengthened prompt keeps a genuine omission rare.
  const confidence =
    typeof obj.confidence === 'number' ? clamp01(obj.confidence) : 0;
  const reason =
    typeof obj.reason === 'string' ? obj.reason : '(no reason given)';
  return { verdict, confidence, reason };
}

/**
 * Pull a verdict from a model reply. Models often wrap JSON in prose or restate
 * the input as a first object, so we scan every balanced object and prefer the
 * one that actually carries a `verdict` key (falling back to the first object).
 */
function parseVerdict(text: string): Verdict {
  let fallback: Record<string, unknown> | undefined;
  for (const candidate of balancedObjects(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      continue;
    const obj = parsed as Record<string, unknown>;
    if ('verdict' in obj) return toVerdict(obj);
    fallback ??= obj;
  }
  if (fallback) return toVerdict(fallback);
  throw new LoopError({
    code: 'VALIDATION',
    message: `validator returned no JSON verdict: ${text.slice(0, 200)}`,
  });
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

const VALIDATOR_SYSTEM =
  'You are a strict, sceptical evaluator. You decide whether a stated condition ' +
  'is truly met given the evidence. Do not be generous. The `confidence` field ' +
  'is MANDATORY: always include a number in 0..1 for how sure you are, and when ' +
  'in doubt give a LOW number — never omit it (an omitted confidence is treated ' +
  'as zero). Respond with ONLY a single JSON object and no other text:\n' +
  '{"verdict":"yes"|"no","confidence":<number 0..1>,"reason":"<one sentence>"}';

const CONFIDENCE_TAG_SYSTEM =
  'You are a rigorous, report-only reviewer. Do not edit anything and do not imply you ' +
  'will. Assess the evidence against the stated condition, listing each concern tied to a ' +
  'concrete location and a concrete failure scenario (not a vibe). Decision against the stated ' +
  'contract, not an ideal: do not penalise the absence of hardening the contract does not ' +
  'require, and when the evidence meets the contract and you cannot name a concrete fault, ' +
  'say so plainly. Close with a single final line and nothing after it: ' +
  '`<confidence>N%</confidence>` — N is an integer 0-100, where 100 means you found no ' +
  'genuine contract violation or real bug, and below 100 means at least one concrete, ' +
  'addressable concern is open.';

/**
 * Pull the last `<confidence>N%</confidence>` from a review. The prose before the
 * tag is the findings, carried into the gate `reason` so a failing review delivers
 * its concerns to the next iteration. `N` may be a percent (0-100) or a fraction.
 */
function parseConfidenceTag(
  text: string,
): { confidence: number; findings: string } | null {
  const re = /<confidence>\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*<\/confidence>/gi;
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | null = null;
  while ((m = re.exec(text)) !== null) last = m;
  if (!last) return null;
  let n = parseFloat(last[1]!);
  if (n > 1) n = n / 100; // percent → fraction
  return { confidence: clamp01(n), findings: text.slice(0, last.index).trim() };
}

/** System prompt for the multi-dimension scoring variant of `agentCheck`. */
function validatorScoreSystem(dimensions: string[]): string {
  return (
    'You are a strict, sceptical evaluator. Score how well the condition is met ' +
    'on EACH named dimension, from 0 (not at all) to 1 (fully). Do not be ' +
    'generous; when in doubt score low. Respond with ONLY a single JSON object ' +
    'and no other text:\n' +
    `{"scores":{${dimensions.map((d) => `"${d}":<0..1>`).join(',')}},"reason":"<one sentence>"}`
  );
}

/** Geometric mean — any zero (a fully-failed dimension) drags the result to 0. */
function geometricMean(values: number[]): number {
  if (!values.length) return 0;
  if (values.some((v) => v <= 0)) return 0;
  return Math.exp(values.reduce((a, b) => a + Math.log(b), 0) / values.length);
}

interface ScoreVerdict {
  score: number;
  scores: Record<string, number>;
  reason: string;
}

/** Cap on a decision reply / findings carried in `ConditionResult.output`. */
const JUDGE_OUTPUT_CAP = 20_000;

/**
 * Scrub + cap a decision's (already env-scrubbed) reply before it becomes
 * `ConditionResult.output`, which flows into JSONL event records.
 */
function judgeOutput(text: string): string {
  return scrubCapture(text, undefined, JUDGE_OUTPUT_CAP);
}

/** Pull per-dimension scores from a model reply; any missing dimension is 0. */
function parseScores(text: string, dimensions: string[]): ScoreVerdict {
  for (const candidate of balancedObjects(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      continue;
    const raw = (parsed as Record<string, unknown>).scores;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const scoreObj = raw as Record<string, unknown>;
    const scores: Record<string, number> = {};
    for (const d of dimensions) {
      const val = scoreObj[d];
      scores[d] = typeof val === 'number' ? clamp01(val) : 0;
    }
    const reasonField = (parsed as Record<string, unknown>).reason;
    return {
      score: geometricMean(dimensions.map((d) => scores[d]!)),
      scores,
      reason:
        typeof reasonField === 'string' ? reasonField : '(no reason given)',
    };
  }
  throw new LoopError({
    code: 'VALIDATION',
    message: `validator returned no JSON scores: ${text.slice(0, 200)}`,
  });
}

/**
 * A Condition decided by a (preferably cheap) model. With a single yes/no
 * question the gate opens when the verdict is "yes" AND confidence >= threshold.
 * With `dimensions`, the model scores each dimension 0..1 and the gate opens
 * when their geometric mean >= threshold, stricter than a single number.
 */
export function agentCheck(config: AgentCheckConfig): Condition {
  const threshold = config.threshold ?? 0.8;
  const confidenceTag = config.confidenceTag === true;
  const maxReasonChars = config.maxReasonChars ?? 280;
  const dimensions =
    !confidenceTag && config.dimensions?.length ? config.dimensions : undefined;
  return setLabel(async (ctx, last) => {
    const engine = ctx.resolveEngine(config.engine);
    const contextText = await (config.context ?? defaultContext)(ctx, last);
    const acceptanceCriterion = ctx.reviewerGate
      ? `\n\nACCEPTANCE CRITERION:\n${ctx.reviewerGate}`
      : '';
    const closing = confidenceTag
      ? 'Write your review now, then close with `<confidence>N%</confidence>`.'
      : `Return the JSON ${dimensions ? 'scores' : 'verdict'} now.`;
    const prompt =
      `CONDITION TO EVALUATE:\n${config.question}\n\n` +
      `EVIDENCE:\n${contextText}${acceptanceCriterion}\n\n` +
      closing;

    // The validator's output contract stays authoritative (last); an optional
    // agent persona is prepended so the decision has a stance, not just a question.
    const baseSystem = confidenceTag
      ? CONFIDENCE_TAG_SYSTEM
      : dimensions
        ? validatorScoreSystem(dimensions)
        : VALIDATOR_SYSTEM;
    const system = config.agent ? `${resolveSystem(config.agent)}\n\n${baseSystem}` : baseSystem;

    // A tool-using decision needs the same pinned vars as the work it rules on.
    const env = resolveEnv(ctx);
    let result;
    try {
      assertBudget(ctx); // count validator calls against the run's token budget
      result = await engine.run(
        {
          prompt,
          system,
          model: config.model ?? config.agent?.model,
          // A report-then-rate reviewer needs room for findings before the tag.
          maxTokens: config.maxTokens ?? (confidenceTag ? 2048 : 512),
          cwd: config.cwd,
          timeoutMs: config.timeoutMs ?? ctx.timeoutMs,
          timeoutGraceMs: ctx.timeoutGraceMs,
          env,
          leaf: true,
          attempt: attemptRequestMeta(ctx, config.agent?.name ?? 'agent-check'),
        },
        (e) => {
          if (e.type === 'usage') {
            ctx.emit({
              kind: 'engine:usage',
              ts: Date.now(),
              path: [...ctx.path],
              model: e.model,
              usage: e.usage,
              ...(e.cost === undefined ? {} : { cost: e.cost }),
              ...(e.billing === undefined ? {} : { billing: e.billing }),
              ...(e.failed === undefined ? {} : { failed: e.failed }),
            });
          }
        },
        ctx.signal,
      );
    } catch (e) {
      // phase is left to the caller (loop.ts) — this condition may be a
      // start/until/stopOn/review gate and cannot know which.
      throw LoopError.from(e, { code: 'ENGINE', path: ctx.path });
    }
    logEngineTransportFailure(ctx, result, env);

    // A decision's reply flows into `reason`/`output` (persisted records), and a
    // tool-using decision may echo the pinned vars it was handed — scrub their
    // exact values once, up front, so every downstream path is clean.
    const text = redactEnvValues(requireFinalResultText(result), env);

    if (confidenceTag) {
      const parsed = parseConfidenceTag(text);
      if (!parsed)
        return {
          met: false,
          confidence: 0,
          reason: `no <confidence> tag: ${redactSecrets(text).slice(0, 140)}`,
          output: judgeOutput(text),
        };
      const pct = Math.round(parsed.confidence * 100);
      const need = Math.round(threshold * 100);
      // `reason` flows into the same persisted records as `output`, so it gets
      // the same scrub — redacted BEFORE excerpting, so a secret split at the
      // cut cannot survive.
      const findings = redactSecrets(parsed.findings);
      return {
        met: parsed.confidence >= threshold,
        confidence: parsed.confidence,
        reason: `confidence ${pct}% (need ${need}%)${findings ? ` — ${findings.slice(0, maxReasonChars)}` : ''}`,
        // The FULL findings — what lets a failing check brief a fix-up body
        // without re-running the decision. A tag-only reply has no evidence to carry.
        output: findings ? truncate(findings, JUDGE_OUTPUT_CAP) : undefined,
      };
    }

    if (dimensions) {
      let sv: ScoreVerdict;
      try {
        sv = parseScores(text, dimensions);
      } catch {
        return {
          met: false,
          confidence: 0,
          reason: `unparseable scores: ${redactSecrets(text).slice(0, 120)}`,
          output: judgeOutput(text),
        };
      }
      const detail = dimensions
        .map((d) => `${d}=${sv.scores[d]!.toFixed(2)}`)
        .join(', ');
      return {
        met: sv.score >= threshold,
        confidence: sv.score,
        // The decision's free-prose reason gets the same scrub as `output` — it
        // flows into the same persisted records.
        reason: `geo ${sv.score.toFixed(2)} (need ${threshold}) [${detail}] — ${redactSecrets(sv.reason)}`,
        output: judgeOutput(text),
      };
    }

    let v: Verdict;
    try {
      v = parseVerdict(text);
    } catch {
      // A flaky or malformed verdict must not crash the whole run; fail
      // sceptically (gate stays closed) and let the loop continue/exhaust.
      return {
        met: false,
        confidence: 0,
        reason: `unparseable verdict: ${redactSecrets(text).slice(0, 120)}`,
        output: judgeOutput(text),
      };
    }
    const met = v.verdict === 'yes' && v.confidence >= threshold;
    return {
      met,
      confidence: v.confidence,
      reason: `${v.verdict} @ ${v.confidence.toFixed(2)} (need ${threshold}) — ${redactSecrets(v.reason)}`,
      output: judgeOutput(text),
    };
  }, `decision "${config.question}" >=${threshold}`);
}

/**
 * Lift a Condition (or one-or-many `ConditionInput`) into a Job: `pass` when
 * met, `fail` otherwise. This is how a reviewer becomes a drop-in `review` job
 * (`gateJob('review', agentCheck(...))`). The condition's diagnostic `output`
 * rides `Outcome.data`, so it survives the Job boundary.
 */
export function gateJob(
  label: string,
  condition: ConditionInput,
  opts: {
    /**
     * The upstream node that owns the fix. When the condition is not met, the
     * outcome carries a revision request to that node with the condition's
     * evidence as the finding, so a red test suite goes straight back to the
     * step that must fix it, with the output in hand and no agent in between.
     * The enclosing `dag` routes it exactly as it routes a review panel's.
     */
    target?: string;
  } = {},
): Job {
  const cond = toCondition(condition);
  return setMeta(async (ctx) => {
    ctx.emit({
      kind: 'job:start',
      ts: Date.now(),
      path: [...ctx.path],
      label,
      timeoutMs: ctx.timeoutMs,
    });
    const r = await cond(ctx, ctx.lastOutcome);
    ctx.emit({
      kind: 'condition:result',
      ts: Date.now(),
      path: [...ctx.path],
      label,
      iteration: ctx.iteration,
      result: r,
    });
    // Built here rather than through `revisionRequest`, which lives in
    // feedback.ts and imports this module; the shape is the public
    // `RevisionRequest`, with the rerun a targeted revision always has.
    const outcome: Outcome = !r.met && opts.target !== undefined
      ? {
          status: 'fail',
          confidence: r.confidence,
          summary: r.reason,
          data: r.output,
          revision: {
            target: opts.target,
            reason: r.reason,
            findings: [{ evidence: r.output ?? r.reason, severity: 'block' }],
            rerun: 'target-and-dependents',
          },
        }
      : {
          status: r.met ? 'pass' : 'fail',
          confidence: r.confidence,
          summary: r.reason,
        };
    if (r.output !== undefined && outcome.data === undefined) outcome.data = r.output;
    if (r.command !== undefined) outcome.command = r.command;
    ctx.emit({
      kind: 'job:end',
      ts: Date.now(),
      path: [...ctx.path],
      label,
      outcome,
    });
    return outcome;
  }, { kind: 'gate', name: label });
}

/**
 * A command as a job: `pass` on exit 0, `fail` otherwise, with the command's
 * output as the evidence. Give the command as one string when no argument
 * needs quoting (`'pnpm test'`), or as an array, one argument per entry
 * (`['node', '--test', 'test/']`). `target` names the node that owns the fix,
 * exactly as `gateJob` does: a red run goes back there with the output as the
 * finding and no agent in between. `capture` (default true) appends the
 * output tail to the failure summary.
 */
export function commandJob(
  label: string,
  command: string | readonly string[],
  opts: {
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    target?: string;
    capture?: boolean;
    /** Inspect this failed attempt before another attempt can run. */
    afterFailedAttempt?: (result: ConditionResult) => Promise<void>;
    /**
     * The most characters a failed run's send-back may take: its reason and
     * its output together, the line that names the file with the whole
     * output included. None keeps both streams whole.
     */
    outputLimit?: number;
  } = {},
): Job {
  const [executable, ...args] = splitCommand(command);
  const commandLine = [executable, ...args].join(' ');
  const checkOpts: CommandCheckOptions = {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    captureOutput: opts.capture ?? true,
  };
  const job: Job = async (ctx) => {
    const path = [...ctx.path];
    ctx.emit({ kind: 'job:start', ts: Date.now(), path, label, timeoutMs: ctx.timeoutMs });
    const runOnce = async (n: number): Promise<CommandCheckRun & { readonly file?: string }> => {
      const run = await runCommandCheck(ctx, executable, args, checkOpts);
      const file = run.stdout === undefined ? undefined : keepCheckOutput(ctx, label, n, commandLine, run);
      const note = file === undefined ? '' : `\n\nthe whole output is in ${file}`;
      // The reason and the output share the limit: the excerpt takes what the reason and the note leave.
      const failure = run.failure;
      const excerpt = failure === undefined ? undefined : checkOutputExcerpt({
        exit: failure.exit,
        stdout: run.stdout ?? '',
        stderr: run.stderr ?? '',
        ...(opts.outputLimit === undefined ? {} : { limit: Math.max(0, opts.outputLimit - failure.reason.length - note.length) }),
      });
      const result = failure === undefined || excerpt === undefined ? run.result : {
        ...run.result,
        reason: checkOpts.captureOutput ? `${failure.reason}\n\n${excerpt}${note}` : failure.reason,
        output: `${excerpt}${note}`,
      };
      ctx.emit({ kind: 'condition:result', ts: Date.now(), path, label, iteration: ctx.iteration, result });
      if (!result.met) await opts.afterFailedAttempt?.(result);
      return { ...run, result, ...(file === undefined ? {} : { file }) };
    };
    // The writer answered the last failure of this check with no change and
    // its evidence; the check now runs once on the same tree. Every other
    // check still runs once more before a failure counts.
    const answered = Object.values(ctx.needs ?? {}).find((outcome) => outcome.answeredWithoutChange === commandLine);
    const runs = [await runOnce(1)];
    // A failed check that would send work back runs once more first, so a
    // flaky failure costs no round.
    if (!runs[0]!.result.met && opts.target !== undefined && answered === undefined && !ctx.signal.aborted) {
      runs.push(await runOnce(2));
    }
    const last = runs.at(-1)!;
    const r = last.result;
    let outcome: Outcome;
    if (r.met) {
      const flaky = runs.length === 2;
      outcome = {
        status: 'pass',
        summary: flaky ? `\`${commandLine}\` failed, then passed when run again on the same tree: the check is flaky` : r.reason,
        ...(flaky ? { data: `the first run failed:\n${runs[0]!.result.output ?? runs[0]!.result.reason}` } : {}),
        ...(r.command === undefined ? {} : { command: flaky ? { ...r.command, flaky: true as const } : r.command }),
      };
    } else if (opts.target !== undefined && answered !== undefined) {
      const evidence = typeof answered.data === 'string' ? answered.data : answered.summary ?? '(no reply)';
      const summary = `\`${commandLine}\` failed again on the tree the writer left unchanged. The writer's evidence that the change does not cause it:\n${evidence}`;
      outcome = {
        status: 'paused',
        summary,
        ...(r.output === undefined ? {} : { data: r.output }),
        error: new LoopError({ code: 'VALIDATION', phase: 'body', path, message: `\`${commandLine}\` failed again on the tree the writer left unchanged`, retryable: false }),
        ...(r.command === undefined ? {} : { command: r.command }),
      };
    } else {
      outcome = {
        status: 'fail',
        confidence: r.confidence,
        summary: r.reason,
        ...(r.output === undefined ? {} : { data: r.output }),
        ...(opts.target === undefined ? {} : {
          // The output rides the finding alone, so the writer reads it once.
          revision: {
            target: opts.target,
            reason: last.failure?.reason ?? r.reason,
            findings: [{ evidence: r.output ?? r.reason, severity: 'block' as const }],
            rerun: 'target-and-dependents' as const,
            check: commandLine,
          },
        }),
        ...(r.command === undefined ? {} : { command: r.command }),
      };
    }
    ctx.emit({ kind: 'job:end', ts: Date.now(), path, label, outcome });
    return outcome;
  };
  // The command line, so a decision reading the round can say what ran.
  return setMeta(job, { kind: 'gate', name: label, command: commandLine });
}

/** Write a failed run's whole output beside the record; the file's path, or nothing when the run writes no record. */
function keepCheckOutput(ctx: JobContext, label: string, n: number, commandLine: string, run: CommandCheckRun): string | undefined {
  if (ctx.recordPath === undefined) return undefined;
  try {
    const dir = checkOutputDir(ctx.recordPath);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `round-${ctx.graph?.attempt ?? 1}-${label.replace(/[^A-Za-z0-9._-]+/g, '-')}-run-${n}.log`);
    writeFileSync(file, `$ ${commandLine}\n${run.result.command?.exitCode === undefined ? '' : `exit: ${run.result.command.exitCode ?? '(none)'}\n`}\nstdout:\n${run.stdout ?? ''}\n\nstderr:\n${run.stderr ?? ''}\n`);
    // Named from the workspace when it is inside it, so a writer there opens it as it reads.
    const fromWorkspace = relative(ctx.workspace.dir, file);
    return fromWorkspace.startsWith('..') || isAbsolute(fromWorkspace) ? file : fromWorkspace;
  } catch (error) {
    ctx.log(`the whole output of ${label} could not be kept: ${error instanceof Error ? error.message : String(error)}`, 'warn');
    return undefined;
  }
}

function splitCommand(command: string | readonly string[]): [string, ...string[]] {
  if (typeof command === 'string' && /["']/.test(command)) {
    throw new LoopError({
      code: 'VALIDATION',
      message: `commandJob: "${command}" has a quote in it; pass the command as an array, one argument per entry`,
    });
  }
  if (typeof command === 'string' && /[|&;<>$`()]/.test(command)) {
    throw new LoopError({
      code: 'VALIDATION',
      message: `commandJob: "${command}" has shell syntax in it, and nothing here runs through a shell; `
        + 'give one command as an array, one argument per entry, or run a script',
    });
  }
  const parts = typeof command === 'string' ? command.trim().split(/\s+/) : [...command];
  const [executable, ...args] = parts;
  if (executable === undefined || executable === '') {
    throw new LoopError({ code: 'VALIDATION', message: 'commandJob needs a command to run' });
  }
  return [executable, ...args];
}

function needOutcome(ctx: JobContext, name: string, caller: string): Outcome {
  const outcome = ctx.needs?.[name];
  if (outcome === undefined) {
    throw new LoopError({
      code: 'VALIDATION',
      message: `${caller}("${name}"): "${name}" is not a dependency of this node; add it to the node's needs`,
    });
  }
  return outcome;
}

/**
 * Met when the named dependency passed. For a node's `when`: the node runs
 * only on that path (`when: passed('size')`). A skipped dependency counts as
 * passed, as it does everywhere in a dag. A name the node does not `need` is
 * a configuration error, not a quiet false.
 */
export function passed(name: string): Condition {
  const cond: Condition = async (ctx) => {
    const outcome = needOutcome(ctx, name, 'passed');
    const met = outcome.status === 'pass';
    return { met, reason: `${name} ${outcome.status}` };
  };
  setMeta(cond, { kind: 'condition', name: 'passed', need: name });
  return setLabel(cond, `passed ${name}`);
}

/**
 * Met when the named dependency ran and failed: the other branch of `passed`.
 * A dependency that ran out of rounds or stalled (`exhausted`) never passed,
 * so it counts as failed. A dependency that never got to decide (blocked by a
 * failure upstream, or aborted) meets neither, so a branch runs only on a
 * decision. The deciding node must be `optional: true`: a required node's
 * failure blocks its dependents before any `when` runs, so a branch on
 * `failed` would never be reached. `dag` refuses the graph at build time when it is not.
 */
export function failed(name: string): Condition {
  const cond: Condition = async (ctx) => {
    const outcome = needOutcome(ctx, name, 'failed');
    const met = outcome.status === 'fail' || outcome.status === 'exhausted';
    return { met, reason: `${name} ${outcome.status}` };
  };
  setMeta(cond, { kind: 'condition', name: 'failed', need: name });
  return setLabel(cond, `failed ${name}`);
}

/** One `passed(name)` or `failed(name)` found inside a condition input. */
export interface NeedDecision {
  readonly on: 'passed' | 'failed';
  readonly need: string;
}

/**
 * Every `passed(name)` and `failed(name)` a condition input requires: the
 * input itself, each item of an array, and each input of `all`, which carry
 * their inputs in their meta. `not`, `any` and `quorum` are not walked: a
 * branch composed with them can be met another way, so a `failed(x)` inside
 * one does not make the branch dead. The graph builder reads this to refuse
 * a branch that could never run.
 */
export function needDecisionsOf(input: ConditionInput): NeedDecision[] {
  if (Array.isArray(input)) return input.flatMap((item) => needDecisionsOf(item));
  if (typeof input !== 'function') return [];
  const meta = jobMeta(input as unknown as Job);
  if (meta?.kind !== 'condition') return [];
  if ((meta.name === 'passed' || meta.name === 'failed') && typeof meta.need === 'string') {
    return [{ on: meta.name, need: meta.need }];
  }
  if (meta.name === 'all' && Array.isArray(meta.inputs)) {
    return (meta.inputs as ConditionInput[]).flatMap((item) => needDecisionsOf(item));
  }
  return [];
}
