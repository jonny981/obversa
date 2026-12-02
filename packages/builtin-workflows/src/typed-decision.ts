import { setTimeout as delay } from 'node:timers/promises';
import { cloneFrozenJson, digestJson, type JsonObject, type JsonValue, type TeamSeat } from '@obversa/api';
import {
  agentJob,
  createCallbackGate,
  fnJob,
  validateCallbackResponse,
  type JobContext,
  type Outcome,
} from '@obversa/runtime';
import { decisionCheckpoint } from '@obversa/runtime/workflow-support';

type Value = boolean | string | number;
type Levels = Readonly<Record<string, string>>;
export type DecisionQuestion = {
  readonly question: string;
  /** Minimum gap between the top two probabilities. */
  readonly bar: number | null;
  readonly mode: 'observe' | 'enforce';
} & (
  | { readonly type: 'noul'; readonly levels: { readonly true: string; readonly false: string } }
  | { readonly type: 'choice'; readonly levels: Levels }
  | { readonly type: 'score'; readonly levels: readonly string[] }
);
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;
type Property<Q extends DecisionQuestion> = Q extends { type: 'noul' }
  ? boolean
  : Q extends { type: 'score' }
  ? number
  : keyof Q['levels'] & string;
export type DecisionValues<Q extends DecisionQuestions> = {
  readonly [K in keyof Q]: Property<Q[K]> | ('observe' extends Q[K]['mode'] ? null : never);
};
export interface ResolvedDecision<Q extends DecisionQuestions = DecisionQuestions> {
  readonly name: string;
  readonly seat: TeamSeat;
  readonly questions: Q;
  readonly rule?: string;
  readonly on?: {
    readonly property: Extract<keyof Q, string>;
    readonly branches: Readonly<Record<string, string>>;
  };
}

const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const probability = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function values(q: DecisionQuestion): Value[] {
  if (q.type === 'noul') return [true, false];
  return q.type === 'score' ? q.levels.map((_, i) => i) : Object.keys(q.levels);
}

export function validateDecisionQuestions(questions: DecisionQuestions): void {
  if (!object(questions) || !Object.keys(questions).length)
    throw new TypeError('a decision needs at least one named property');
  for (const [key, q] of Object.entries(questions)) {
    if (!text(key) || !object(q) || !text(q.question) || !['choice', 'noul', 'score'].includes(q.type))
      throw new TypeError(key + ': invalid decision question');
    if (
      !['observe', 'enforce'].includes(q.mode) ||
      !((q.mode === 'observe' && q.bar === null) || probability(q.bar))
    )
      throw new TypeError(key + ': invalid decision mode or bar');
    if (
      !(q.type === 'score' ? Array.isArray(q.levels) : object(q.levels)) ||
      Object.keys(q.levels).length < 2 ||
      Object.entries(q.levels).some(([id, label]) => !text(id) || !text(label)) ||
      (q.type === 'noul' && Object.keys(q.levels).sort().join(',') !== 'false,true')
    )
      throw new TypeError(key + ': invalid decision levels or missing level descriptions');
  }
}
export function validateDecisionSeat(seat: TeamSeat): void {
  const model = seat?.identity?.model;
  if (!text(model) || /(?:^|[-:/])(?:latest|default)$/i.test(model))
    throw new TypeError('decision needs a pinned model');
  if (seat.identity.adapter === 'jev-api' && !/^jev-\d+\.\d+\.\d+$/.test(model))
    throw new TypeError('the Jev decision seat needs a pinned version such as jev-1.14.0');
}

function measure(q: DecisionQuestion, raw: JsonValue | undefined) {
  if (!object(raw) || (raw.type !== undefined && raw.type !== q.type)) return null;
  const mass =
    q.type === 'noul' && probability(raw.noul) ? { true: raw.noul, false: 1 - raw.noul } : raw.probabilities;
  if (!object(mass) || (q.type === 'noul' && !probability(raw.noul))) return null;
  const keys = values(q);
  if (Object.keys(mass).length !== keys.length || keys.some((v) => !probability(mass[String(v)])))
    return null;
  const sorted = keys.map((value) => ({ value, p: mass[String(value)] as number })).sort((a, b) => b.p - a.p);
  // The provider reports rounded probabilities. Accept at most half a unit
  // in the last displayed decimal (hundredths) per level.
  if (Math.abs(sorted.reduce((s, x) => s + x.p, 0) - 1) > 0.005 * keys.length + 1e-10) return null;
  const top = sorted[0]!;
  if (q.type === 'choice' && raw.choice !== top.value) return null;
  if (q.type === 'score' && (typeof raw.score !== 'number' || raw.score < 0 || raw.score > keys.length - 1))
    return null;
  return { value: top.value, gap: Number((top.p - sorted[1]!.p).toFixed(12)), probabilities: mass };
}

export async function evaluateDecision<Q extends DecisionQuestions>(
  stage: ResolvedDecision<Q>,
  facts: JsonObject,
  ruleValues: Readonly<Record<string, Value | null>>,
  ctx: JobContext
): Promise<Outcome> {
  validateDecisionQuestions(stage.questions);
  validateDecisionSeat(stage.seat);
  if (!text(stage.name) || !object(facts)) throw new TypeError('decision needs a name and structured facts');
  const entries = Object.entries(stage.questions);
  if (stage.on) {
    const q = stage.questions[stage.on.property];
    if (
      !q ||
      values(q).some((v) => !text(stage.on!.branches[String(v)])) ||
      Object.keys(stage.on.branches).length !== values(q).length
    )
      throw new TypeError(stage.name + ': declare a destination for every routed level');
  }
  const state = cloneFrozenJson(facts);
  const questionsHash = digestJson(stage.questions);
  const identity = stage.seat.identity;
  const key = digestJson({ name: stage.name, seat: identity as unknown as JsonObject, questionsHash, state });
  const answerKey = digestJson({ key, on: stage.on ?? null, rule: stage.rule ?? null, ruleValues });
  const completed = decisionCheckpoint(ctx, answerKey);
  if (completed) return { status: 'pass', data: completed };
  let saved = decisionCheckpoint(ctx, key);
  if (!saved) {
    const questions = Object.fromEntries(
      entries.map(([key, q]) => [key, { type: q.type, instructions: q.question, criteria: q.levels }])
    );
    const result = await agentJob({
      label: stage.name,
      engine: stage.seat.engine,
      identity,
      model: identity.model,
      tools: [],
      allowedTools: [],
      workspaceMode: 'none',
      prompt: JSON.stringify({ state, questions }),
      onResult(result) {
        if (
          result.effective.model !== identity.model ||
          (identity.adapter === 'jev-api' && result.effective.modelSource === 'requested')
        )
          throw new Error('decision engine did not confirm the pinned model');
      },
      outcome(raw) {
        try {
          const answers: unknown = JSON.parse(raw);
          if (object(answers)) return { status: 'pass', data: answers };
        } catch {
          /* A person resolves an unreadable inference. */
        }
        return { status: 'fail', summary: 'Decision engine returned invalid answers' };
      },
    })({ ...ctx, skippedFindings: undefined });
    if (ctx.signal.aborted || result.status === 'aborted' || result.error?.code === 'BUDGET') return result;
    saved = {
      answers: result.status === 'pass' && object(result.data) ? result.data : {},
      error: result.status === 'pass' ? null : result.summary ?? 'Decision engine could not answer',
    };
    decisionCheckpoint(ctx, key, saved);
  }
  const answers = saved.answers as JsonObject;
  const properties: Record<string, Value | null> = Object.create(null);
  const details: Record<string, JsonObject> = Object.create(null);
  const missing: Record<string, JsonObject> = Object.create(null);
  for (const [key, q] of entries) {
    const result = measure(q, answers[key]);
    const ruleValue = ruleValues[key] ?? null;
    if (q.mode === 'observe' && ruleValue !== null && !values(q).includes(ruleValue))
      throw new TypeError(key + ': rule returned an undeclared level');
    const decider =
      q.mode === 'observe' ? 'rule' : result && result.gap > 0 && result.gap >= q.bar! ? 'model' : 'person';
    properties[key] = decider === 'rule' ? ruleValue : decider === 'model' ? result!.value : null;
    if (decider === 'person')
      missing[key] = {
        type: q.type === 'score' ? 'number' : q.type === 'noul' ? 'boolean' : 'string',
        enum: values(q),
      };
    details[key] = {
      type: q.type,
      mode: q.mode,
      bar: q.bar,
      decider,
      proposal: result?.value ?? null,
      gap: result?.gap ?? null,
      probabilities: result?.probabilities ?? null,
      answer: answers[key] ?? null,
    };
  }
  const audit = {
    facts: state,
    model: identity.model,
    questionsHash,
    properties: details,
    error: saved.error ?? null,
    rule: stage.rule ?? null,
  };
  if (Object.keys(missing).length) {
    const callbacks = ctx.callbacks;
    if (!callbacks) throw new Error('typed decision requires a callback client');
    const scope = ctx.recordPath ?? ctx.runId ?? ctx.workspace.dir;
    const request = createCallbackGate({
      gateId: 'decision:' + digestJson({ scope, stage: stage.name }),
      gateVersion: 1,
      decisionText: entries
        .filter(([key]) => Object.hasOwn(missing, key))
        .map(([key, q]) => key + ': ' + q.question)
        .join('\n'),
      input: {
        kind: 'typed-decision',
        stage: stage.name,
        scope,
        questions: stage.questions,
        audit,
      },
      responseSchema: {
        type: 'object',
        properties: missing,
        required: Object.keys(missing),
        additionalProperties: false,
      },
    });
    const readAnswer = async () =>
      (await callbacks.history(request.requestId)).findLast((event) => event.kind === 'callback-submitted');
    let submission = await readAnswer();
    if (!submission) {
      await callbacks.post(request);
      submission = await readAnswer();
      while (!submission && ctx.onCallback === 'wait' && !ctx.signal.aborted) {
        const history = await callbacks.history(request.requestId);
        if (history.at(-1)?.kind === 'callback-superseded') break;
        try {
          await delay(500, undefined, { signal: ctx.signal });
        } catch (error) {
          if (!ctx.signal.aborted) throw error;
        }
        submission = await readAnswer();
      }
    }
    if (!submission || submission.kind !== 'callback-submitted') {
      return {
        status: 'paused',
        summary: 'Waiting for typed values for ' + Object.keys(missing).join(', '),
        data: request,
      };
    }
    if (
      !object(submission.response) ||
      !validateCallbackResponse(submission.response, request.responseSchema).ok
    )
      throw new Error('Invalid saved decision response');
    for (const key of Object.keys(missing)) properties[key] = submission.response[key] as Value;
  }
  const route = stage.on && stage.on.branches[String(properties[stage.on.property])];
  if (stage.on && !route) throw new Error(stage.name + ': observed branch requires an existing rule value');
  for (const key of Object.keys(properties)) details[key] = { ...details[key], actual: properties[key]! };
  const data = { properties, ...(route ? { route } : {}), audit: { ...audit, route: route ?? null } };
  decisionCheckpoint(ctx, answerKey, data);
  return { status: 'pass', data };
}

type DecisionResult<Q extends DecisionQuestions> =
  | (Outcome & { status: 'pass'; data: { properties: DecisionValues<Q>; route?: string; audit: JsonObject } })
  | (Outcome & { status: Exclude<Outcome['status'], 'pass'> });

/** Run named inference properties as an ordinary job, with or without a branch. */
export function decisionJob<const Q extends DecisionQuestions>(
  stage: ResolvedDecision<Q>,
  facts: JsonObject | ((ctx: JobContext) => JsonObject),
  ruleValues: Readonly<Record<string, Value | null>> = {}
) {
  return fnJob(stage.name, (ctx) =>
    evaluateDecision(stage, typeof facts === 'function' ? facts(ctx) : facts, ruleValues, ctx)
  ) as (ctx: JobContext) => Promise<DecisionResult<Q>>;
}
