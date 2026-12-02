import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { agentJob, createCallbackClient, dag, EngineError, fnJob, decision, review, revisionRequest, run, stage, stopQuestions, withEnv, workflow } from '../src/api.ts';
import type { AgentRequest, DecisionQuestions, JsonObject, LoopEvent, Outcome, TeamSeat } from '../src/api.ts';
import { MockEngine } from '../src/testing.ts';

function seat(engine: MockEngine, model: string, tools: readonly string[] = []): TeamSeat {
  return { engine, identity: { adapter: 'mock', provider: 'mock', modelFamily: model, model, tools } };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'refine-decision-'));
  dirs.push(dir);
  return dir;
}

/**
 * A one-stage team: a writer that writes `page.md` and always passes, a
 * reviewer scripted one reply per round (the last reply repeats if the loop
 * runs longer), and a decision scripted the same way. `reviewCalls`/`judgeCalls`
 * are every request each of them actually received, in order, so a test can
 * assert both on outcomes and on what was and was not asked. With per-finding
 * judging on, a round asks the decision twice: the finding scores first, then
 * the round questions. A scripted decision reply is still one per round — the
 * per-finding call and the round call both read it.
 */
function scriptedTeam(opts: {
  readonly reviewerReplies: readonly unknown[];
  readonly judgeReplies: readonly unknown[];
  readonly cap?: number;
  readonly questions?: DecisionQuestions;
  readonly perFinding?: boolean;
  readonly brief?: string;
  readonly draftText?: string;
  readonly judgeEngine?: MockEngine;
}) {
  const writerCalls: AgentRequest[] = [];
  const reviewCalls: AgentRequest[] = [];
  const judgeCalls: AgentRequest[] = [];
  const writer = new MockEngine((req) => {
    writerCalls.push(req);
    writeFileSync(join(req.cwd!, 'page.md'), opts.draftText ?? `draft ${reviewCalls.length}`);
    return JSON.stringify({ status: 'pass', summary: 'wrote it' });
  });
  const reviewer = new MockEngine((req) => {
    const reply = opts.reviewerReplies[Math.min(reviewCalls.length, opts.reviewerReplies.length - 1)];
    reviewCalls.push(req);
    return JSON.stringify(reply);
  });
  const judgeEngine = opts.judgeEngine ?? new MockEngine((req) => {
    const reply = opts.judgeReplies[Math.min(roundCalls(judgeCalls).length, opts.judgeReplies.length - 1)];
    judgeCalls.push(req);
    return JSON.stringify(typeof reply === 'function' ? reply(req.prompt) : reply);
  });
  const job = workflow('refine-test', {
    brief: opts.brief ?? 'Use case: a reader gets a clear, short page.\n\nWrite the page.',
    roles: { writer: seat(writer, 'writer-mock', ['Write']), reviewer: [seat(reviewer, 'reviewer-mock', ['Read'])] },
    stages: [
      stage('write', {
        agent: 'writer',
        writes: 'page.md',
        reviewedBy: 'reviewer',
        refine: decision(seat(judgeEngine, 'decision-mock'), {
          ...(opts.cap !== undefined ? { cap: opts.cap } : {}),
          questions: opts.questions,
          ...(opts.perFinding !== undefined ? { perFinding: opts.perFinding } : {}),
        }),
      }),
    ],
  });
  return { job, writerCalls, reviewCalls, judgeCalls };
}

async function runTeam(job: ReturnType<typeof scriptedTeam>['job'], events: LoopEvent[]) {
  return run(job, { cwd: workDir(), onEvent: (event) => events.push(event) });
}

const REVISE = (severity: 'block' | 'should-fix' = 'should-fix') =>
  ({ status: 'revise', summary: 'one finding', findings: [{ severity, evidence: 'fix this' }] });
const PASS = { status: 'pass', summary: 'nothing to add' };

const REAL = { severity: 'should-fix', evidence: 'REAL: the page never says who it is for' } as const;
const TONE = { severity: 'nice-to-have', evidence: 'taste: prefer a warmer tone' } as const;
const TITLE = { severity: 'nice-to-have', evidence: 'taste: a shorter title reads better' } as const;
const revise = (...findings: readonly unknown[]) => ({ status: 'revise', summary: `${findings.length} findings`, findings });

/** A complete reply to the round questions: no product decision, the chosen stop at high confidence. */
function roundAnswers(choice: string): Record<string, unknown> {
  return {
    product_decision: { noul: 0.05 },
    stop_reason: { choice, confidence: 0.95 },
  };
}

/**
 * The answer a finding's `score` question gets: a finding marked REAL is
 * scored impactful and confident enough to go back, the rest is scored
 * cosmetic and held, each with a reason that names the finding.
 */
function findingAnswer(question: { type: string; instructions: string }) {
  const impactful = question.instructions.includes('REAL');
  const reason = impactful ? 'a reader cannot tell who the page is for' : 'a matter of taste';
  return { score: impactful ? 2 : 0, confidence: 0.95, reason };
}

/**
 * A decision that answers every question it is sent. `round` overrides the
 * round answers (`roundAnswers('continue')` when not given).
 */
function perFinding(round: Record<string, unknown> = {}) {
  return (prompt: string) => {
    const { questions } = JSON.parse(prompt) as { questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }> };
    const overrides = { ...round };
    const stop = overrides.stop_reason as { choice?: string; confidence?: number } | undefined;
    if (stop && typeof stop === 'object' && 'choice' in stop && stop.confidence === undefined) {
      overrides.stop_reason = { ...stop, confidence: 0.95 };
    }
    const answers: Record<string, unknown> = { ...roundAnswers('continue'), ...overrides };
    for (const [key, question] of Object.entries(questions)) {
      if (key in answers) continue;
      answers[key] = key.startsWith('finding-')
        ? findingAnswer(question)
        : question.type === 'choice'
          ? { choice: 'continue' in question.criteria ? 'continue' : Object.keys(question.criteria)[0], confidence: 0.95 }
          : question.type === 'score'
            ? { score: 0, confidence: 0.95 }
            : { noul: 0.05 };
    }
    return answers;
  };
}

/**
 * A decision that sends every finding it is asked about back: each `score`
 * lands on impactful at high confidence. `round` overrides the round
 * answers.
 */
function actOn(round: Record<string, unknown> = {}) {
  return (prompt: string) => {
    const { questions } = JSON.parse(prompt) as { questions: Record<string, { type: string }> };
    const answers: Record<string, unknown> = { ...roundAnswers('continue'), ...round };
    for (const [key, question] of Object.entries(questions)) {
      if (!(key in answers) && key.startsWith('finding-')) {
        answers[key] = { score: 2, confidence: 0.95, reason: 'worth a round' };
      }
    }
    return answers;
  };
}

function findingQuestions(request: AgentRequest): string[] {
  const { questions } = JSON.parse(request.prompt) as { questions: Record<string, unknown> };
  return Object.keys(questions).filter((key) => key.startsWith('finding-'));
}

/**
 * The decision calls that asked the round questions — one per round. The
 * per-finding calls before them ask only `finding-*` questions.
 */
function roundCalls(calls: readonly AgentRequest[]): AgentRequest[] {
  return calls.filter((call) => {
    const { questions } = JSON.parse(call.prompt) as { questions: Record<string, unknown> };
    return Object.keys(questions).some((key) => !key.startsWith('finding-'));
  });
}

function judgeEventsOf(events: readonly LoopEvent[]) {
  return events.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
}

/**
 * The request the decision was sent, recorded before its own job started —
 * a failed call still leaves what was asked.
 */
function judgeRequestBeforeCall(events: readonly LoopEvent[]) {
  const requestAt = events.findIndex((e) => e.kind === 'refine:decision-request');
  const callAt = events.findIndex((e) => e.kind === 'job:start' && e.label === 'refine:decision');
  expect(requestAt).toBeGreaterThanOrEqual(0);
  expect(callAt).toBeGreaterThanOrEqual(0);
  expect(requestAt).toBeLessThan(callAt);
  return events[requestAt] as Extract<LoopEvent, { kind: 'refine:decision-request' }>;
}

describe('refine: decision()', () => {
  it('names each node a decision decides about at the start of the graph, though no review fails and no decision is asked', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls } = scriptedTeam({ reviewerReplies: [PASS], judgeReplies: [roundAnswers('holds')] });
    expect((await runTeam(job, events)).outcome.status).toBe('pass');
    expect(judgeCalls).toHaveLength(0);
    expect(judgeEventsOf(events)).toHaveLength(0);
    expect(events.find((e) => e.kind === 'dag:start')).toMatchObject({ path: ['refine-test'], decisionNodes: ['write'] });

    const graph: LoopEvent[] = [];
    const sendsBack = dag({
      name: 'judged-send-back',
      nodes: {
        draft: {
          refine: review({ decision: decision(seat(new MockEngine(() => JSON.stringify(roundAnswers('holds'))), 'decision-mock'), { perFinding: false }) }),
          job: fnJob('draft', () => 'drafted'),
        },
        check: { needs: 'draft', sendsBackTo: ['draft'], job: fnJob('check', () => 'checked') },
      },
    });
    expect((await run(sendsBack, { cwd: workDir(), onEvent: (event) => graph.push(event) })).outcome.status).toBe('pass');
    expect(graph.find((e) => e.kind === 'dag:start')).toMatchObject({ decisionNodes: ['draft'] });
  });

  it('stops on holds at round two', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE(), REVISE()],
      judgeReplies: [roundAnswers('continue'), roundAnswers('holds')],
      perFinding: false,
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect(judgeCalls).toHaveLength(2);
    const judgeEvents = events.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
    expect(judgeEvents).toHaveLength(2);
    expect(judgeEvents[0]!.reason).toBe('the decision chose continue');
    expect(judgeEvents[1]!.reason).toBe('the decision chose holds');
  });

  it('fails at the cap with the decision still saying continue', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [roundAnswers('continue')],
      perFinding: false,
      cap: 2,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('fail');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('fail');
    // A cap of 2 is two refinements, so three builds and three
    // consultations, never more: the last one is told it is the last
    // round, and its continue fails the stage.
    expect(judgeCalls).toHaveLength(3);
    expect(JSON.parse(judgeCalls[1]!.prompt).state.when.lastRound).toBeUndefined();
    expect(JSON.parse(judgeCalls[2]!.prompt).state.when.lastRound).toBe(true);
    expect(judgeCalls.every((call) => JSON.parse(call.prompt).questions !== undefined)).toBe(true);
  });

  it('runs another round on a chosen continue, whatever a noul says, up to the cap', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls, reviewCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{
        ...roundAnswers('continue'),
        holds: { noul: 0.2 },
        worth_doing: { noul: 0.8 },
        worth_another_round: { noul: 0.49 },
      }],
      perFinding: false,
      cap: 3,
    });
    const result = await runTeam(job, events);
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('fail');
    // A cap of 3 is three refinements after the first draft, four rounds
    // in all. A stray noul answer does not outrank the chosen continue.
    expect(reviewCalls).toHaveLength(4);
    expect(judgeCalls).toHaveLength(4);
    const judgeEvents = events.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
    expect(judgeEvents.map((e) => e.route)).toEqual(['again', 'again', 'again', 'stop']);
    expect(judgeEvents[0]).toMatchObject({ reason: 'the decision chose continue', rule: 'stop_reason: continue' });
    expect(judgeEvents[0]!.status).toBeUndefined();
  });

  it('the decision event says the route, the rule and the status a stop gives the node', async () => {
    for (const [reply, rule, status] of [
      [roundAnswers('holds'), 'stop_reason: holds', 'pass'],
      [roundAnswers('not_converging'), 'stop_reason: not_converging', 'fail'],
    ] as const) {
      const events: LoopEvent[] = [];
      const { job } = scriptedTeam({ reviewerReplies: [REVISE()], judgeReplies: [reply], perFinding: false, cap: 3 });
      await runTeam(job, events);
      const judgeEvents = events.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
      expect(judgeEvents).toHaveLength(1);
      expect(judgeEvents[0], rule).toMatchObject({ route: 'stop', rule, status });
    }
    // A question set without `stop_reason` decides on the noul answers alone.
    const nouls: DecisionQuestions = {
      holds: { type: 'noul', instructions: 'Does it hold?', criteria: { true: 'It holds.', false: 'It does not.' } },
      worth_another_round: { type: 'noul', instructions: 'Is another round worth it?', criteria: { true: 'Yes.', false: 'No.' } },
    };
    const noulsEvents: LoopEvent[] = [];
    const { job: noulsJob } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{ holds: { noul: 0.1 }, worth_another_round: { noul: 0.15 } }],
      questions: nouls,
      cap: 3,
    });
    await runTeam(noulsJob, noulsEvents);
    const noulsJudged = noulsEvents.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
    expect(noulsJudged).toHaveLength(1);
    expect(noulsJudged[0]).toMatchObject({ route: 'stop', rule: 'worth_another_round: 0.15', status: 'fail' });
  });

  it('the custom question set reaches the decision verbatim', async () => {
    // Not just for reviewing code: a caller for a different use case (a
    // trading digest) writes its own wording, but keeps the `stop_reason`
    // convention so the runtime's routing still understands it.
    const events: LoopEvent[] = [];
    const customQuestions: DecisionQuestions = {
      stop_reason: {
        type: 'choice',
        instructions: 'Has the digest converged on the day\'s read? If not, continue.',
        criteria: { holds: 'The digest holds for a trader reading it once.', continue: 'Another pass is worth it.' },
      },
    };
    const { job, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{ stop_reason: { choice: 'holds', confidence: 0.9 } }],
      cap: 3,
      questions: customQuestions,
    });
    await runTeam(job, events);
    expect(judgeCalls).toHaveLength(1);
    const sent = JSON.parse(judgeCalls[0]!.prompt) as { questions: unknown };
    expect(sent.questions).toEqual(customQuestions);
  });

  it('records each decision answer as an event a person can read', async () => {
    const events: LoopEvent[] = [];
    const { job } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{
        ...roundAnswers('not_converging'),
        holds: { noul: 0.2 },
        worth_doing: { noul: 0.9 },
        worth_another_round: { noul: 0.8 },
      }],
      perFinding: false,
      cap: 3,
    });
    const result = await runTeam(job, events);
    const judgeEvents = events.filter((e): e is Extract<LoopEvent, { kind: 'refine:decision' }> => e.kind === 'refine:decision');
    expect(judgeEvents).toHaveLength(1);
    expect(judgeEvents[0]!.answers.stop_reason).toEqual({ choice: 'not_converging', confidence: 0.95 });
    expect(judgeEvents[0]!.reason).toBe('the decision chose not_converging');
    // F141: not_converging does not ship the review's rejection as a pass.
    // Another round would not fix it, so the stage stops there and fails.
    expect(result.outcome.status).toBe('fail');
  });

  it('ships on holds, ships on over_polishing, fails on not_converging: the stage stops instead of trying again', async () => {
    for (const [choice, expectedStatus] of [
      ['holds', 'pass'],
      ['over_polishing', 'pass'],
      ['not_converging', 'fail'],
    ] as const) {
      const events: LoopEvent[] = [];
      const { job } = scriptedTeam({
        reviewerReplies: [REVISE()],
        judgeReplies: [roundAnswers(choice)],
        perFinding: false,
        cap: 5,
      });
      const result = await runTeam(job, events);
      expect(result.outcome.status, `stop_reason: ${choice}`).toBe(expectedStatus);
    }
  });

  it('uses the default question set (stopQuestions) after one per-finding question when none is given', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE(), REVISE()],
      judgeReplies: [actOn(roundAnswers('continue')), perFinding(roundAnswers('holds'))],
      cap: 2,
    });
    await runTeam(job, events);
    // The per-finding scores go in the first call alone.
    const first = JSON.parse(judgeCalls[0]!.prompt) as { questions: Record<string, unknown> };
    const [id] = findingQuestions(judgeCalls[0]!);
    expect(Object.keys(first.questions)).toEqual([id]);
    expect(first.questions[id!]).toMatchObject({
      type: 'score',
      instructions: expect.stringContaining('fix this'),
      criteria: ['cosmetic', 'minor', 'impactful', 'blocking'],
    });
    // The round questions follow in the second call, which reads this
    // round's acted count in `when.actedOnThisRound`.
    const sent = JSON.parse(judgeCalls[1]!.prompt) as { questions: Record<string, unknown>; state: { when: Record<string, unknown> } };
    expect(sent.questions).toMatchObject(stopQuestions('the draft'));
    expect(Object.keys(sent.questions)).toEqual(Object.keys(stopQuestions()));
    expect(sent.state.when.actedOnThisRound).toBe(1);
    // Every round asks the same `score` over the ordered levels.
    const later = JSON.parse(judgeCalls[2]!.prompt) as { questions: Record<string, { type: string }> };
    const [laterId] = findingQuestions(judgeCalls[2]!);
    expect(later.questions[laterId!]).toMatchObject({ type: 'score' });
  });

  it('accepts a score answer in the shape the decision engines report', async () => {
    const events: LoopEvent[] = [];
    const { job, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{
        stop_reason: { choice: 'holds', confidence: 0.9 },
        // Each shape is the only answer its question gets: Jev's rating
        // number, Jev's probabilities keyed by criterion, and the OpenAI
        // Decisions API's list of one {label, probability} per level.
        readiness: { score: 3, confidence: 0.9 },
        risk: { confidence: 0.55, probabilities: { low: 0.3, high: 0.65 } },
        finish: {
          probabilities: [
            { value: 0, label: 'Unsafe to ship', probability: 0.05 },
            { value: 1, label: 'Needs another round', probability: 0.3 },
            { value: 2, label: 'Ships clean', probability: 0.65 },
          ],
        },
      }],
      questions: {
        stop_reason: {
          type: 'choice',
          instructions: 'Does the page hold?',
          criteria: { holds: 'It holds.', continue: 'Another pass is worth it.' },
        },
        readiness: {
          type: 'score',
          instructions: 'How ready is the page?',
          criteria: ['Unsafe to ship', 'Needs another round', 'Ships clean'],
        },
        risk: {
          type: 'score',
          instructions: 'How risky is shipping it?',
          criteria: ['low', 'high'],
        },
        finish: {
          type: 'score',
          instructions: 'How finished is the page?',
          criteria: ['Unsafe to ship', 'Needs another round', 'Ships clean'],
        },
      },
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect(judgeCalls).toHaveLength(1);
    expect(judgeEventsOf(events)[0]).toMatchObject({ route: 'stop', status: 'pass' });
  });
});

describe('refine: decision() decides each finding', () => {
  it('sends back only the findings the decision scores impactful, with their reason', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL, TONE, TITLE), PASS],
      judgeReplies: [perFinding()],
      cap: 3,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    // One round, two calls: the finding scores, then the round questions.
    expect(judgeCalls).toHaveLength(2);
    expect(findingQuestions(judgeCalls[0]!)).toHaveLength(3);
    // Every finding gets the same `score` question over the ordered levels.
    const sent = JSON.parse(judgeCalls[0]!.prompt) as { questions: Record<string, { type: string; instructions: string; criteria: unknown }> };
    for (const id of findingQuestions(judgeCalls[0]!)) {
      expect(sent.questions[id]).toMatchObject({ type: 'score', criteria: ['cosmetic', 'minor', 'impactful', 'blocking'] });
      expect(sent.questions[id]!.instructions).toContain('how impactful is it');
    }
    expect(writerCalls).toHaveLength(2);
    // Only the finding scored impactful goes back; the two scored cosmetic
    // stay held back.
    const feedback = writerCalls[1]!.prompt;
    expect(feedback).toContain(REAL.evidence);
    expect(feedback).toContain('a reader cannot tell who the page is for');
    expect(feedback).not.toContain(TONE.evidence);
    expect(feedback).not.toContain(TITLE.evidence);
    const [event] = judgeEventsOf(events);
    expect(event).toMatchObject({ route: 'again', rule: 'findings: 1 act, 2 held' });
    expect(event!.findings).toEqual(findingQuestions(judgeCalls[0]!).map((id, index) => ({
      id,
      decision: index === 0 ? 'act' : 'hold',
      level: index === 0 ? 'impactful' : 'cosmetic',
      confidence: 0.95,
      reason: index === 0 ? 'a reader cannot tell who the page is for' : 'a matter of taste',
    })));
  });

  it('ships the work as a pass when the decision holds every finding back in round 1, and they land on the list', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(TONE, TITLE)],
      judgeReplies: [perFinding()],
      cap: 3,
    });
    const result = await runTeam(job, events);
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome).toMatchObject({ status: 'pass', summary: 'the decision held every finding back' });
    // A held-back finding in any round is collected: the pass carries both
    // findings on the list a person reads before the work lands.
    expect(stageOutcome?.minorFindings).toMatchObject([
      { severity: 'nice-to-have', evidence: TONE.evidence, round: 1, decisionLevel: 'cosmetic', decisionConfidence: 0.95 },
      { severity: 'nice-to-have', evidence: TITLE.evidence, round: 1, decisionLevel: 'cosmetic', decisionConfidence: 0.95 },
    ]);
    expect(writerCalls).toHaveLength(1);
    expect(roundCalls(judgeCalls)).toHaveLength(1);
    expect(judgeEventsOf(events)[0]).toMatchObject({ route: 'stop', status: 'pass', rule: 'findings: 0 act, 2 held' });
  });

  it('tells the next round\'s reviewers what was held back and why, and keeps the held-back list in the decision\'s state', async () => {
    const events: LoopEvent[] = [];
    const secondReal = { ...REAL, evidence: 'REAL: the second section is empty' };
    const { job, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL, TONE), revise(secondReal, TITLE), PASS],
      judgeReplies: [perFinding()],
      cap: 4,
    });
    await runTeam(job, events);
    expect(reviewCalls).toHaveLength(3);
    expect(reviewCalls[0]!.prompt).not.toContain(TONE.evidence);
    // Round 1's skip reaches round 2's reviewers with the decision's reason.
    expect(reviewCalls[1]!.prompt).toContain(TONE.evidence);
    expect(reviewCalls[1]!.prompt).toContain('a matter of taste');
    expect(reviewCalls[1]!.prompt).not.toContain(REAL.evidence);
    expect(reviewCalls[2]!.prompt).toContain(TONE.evidence);
    expect(reviewCalls[2]!.prompt).toContain(TITLE.evidence);
    expect(roundCalls(judgeCalls)).toHaveLength(2);
    const states = roundCalls(judgeCalls).map((call) => (JSON.parse(call.prompt).state.when as { skipped?: unknown }).skipped);
    expect(states[0]).toBeUndefined();
    expect(states[1]).toMatchObject([
      { round: 1, finding: TONE, reason: 'a matter of taste' },
    ]);
  });

  it('asks the decision about a block, and a block it acts on goes back with its reason', async () => {
    const events: LoopEvent[] = [];
    const block = { severity: 'block', evidence: 'REAL: the page is empty' } as const;
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(block, TITLE), PASS],
      judgeReplies: [perFinding()],
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect(judgeCalls).toHaveLength(2);
    // The block keeps its severity in what the decision sees, and its score
    // can land on blocking, which clears a lower send-back bar.
    const sent = JSON.parse(judgeCalls[0]!.prompt) as { state: { how: { findings: { severity: string }[] } }; questions: Record<string, { instructions: string; criteria: unknown }> };
    expect(sent.state.how.findings[0]).toMatchObject({ severity: 'block' });
    const [blockId, titleId] = findingQuestions(judgeCalls[0]!);
    expect(sent.questions[blockId!]!.instructions).toContain(`Finding [block]: ${block.evidence}`);
    expect(sent.questions[blockId!]!.instructions).toContain('Blocking');
    expect(sent.questions[titleId!]!.instructions).toContain('Blocking');
    expect(writerCalls).toHaveLength(2);
    expect(writerCalls[1]!.prompt).toContain(block.evidence);
    expect(writerCalls[1]!.prompt).toContain('a reader cannot tell who the page is for');
    expect(writerCalls[1]!.prompt).not.toContain(TITLE.evidence);
    expect(judgeEventsOf(events)[0]).toMatchObject({ route: 'again', rule: 'findings: 1 act, 1 held' });
  });

  it('a decision still acting on a finding past the cap does not fail the run: it pauses for a person with the open findings', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL, TONE)],
      judgeReplies: [perFinding()],
      cap: 2,
    });
    const result = await runTeam(job, events);
    // One finding is acted on each round and the count never falls: the
    // spent cap asks a person instead of failing with a finding still open.
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(judgeCalls).toHaveLength(6);
    expect(writerCalls).toHaveLength(3);
    // The finding the decision scores cosmetic never reaches the writer.
    expect(writerCalls[1]!.prompt).toContain(REAL.evidence);
    expect(writerCalls[1]!.prompt).not.toContain(TONE.evidence);
    expect(writerCalls[2]!.prompt).not.toContain(TONE.evidence);
    // The question the person gets carries the round's open findings and
    // what the decision would do with each.
    const request = stageOutcome?.data as { input?: { material?: unknown } } | undefined;
    expect(request?.input?.material).toMatchObject({
      capPause: true,
      latestFindings: [{ evidence: REAL.evidence }, { evidence: TONE.evidence }],
      decided: [{ decision: 'act' }, { decision: 'hold' }],
    });
    expect(judgeEventsOf(events)[2]).toMatchObject({ route: 'stop', reason: expect.stringContaining('a person decides') });
  });

  it('a round-1 finding scored cosmetic is held back and the round stands', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(TONE), PASS],
      judgeReplies: [perFinding()],
      cap: 3,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    // The score landed on cosmetic: the finding stays with the decision, so
    // the round stands as a pass and the record keeps the call as `hold`.
    expect(writerCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(2);
    const [event] = judgeEventsOf(events);
    expect(event).toMatchObject({ route: 'stop', status: 'pass', rule: 'findings: 0 act, 1 held' });
    expect(event!.findings).toEqual([
      { id: 'finding-1', decision: 'hold', level: 'cosmetic', confidence: 0.95, reason: 'a matter of taste' },
    ]);
  });

  it('a finding the decision scores impactful goes back even when a reviewer tagged it nice-to-have', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL), revise(TONE), PASS],
      judgeReplies: [perFinding(), actOn()],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(3);
    // The decision's own score routes the finding, not the reviewer's tag: the
    // nice-to-have it scored impactful goes back to the writer.
    expect(writerCalls[2]!.prompt).toContain(TONE.evidence);
    expect(judgeEventsOf(events)[1]!.findings).toEqual([
      { id: 'finding-1', decision: 'act', level: 'impactful', confidence: 0.95, reason: 'worth a round' },
    ]);
  });

  it('from round 2 on, a finding the decision calls minor is collected instead of sent back, and the list stays on the pass that follows', async () => {
    const events: LoopEvent[] = [];
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [
        revise(REAL),
        revise({ ...REAL, evidence: 'REAL: the second section is empty' }, TONE),
        PASS,
      ],
      judgeReplies: [perFinding()],
      cap: 5,
    });
    const result = await run(job, { cwd: dir, recordTo: record, onEvent: (event) => events.push(event) });
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(3);
    expect(writerCalls[1]!.prompt).toContain(REAL.evidence);
    // Round 2's findings: the one the decision called impactful goes back; the
    // one it called minor is collected, not sent back.
    expect(writerCalls[2]!.prompt).toContain('the second section is empty');
    expect(writerCalls[2]!.prompt).not.toContain(TONE.evidence);
    expect(judgeCalls).toHaveLength(4);
    const event = judgeEventsOf(events)[1]!;
    expect(event).toMatchObject({ route: 'again', rule: 'findings: 1 act, 1 held' });
    expect(event.findings).toEqual([
      { id: 'finding-1', decision: 'act', level: 'impactful', confidence: 0.95, reason: 'a reader cannot tell who the page is for' },
      { id: 'finding-2', decision: 'hold', level: 'cosmetic', confidence: 0.95, reason: 'a matter of taste' },
    ]);
    expect(event.minorFindings).toMatchObject([
      { severity: 'nice-to-have', evidence: TONE.evidence, reviewer: expect.any(String), decisionLevel: 'cosmetic', decisionConfidence: 0.95 },
    ]);
    // Round 3's clean pass still carries the collected list: it is what a
    // person reads before the work lands, and it is in the saved record.
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.minorFindings).toMatchObject([
      { severity: 'nice-to-have', evidence: TONE.evidence, reviewer: expect.any(String), decisionReason: 'a matter of taste', decisionLevel: 'cosmetic', decisionConfidence: 0.95 },
    ]);
    const recorded = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as LoopEvent & Record<string, unknown>);
    const lastWrite = recorded.findLast((entry) => entry.kind === 'dag:node' && entry.node === 'write');
    expect((lastWrite!.outcome as Outcome).minorFindings).toMatchObject([{ evidence: TONE.evidence }]);
  });

  it('a confident over_polishing when every finding is held back lets the work stand as a pass, with the held list', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL), revise(TONE)],
      judgeReplies: [perFinding(), perFinding({ stop_reason: { choice: 'over_polishing' } })],
      cap: 5,
    });
    const result = await runTeam(job, events);
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome).toMatchObject({ status: 'pass', summary: 'the decision chose over_polishing' });
    expect(writerCalls).toHaveLength(2);
    const event = judgeEventsOf(events)[1]!;
    expect(event).toMatchObject({ route: 'stop', status: 'pass', rule: 'stop_reason: over_polishing' });
    expect(event.minorFindings).toMatchObject([{ severity: 'nice-to-have', evidence: TONE.evidence }]);
    expect(stageOutcome?.minorFindings).toMatchObject([{ severity: 'nice-to-have', evidence: TONE.evidence, reviewer: expect.any(String) }]);
  });

  it('a confident not_converging when every finding is held back lets the work stand as a pass, with the held list attached', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL), revise(TONE)],
      judgeReplies: [perFinding(), perFinding({ stop_reason: { choice: 'not_converging' } })],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome).toMatchObject({ status: 'pass' });
    expect(writerCalls).toHaveLength(2);
    const event = judgeEventsOf(events)[1]!;
    expect(event).toMatchObject({ route: 'stop', status: 'pass', rule: 'findings: 0 act, 1 held' });
    expect(event.minorFindings).toMatchObject([{ severity: 'nice-to-have', evidence: TONE.evidence }]);
    expect(stageOutcome?.minorFindings).toMatchObject([{ severity: 'nice-to-have', evidence: TONE.evidence, reviewer: expect.any(String) }]);
  });

  it('a stop answer still sends the work back when a finding is impactful', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls } = scriptedTeam({
      reviewerReplies: [
        revise(REAL),
        revise({ ...REAL, evidence: 'REAL: the second section is empty' }, TONE),
        PASS,
      ],
      judgeReplies: [perFinding(), perFinding({ stop_reason: { choice: 'not_converging' } })],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(3);
    expect(writerCalls[2]!.prompt).toContain('the second section is empty');
    expect(writerCalls[2]!.prompt).not.toContain(TONE.evidence);
    expect(judgeEventsOf(events)[1]).toMatchObject({ route: 'again' });
  });

  it('a finding scored under impactful from round 2 on lands on the collected list', async () => {
    const events: LoopEvent[] = [];
    const { job } = scriptedTeam({
      reviewerReplies: [revise(REAL), revise(TONE)],
      judgeReplies: [perFinding()],
      cap: 5,
    });
    const result = await runTeam(job, events);
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome).toMatchObject({ status: 'pass', summary: 'the decision held every finding back' });
    expect(stageOutcome?.minorFindings).toMatchObject([{ severity: 'nice-to-have', evidence: TONE.evidence, reviewer: expect.any(String) }]);
    expect(judgeEventsOf(events)[1]!.minorFindings).toMatchObject([{ evidence: TONE.evidence }]);
  });

  it('a custom question set routes on the whole round unless it opts in', async () => {
    const custom: DecisionQuestions = {
      stop_reason: {
        type: 'choice',
        instructions: 'Has the digest converged?',
        criteria: { holds: 'It holds.', continue: 'Another pass is worth it.' },
      },
    };
    const plain = scriptedTeam({
      reviewerReplies: [revise(REAL, TONE)],
      judgeReplies: [perFinding({ stop_reason: { choice: 'holds' } })],
      cap: 3,
      questions: custom,
    });
    const plainResult = await runTeam(plain.job, []);
    expect(JSON.parse(plain.judgeCalls[0]!.prompt).questions).toEqual(custom);
    expect((plainResult.outcome.data as Record<string, Outcome>).write?.status).toBe('pass');
    expect(plain.writerCalls).toHaveLength(1);

    const events: LoopEvent[] = [];
    const opted = scriptedTeam({
      reviewerReplies: [revise(REAL, TONE), PASS],
      judgeReplies: [perFinding({ stop_reason: { choice: 'holds' } })],
      cap: 3,
      questions: custom,
      perFinding: true,
    });
    await runTeam(opted.job, events);
    expect(findingQuestions(opted.judgeCalls[0]!)).toHaveLength(2);
    expect(JSON.parse(opted.judgeCalls[1]!.prompt).questions).toMatchObject(custom);
    expect(opted.writerCalls).toHaveLength(2);
    // Round 1 sends back only the finding the decision called impactful; the
    // one it called minor is held back.
    expect(opted.writerCalls[1]!.prompt).toContain(REAL.evidence);
    expect(opted.writerCalls[1]!.prompt).not.toContain(TONE.evidence);
  });

  it('a panel stage that sends work back hears what its decision held back', async () => {
    const writerCalls: AgentRequest[] = [];
    const checkCalls: AgentRequest[] = [];
    const replies = [revise(REAL, TONE), PASS];
    const writer = new MockEngine((req) => {
      writerCalls.push(req);
      writeFileSync(join(req.cwd!, 'page.md'), `draft ${writerCalls.length}`);
      return JSON.stringify({ status: 'pass', summary: 'wrote it' });
    });
    const checker = new MockEngine((req) => {
      const reply = replies[Math.min(checkCalls.length, replies.length - 1)];
      checkCalls.push(req);
      return JSON.stringify(reply);
    });
    const judgeEngine = new MockEngine((req) => JSON.stringify(perFinding()(req.prompt)));
    const job = workflow('panel-decision', {
      brief: 'Use case: a reader gets a clear, short page.\n\nWrite the page.',
      roles: { writer: seat(writer, 'writer-mock', ['Write']), checkers: [seat(checker, 'checker-mock', ['Read'])] },
      stages: [
        stage('write', { agent: 'writer', writes: 'page.md', refine: decision(seat(judgeEngine, 'decision-mock'), { cap: 3 }) }),
        stage('check', { needs: 'write', panel: 'checkers', sendsBackTo: 'write' }),
      ],
    });
    const result = await runTeam(job as ReturnType<typeof scriptedTeam>['job'], []);
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(2);
    expect(checkCalls).toHaveLength(2);
    expect(checkCalls[0]!.prompt).not.toContain(TONE.evidence);
    // The round-1 skip is told to the panel's next review, with its reason.
    expect(checkCalls[1]!.prompt).toContain(TONE.evidence);
    expect(checkCalls[1]!.prompt).toContain('a matter of taste');
  });
});

describe('refine: decision() with no cap', () => {
  it('runs until the decision stops it: continue twice, then holds, is three builds and a pass', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [roundAnswers('continue'), roundAnswers('continue'), roundAnswers('holds')],
      perFinding: false,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect((result.outcome.data as Record<string, Outcome>).write).toMatchObject({ status: 'pass', summary: 'the decision chose holds' });
    expect(writerCalls).toHaveLength(3);
    expect(judgeCalls).toHaveLength(3);
    const state = JSON.parse(judgeCalls[0]!.prompt).state.when as Record<string, unknown>;
    expect('cap' in state).toBe(false);
    expect(state.limit).toBe('No round limit: the rounds end when you stop them or the review passes.');
  });

  it('fails when the decision says not_converging', async () => {
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [roundAnswers('continue'), roundAnswers('not_converging')],
      perFinding: false,
    });
    const result = await runTeam(job, []);
    expect(result.outcome.status).toBe('fail');
    expect((result.outcome.data as Record<string, Outcome>).write?.status).toBe('fail');
    expect(writerCalls).toHaveLength(2);
    expect(judgeCalls).toHaveLength(2);
  });

  it('stops a reviewer that blocks every round on a new rare case when the decision calls the blocks minor', async () => {
    const events: LoopEvent[] = [];
    const rare = (what: string) => ({ severity: 'block', evidence: `rare: ${what}` }) as const;
    const real = { severity: 'block', evidence: 'REAL: the page never says who it is for' } as const;
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [
        revise(real, rare('a field limited to a list of values')),
        revise(rare('a schema nested in allOf')),
        revise(rare('a schema nested in anyOf')),
        revise(rare('anyOf inside allOf')),
        revise(rare('a schema nested in oneOf')),
        PASS,
      ],
      judgeReplies: [perFinding()],
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome).toMatchObject({ status: 'pass', summary: 'the decision held every finding back' });
    expect(stageOutcome?.minorFindings).toMatchObject([
      { evidence: 'rare: a field limited to a list of values', round: 1 },
      { evidence: 'rare: a schema nested in allOf', round: 2 },
    ]);
    expect(writerCalls).toHaveLength(2);
    expect(reviewCalls).toHaveLength(2);
    expect(roundCalls(judgeCalls)).toHaveLength(2);
    // Round 1's held-back finding stayed with the decision: the writer sees
    // only the block scored impactful, and the next round's reviewers are
    // told which block was held back, and why. The new round-2 block the
    // decision scored cosmetic did not go back either, and the run stood.
    expect(writerCalls[1]!.prompt).not.toContain('rare: a field limited to a list of values');
    expect(reviewCalls[1]!.prompt).toContain('rare: a field limited to a list of values');
    expect(reviewCalls[1]!.prompt).toContain('a matter of taste');
    const judgeEvents = judgeEventsOf(events);
    expect(judgeEvents.map((e) => e.rule)).toEqual(['findings: 1 act, 1 held', 'findings: 0 act, 1 held']);
    expect(judgeEvents[0]!.findings).toEqual([
      { id: 'finding-1', decision: 'act', level: 'impactful', confidence: 0.95, reason: 'a reader cannot tell who the page is for' },
      { id: 'finding-2', decision: 'hold', level: 'cosmetic', confidence: 0.95, reason: 'a matter of taste' },
    ]);
    expect(judgeEvents[1]).toMatchObject({ route: 'stop', status: 'pass', findings: [{ id: 'finding-1', decision: 'hold', level: 'cosmetic', confidence: 0.95, reason: 'a matter of taste' }] });
  });
});

describe('refine: decision() at its cap', () => {
  it('asks the decision about the last review, and holds makes the stage pass with the open findings recorded', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(TONE)],
      judgeReplies: [roundAnswers('continue'), roundAnswers('holds')],
      cap: 1,
      perFinding: false,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect((result.outcome.data as Record<string, Outcome>).write).toMatchObject({
      status: 'pass', summary: 'the decision chose holds', openFindings: [{ ...TONE, reviewer: expect.any(String) }],
    });
    // A cap of 1 is one refinement: two builds, and the decision reads both reviews.
    expect(writerCalls).toHaveLength(2);
    expect(judgeCalls).toHaveLength(2);
    expect(JSON.parse(judgeCalls[0]!.prompt).state.when.lastRound).toBeUndefined();
    const state = JSON.parse(judgeCalls[1]!.prompt).state.when as Record<string, unknown>;
    expect(state).toMatchObject({ round: 2, cap: 1, lastRound: true });
    expect(state.limit).toBe('This is the last round the cap of 1 allows (1 refinement after the first build): on a product decision, a change the person asks for buys exactly one more round; every other answer decides how this ends.');
    const event = judgeEventsOf(events)[1];
    expect(event).toMatchObject({ route: 'stop', status: 'pass', openFindings: [{ ...TONE, reviewer: expect.any(String) }] });
  });

  it('fails with the cap named when the decision says continue after the last review', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [roundAnswers('continue')],
      perFinding: false,
      cap: 1,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('fail');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('fail');
    expect(stageOutcome?.summary).toContain('the cap of 1');
    expect(writerCalls).toHaveLength(2);
    expect(judgeCalls).toHaveLength(2);
    expect(judgeEventsOf(events)[1]).toMatchObject({ route: 'stop', status: 'fail', reason: expect.stringContaining('the cap of 1') });
  });

  it('asks the decision about a block in the last round, and calling it minor lets the work stand with it recorded as open', async () => {
    const events: LoopEvent[] = [];
    const block = { severity: 'block', evidence: 'rare: a schema nested in anyOf' } as const;
    const { job, writerCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [revise(REAL), revise(block)],
      judgeReplies: [perFinding()],
      cap: 1,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('pass');
    expect((result.outcome.data as Record<string, Outcome>).write).toMatchObject({
      status: 'pass',
      summary: 'the decision held every finding back',
      openFindings: [{ ...block, reviewer: expect.any(String) }],
      minorFindings: [{ ...block, reviewer: expect.any(String) }],
    });
    expect(writerCalls).toHaveLength(2);
    expect(judgeCalls).toHaveLength(4);
    expect(JSON.parse(roundCalls(judgeCalls)[1]!.prompt).state.when).toMatchObject({ cap: 1, lastRound: true });
    expect(judgeEventsOf(events)[1]).toMatchObject({
      route: 'stop', status: 'pass', findings: [{ decision: 'hold', level: 'cosmetic', reason: 'a matter of taste' }], openFindings: [{ ...block, reviewer: expect.any(String) }],
    });
  });

});

describe('refine: a plain number', () => {
  it('sends a block finding back without a decision', async () => {
    const writerCalls: AgentRequest[] = [];
    const replies = [REVISE('block'), PASS];
    let reviews = 0;
    const writer = new MockEngine((req) => {
      writerCalls.push(req);
      writeFileSync(join(req.cwd!, 'page.md'), `draft ${writerCalls.length}`);
      return JSON.stringify({ status: 'pass', summary: 'wrote it' });
    });
    const reviewer = new MockEngine(() => JSON.stringify(replies[Math.min(reviews++, replies.length - 1)]));
    const job = workflow('refine-number', {
      brief: 'Use case: a reader gets a clear, short page.\n\nWrite the page.',
      roles: { writer: seat(writer, 'writer-mock', ['Write']), reviewer: [seat(reviewer, 'reviewer-mock', ['Read'])] },
      stages: [stage('write', { agent: 'writer', writes: 'page.md', reviewedBy: 'reviewer', refine: 2 })],
    });
    const events: LoopEvent[] = [];
    const result = await runTeam(job as ReturnType<typeof scriptedTeam>['job'], events);
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(2);
    expect(writerCalls[1]!.prompt).toContain('fix this');
    expect(judgeEventsOf(events)).toHaveLength(0);
  });
});

describe('refine: a failed decision stops the rounds', () => {
  it('a decision whose own call fails pauses the stage with the engine error it kept, and spends no build on it', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [() => {
        throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
      }],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('ENGINE');
    expect(stageOutcome?.error?.message).toContain('402');
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(1);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'call failed' });
    expect(event.failure).toMatchObject({ code: 'ENGINE', message: expect.stringContaining('402') });
    const request = judgeRequestBeforeCall(events);
    // The first ask of the round is the per-finding scores.
    expect(Object.keys(request.questions)).toEqual(['finding-1']);
  });

  it('a reply that does not parse pauses the stage with a validation error, and spends no build on it', async () => {
    const events: LoopEvent[] = [];
    const judgeCalls: AgentRequest[] = [];
    const { job, writerCalls, reviewCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [],
      judgeEngine: new MockEngine((req) => {
        judgeCalls.push(req);
        return { text: 'prose is not a JSON answers object' };
      }),
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('VALIDATION');
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(1);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'unreadable reply' });
    expect(event.failure?.code).toBe('VALIDATION');
    expect(event.effective?.model).toBe('decision-mock');
    const request = judgeRequestBeforeCall(events);
    expect(Object.keys(request.questions)).toEqual(['finding-1']);
  });

  it('a reply that holds none of the required answers pauses the stage and names the questions it was asked', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{}],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('VALIDATION');
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(1);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'missing answers' });
    // An empty reply fails the first call: the finding score is what it missed.
    expect(event.failure?.message).toContain('finding-1');
    expect(event.failure?.message).not.toContain('stop_reason');
    expect(event.effective?.model).toBe('decision-mock');
    const request = judgeRequestBeforeCall(events);
    expect(Object.keys(request.questions)).toEqual(['finding-1']);
  });

  it('a reply that answers only some questions pauses the stage, naming the ones it missed', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{ 'finding-1': { score: 2, confidence: 0.9, reason: 'real' } }],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('VALIDATION');
    // A partial reply is not a decision: no build and no review followed it.
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    // The finding score answered the first call; the round call is what paused.
    expect(judgeCalls).toHaveLength(2);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'missing answers' });
    for (const key of ['product_decision', 'stop_reason']) {
      expect(event.failure?.message).toContain(key);
    }
    expect(event.failure?.message).not.toContain('finding-1');
    expect(judgeRequestBeforeCall(events)).toBeDefined();
  });

  it('a reply that answers every round question but not the generated finding question pauses the stage', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [roundAnswers('holds')],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('VALIDATION');
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(1);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'missing answers' });
    expect(event.failure?.message).toContain('finding-1');
    expect(event.failure?.message).not.toContain('stop_reason');
    expect(judgeRequestBeforeCall(events)).toBeDefined();
  });

  it('a reply whose answer does not fit its question pauses the stage instead of routing on it', async () => {
    const events: LoopEvent[] = [];
    const { job, writerCalls, reviewCalls, judgeCalls } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [{
        ...roundAnswers('holds'),
        product_decision: { noul: 'high' },
        'finding-1': { choice: 'maybe' },
      }],
      cap: 5,
    });
    const result = await runTeam(job, events);
    expect(result.outcome.status).toBe('paused');
    const stageOutcome = (result.outcome.data as Record<string, Outcome>).write;
    expect(stageOutcome?.status).toBe('paused');
    expect(stageOutcome?.error?.code).toBe('VALIDATION');
    expect(writerCalls).toHaveLength(1);
    expect(reviewCalls).toHaveLength(1);
    expect(judgeCalls).toHaveLength(1);
    const event = judgeEventsOf(events)[0]!;
    expect(event).toMatchObject({ route: 'stop', status: 'paused', rule: 'missing answers' });
    // The malformed finding answer fails the first call: the round
    // questions are never asked.
    expect(event.failure?.message).toContain('finding-1');
    expect(event.failure?.message).not.toContain('product_decision');
    expect(judgeRequestBeforeCall(events)).toBeDefined();
  });

  it('the record holds what the decision was asked before the call: packet, every question, the seat model', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const { job } = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [perFinding({ stop_reason: { choice: 'holds' } })],
      cap: 5,
    });
    const result = await run(job, { cwd: dir, recordTo: record });
    expect(result.outcome.status).toBe('pass');
    const events = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as LoopEvent & Record<string, unknown>);
    const requests = events.filter((e) => e.kind === 'refine:decision-request');
    // The round's two asks are each recorded before their own call: the
    // finding scores, then the round questions.
    expect(requests).toHaveLength(2);
    const request = requests[0]!;
    const judgeStart = events.findIndex((e) => e.kind === 'job:start' && e.label === 'refine:decision');
    expect(events.indexOf(request)).toBeLessThan(judgeStart);
    expect((request.packet as { when: { round: number } }).when.round).toBe(1);
    expect(Object.keys(request.questions as object)).toEqual(['finding-1']);
    expect(Object.keys(requests[1]!.questions as object).sort()).toEqual(
      [...Object.keys(stopQuestions())].sort());
    expect((request!.seat as { model: string }).model).toBe('decision-mock');
    expect(request!.identity).toMatch(/^[0-9a-f]{64}$/);
    const judged = events.find((e) => e.kind === 'refine:decision') as
      (Extract<LoopEvent, { kind: 'refine:decision' }> & { effective?: { model?: string } }) | undefined;
    expect(judged?.effective?.model).toBe('decision-mock');
  });

  it('the request identity is the question set\'s: two asks of the same questions under the same rules share it, whatever the brief', async () => {
    const identityOf = async (brief: string) => {
      const events: LoopEvent[] = [];
      const { job } = scriptedTeam({
        reviewerReplies: [REVISE()],
        judgeReplies: [perFinding({ stop_reason: { choice: 'holds' } })],
        cap: 5,
        brief,
      });
      await runTeam(job, events);
      return events.find((e) => e.kind === 'refine:decision-request')!.identity;
    };
    const a = await identityOf('Use case: a reader gets a short page.\n\nWrite the page.');
    const b = await identityOf('Use case: a different brief entirely, one that rambles on at length.\n\nWrite the page.');
    expect(a).toBe(b);
  });

  it('a resume after a paused decision failure re-asks the decision at the same round over the same panel, and builds nothing first', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const failing = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [() => {
        throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
      }],
      cap: 5,
    });
    const first = await run(failing.job, { cwd: dir, recordTo: record });
    expect(first.outcome.status).toBe('paused');
    expect(failing.writerCalls).toHaveLength(1);
    expect(failing.reviewCalls).toHaveLength(1);
    expect(failing.judgeCalls).toHaveLength(1);

    const repaired = scriptedTeam({
      reviewerReplies: [REVISE()],
      judgeReplies: [perFinding({ stop_reason: { choice: 'holds' } })],
      cap: 5,
    });
    const second = await run(repaired.job, { cwd: dir, recordTo: record, resume: true });
    expect(second.outcome.status).toBe('pass');
    // The completed review panel stands; nothing builds or re-reviews
    // before the decision is re-asked for the same round — the finding scores
    // and the round questions, at round 1 again.
    expect(repaired.writerCalls).toHaveLength(0);
    expect(repaired.reviewCalls).toHaveLength(0);
    expect(repaired.judgeCalls).toHaveLength(2);
    expect(JSON.parse(repaired.judgeCalls[0]!.prompt).state.when.round).toBe(1);

    const events = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as LoopEvent & Record<string, unknown>);
    const lastStart = events.map((e, i) => [e, i] as const)
      .filter(([e]) => e.kind === 'run:start').at(-1)![1];
    const calls = events.slice(lastStart).filter((e) => e.kind === 'engine:usage');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((e) => (e as { model?: string }).model === 'decision-mock')).toBe(true);
  });

  it('a send-back whose decision call fails pauses the graph, and the resume re-asks the decision for the same send-back without re-running a node', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    let builds = 0;
    let checks = 0;
    let closes = 0;
    const build = (judgeEngine: MockEngine) => dag({
      name: 'send-back-decision',
      nodes: {
        write: {
          refine: review({ decision: decision(seat(judgeEngine, 'decision-mock'), { perFinding: false }) }),
          job: fnJob('write', () => { builds += 1; return 'wrote'; }),
        },
        check: {
          needs: 'write',
          sendsBackTo: ['write'],
          job: fnJob('check', () => {
            checks += 1;
            return revisionRequest({ target: 'write', reason: 'not yet', findings: [{ severity: 'should-fix', evidence: 'fix this' }] });
          }),
        },
        close: { needs: 'check', job: fnJob('close', () => { closes += 1; return 'closed'; }) },
      },
    });
    const failing = new MockEngine(() => {
      throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
    });
    const first = await run(build(failing), { cwd: dir, recordTo: record });
    expect(first.outcome.status).toBe('paused');
    const checkOutcome = (first.outcome.data as Record<string, Outcome>).check;
    expect(checkOutcome?.error?.code).toBe('ENGINE');
    expect(checkOutcome?.error?.message).toContain('402');
    // The failed decision spent no build and no extra review.
    expect(builds).toBe(1);
    expect(checks).toBe(1);
    expect(closes).toBe(0);

    const judgeCalls: AgentRequest[] = [];
    const repaired = new MockEngine((req) => {
      judgeCalls.push(req);
      return JSON.stringify(roundAnswers('holds'));
    });
    const second = await run(build(repaired), { cwd: dir, recordTo: record, resume: true });
    expect(second.outcome.status).toBe('pass');
    // The decision is asked again for the same send-back round; nothing builds
    // or re-checks before it answers, and its holds lets the work stand.
    expect(judgeCalls).toHaveLength(1);
    expect(JSON.parse(judgeCalls[0]!.prompt).state.when.round).toBe(1);
    expect(builds).toBe(1);
    expect(checks).toBe(1);
    expect(closes).toBe(1);
  });

  it('a finished step\'s data survives a decision pause: the dependent step receives it unchanged on resume', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const email = 'dev@example.com';
    const ran = { writes: 0, checks: 0, closes: 0 };
    let received: unknown;
    const build = (judgeEngine: MockEngine) => dag({
      name: 'send-back-data',
      nodes: {
        write: {
          refine: review({ decision: decision(seat(judgeEngine, 'decision-mock'), { perFinding: false }) }),
          job: fnJob('write', () => { ran.writes += 1; return { status: 'pass', data: email }; }),
        },
        check: {
          needs: 'write',
          sendsBackTo: ['write'],
          job: fnJob('check', () => {
            ran.checks += 1;
            return revisionRequest({ target: 'write', reason: 'not yet', findings: [{ severity: 'should-fix', evidence: 'fix this' }] });
          }),
        },
        close: {
          needs: ['write', 'check'],
          job: fnJob('close', (ctx) => { ran.closes += 1; received = ctx.needs?.write?.data; }),
        },
      },
    });
    const failing = new MockEngine(() => {
      throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
    });
    const first = await run(build(failing), { cwd: dir, recordTo: record });
    expect(first.outcome.status).toBe('paused');
    expect(ran).toEqual({ writes: 1, checks: 1, closes: 0 });

    const repaired = new MockEngine(() => JSON.stringify(roundAnswers('holds')));
    const second = await run(build(repaired), { cwd: dir, recordTo: record, resume: true });
    expect(second.outcome.status).toBe('pass');
    expect(ran).toEqual({ writes: 1, checks: 1, closes: 1 });
    expect(received).toBe(email);
  });

  it('a raw finding from a function step reaches every re-asked decision whole and stays out of every recorded request', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const email = 'dev@example.com';
    const token = 'sk-live-secret123xyz';
    const prompts: string[] = [];
    // A function step's finding is never scrubbed on capture, so only a scrub
    // of the saved rounds could change what a re-asked decision reads.
    const build = (judgeEngine: MockEngine) => dag({
      name: 'send-back-secret',
      nodes: {
        write: {
          refine: review({ decision: decision(seat(judgeEngine, 'decision-mock'), { perFinding: false }) }),
          job: fnJob('write', () => ({ status: 'pass', data: 'draft' })),
        },
        check: {
          needs: 'write',
          sendsBackTo: ['write'],
          job: fnJob('check', () => revisionRequest({ target: 'write', reason: 'not yet', findings: [{ severity: 'should-fix', evidence: `mail ${email} with ${token}` }] })),
        },
      },
    });
    const failing = () => new MockEngine((req) => {
      prompts.push(req.prompt);
      throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
    });
    expect((await run(build(failing()), { cwd: dir, recordTo: record })).outcome.status).toBe('paused');
    expect((await run(build(failing()), { cwd: dir, recordTo: record, resume: true })).outcome.status).toBe('paused');
    const repaired = new MockEngine((req) => { prompts.push(req.prompt); return JSON.stringify(roundAnswers('holds')); });
    expect((await run(build(repaired), { cwd: dir, recordTo: record, resume: true })).outcome.status).toBe('pass');

    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) {
      expect(prompt).toContain(email);
      expect(prompt).toContain(token);
    }
    const requests = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e.kind === 'refine:decision-request');
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      const kept = JSON.stringify(request);
      expect(kept).not.toContain(email);
      expect(kept).not.toContain(token);
    }
  });

  it('the recorded request scrubs an injected env value and a secret shape out of the packet it keeps', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const { job } = scriptedTeam({
      reviewerReplies: [{ status: 'revise', summary: 'one finding', findings: [{ severity: 'should-fix', evidence: 'the deploy token is missing' }] }],
      judgeReplies: [perFinding(roundAnswers('holds'))],
      cap: 5,
      brief: 'Use case: deploy with key supersecretvalue and token sk-ant-secret123xyz.',
    });
    const result = await run(withEnv({ JUDGE_API_KEY: 'supersecretvalue' }, job), { cwd: dir, recordTo: record });
    expect(result.outcome.status).toBe('pass');
    const events = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const request = events.find((e) => e.kind === 'refine:decision-request')!;
    const kept = JSON.stringify(request);
    expect(kept).not.toContain('supersecretvalue');
    expect(kept).not.toContain('sk-ant-secret123xyz');
    // The brief itself is not sent: the finding carries the line it touches,
    // scrubbed like everything else in the recorded packet.
    const finding = (request.packet as { how: { findings: { brief?: string }[] } }).how.findings[0];
    expect(finding?.brief).toContain('deploy with key [redacted] and token [redacted]');
  });

  it('a secret in the work survives a paused decision and stays out of every recorded request', async () => {
    const dir = workDir();
    const record = join(dir, 'record.jsonl');
    const email = 'dev@example.com';
    const token = 'sk-live-secret123xyz';
    const draftText = `the draft quotes ${email} and ${token}`;
    const finding = { severity: 'should-fix', evidence: `mail ${email} with ${token}` } as const;
    const team = (judgeReplies: readonly unknown[]) => scriptedTeam({
      reviewerReplies: [revise(finding)],
      judgeReplies,
      draftText,
      cap: 5,
    });
    const fails = (): never => {
      throw new EngineError({ kind: 'billing', message: 'HTTP 402: no credits left on the account' });
    };
    const first = team([fails]);
    const one = await run(first.job, { cwd: dir, recordTo: record });
    expect(one.outcome.status).toBe('paused');
    expect(first.writerCalls).toHaveLength(1);
    expect(first.reviewCalls).toHaveLength(1);
    expect(first.judgeCalls).toHaveLength(1);

    const second = team([fails]);
    const two = await run(second.job, { cwd: dir, recordTo: record, resume: true });
    expect(two.outcome.status).toBe('paused');
    // The saved panel stands: nothing builds or re-reviews, and the decision
    // is asked again at the same round.
    expect(second.writerCalls).toHaveLength(0);
    expect(second.reviewCalls).toHaveLength(0);
    expect(second.judgeCalls).toHaveLength(1);

    const third = team([perFinding({ stop_reason: { choice: 'holds' } })]);
    const three = await run(third.job, { cwd: dir, recordTo: record, resume: true });
    expect(three.outcome.status).toBe('pass');
    expect(third.writerCalls).toHaveLength(0);
    expect(third.reviewCalls).toHaveLength(0);
    expect(third.judgeCalls).toHaveLength(2);

    // Each re-ask went over the state the first call read: the second and
    // third runs' first requests are the first's, draft and finding unchanged.
    expect(second.judgeCalls[0]!.prompt).toBe(first.judgeCalls[0]!.prompt);
    expect(third.judgeCalls[0]!.prompt).toBe(first.judgeCalls[0]!.prompt);
    const sent = JSON.parse(first.judgeCalls[0]!.prompt).state as {
      when: { round: number }; what: { draft: string };
      how: { findings: readonly { evidence: string }[] };
    };
    expect(sent.when.round).toBe(1);
    expect(sent.what.draft).toBe(draftText);
    // The reviewer's reply is scrubbed when it is captured, so the finding
    // the decision reads is the one the record keeps.
    expect(sent.how.findings[0]!.evidence).toBe('mail [redacted] with [redacted]');

    // Four asks, four recorded requests — the two failed runs paused on the
    // finding call, the passing one asked it and the round questions — and
    // no request event holds either secret.
    const requests = readFileSync(record, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e.kind === 'refine:decision-request');
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      const kept = JSON.stringify(request);
      expect(kept).not.toContain(email);
      expect(kept).not.toContain(token);
    }
  });
});

describe('an unsure finding rides the send-back', () => {
  const SURE = { severity: 'block', evidence: 'SURE: a write the read skips is lost' } as const;
  const UNSURE = { severity: 'block', evidence: 'UNSURE: the README line may be stale' } as const;
  /** finding-1 is confidently blocking; every other finding's answer sits under the hand-off floor. */
  const unsureJudge = (prompt: string) => {
    const { questions } = JSON.parse(prompt) as { questions: Record<string, unknown> };
    const answers: Record<string, unknown> = { ...roundAnswers('continue') };
    for (const key of Object.keys(questions)) {
      if (!key.startsWith('finding-')) continue;
      answers[key] = key === 'finding-1'
        ? { score: 3, confidence: 0.95, reason: 'data loss' }
        : { score: 3, confidence: 0.5, reason: 'it may not matter' };
    }
    return answers;
  };

  it('through the dag path the builder reads both findings, the unsure one marked, and no person is asked', async () => {
    const writerCalls: string[] = [];
    const judgeCalls: AgentRequest[] = [];
    let checks = 0;
    const writer = new MockEngine((req) => {
      writerCalls.push(req.prompt);
      writeFileSync(join(req.cwd!, 'page.md'), `draft ${writerCalls.length}`);
      return 'wrote';
    });
    const judgeEngine = new MockEngine((req) => {
      judgeCalls.push(req);
      return JSON.stringify(unsureJudge(req.prompt));
    });
    const job = dag({
      name: 'unsure-send-back',
      nodes: {
        write: {
          refine: review({ decision: decision(seat(judgeEngine, 'decision-mock')) }),
          job: agentJob({ engine: writer, prompt: 'Write the page.', consumeFeedback: true }),
        },
        check: {
          needs: 'write',
          sendsBackTo: ['write'],
          job: fnJob('check', () => {
            checks += 1;
            return checks === 1
              ? revisionRequest({ target: 'write', reason: 'not yet', findings: [SURE, UNSURE] })
              : ({ status: 'pass' } as const);
          }),
        },
      },
    });
    const events: LoopEvent[] = [];
    const result = await run(job, { cwd: workDir(), onEvent: (event) => events.push(event) });
    expect(result.outcome.status).toBe('pass');
    // The unsure finding went back beside the one the decision is sure of:
    // the builder reads its evidence, its reason, and the mark that the
    // call was unsure.
    expect(writerCalls).toHaveLength(2);
    expect(writerCalls[1]).toContain(SURE.evidence);
    expect(writerCalls[1]).toContain(UNSURE.evidence);
    expect(writerCalls[1]).toContain('unsure');
    expect(writerCalls[1]).toContain('0.50');
    expect(writerCalls[1]).toContain('it may not matter');
    // The event and the packet's acted count agree on 2.
    const judged = judgeEventsOf(events)[0]!;
    expect(judged).toMatchObject({ route: 'again', rule: 'findings: 2 act, 0 held' });
    expect(judged.findings).toEqual([
      { id: 'finding-1', decision: 'act', level: 'blocking', confidence: 0.95, reason: 'data loss' },
      { id: 'finding-2', decision: 'act', level: 'blocking', confidence: 0.5, reason: 'it may not matter' },
    ]);
    const roundCall = JSON.parse(judgeCalls[1]!.prompt) as { state: { when: Record<string, unknown> } };
    expect(roundCall.state.when.actedOnThisRound).toBe(2);
  });

  it('through the dag path with a spent cap, a later packet\'s history counts the unsure send-back too', async () => {
    const writerCalls: string[] = [];
    const judgeCalls: AgentRequest[] = [];
    let checks = 0;
    const writer = new MockEngine((req) => {
      writerCalls.push(req.prompt);
      writeFileSync(join(req.cwd!, 'page.md'), `draft ${writerCalls.length}`);
      return 'wrote';
    });
    const judgeEngine = new MockEngine((req) => {
      judgeCalls.push(req);
      return JSON.stringify(unsureJudge(req.prompt));
    });
    const job = dag({
      name: 'unsure-send-back-capped',
      nodes: {
        write: {
          refine: review({ decision: decision(seat(judgeEngine, 'decision-mock'), { cap: 1 }) }),
          job: agentJob({ engine: writer, prompt: 'Write the page.', consumeFeedback: true }),
        },
        check: {
          needs: 'write',
          sendsBackTo: ['write'],
          job: fnJob('check', () => {
            checks += 1;
            return checks === 1
              ? revisionRequest({ target: 'write', reason: 'not yet', findings: [SURE, UNSURE] })
              : checks === 2
                ? revisionRequest({ target: 'write', reason: 'one remains', findings: [SURE] })
                : ({ status: 'pass' } as const);
          }),
        },
      },
    });
    const events: LoopEvent[] = [];
    const result = await run(job, { cwd: workDir(), onEvent: (event) => events.push(event) });
    expect(result.outcome.status).toBe('pass');
    expect(writerCalls).toHaveLength(3);
    // Round 1 sent the unsure finding back beside the confident one; the
    // granted round's builder still reads what was sent back at the cap.
    expect(writerCalls[1]).toContain(SURE.evidence);
    expect(writerCalls[1]).toContain(UNSURE.evidence);
    expect(writerCalls[1]).toContain('unsure');
    expect(writerCalls[2]).toContain(SURE.evidence);
    const judged = judgeEventsOf(events);
    expect(judged).toHaveLength(2);
    expect(judged[0]).toMatchObject({ route: 'again', rule: 'findings: 2 act, 0 held' });
    // The spent cap grants round 3 because the acted count fell, and the
    // unsure send-back is part of the count it fell from.
    expect(judged[1]).toMatchObject({
      route: 'again',
      rule: 'findings: 1 act, 0 held',
      reason: expect.stringContaining('the cap of 1 is spent, and the findings acted on fell from 2 to 1'),
    });
    // The packet the round-2 ask read agrees: this round acted on one, and
    // round 1's history entry counts both findings it sent back.
    const roundCall = JSON.parse(roundCalls(judgeCalls)[1]!.prompt) as {
      state: { when: Record<string, unknown> };
    };
    expect(roundCall.state.when.lastRound).toBe(true);
    expect(roundCall.state.when.actedOnThisRound).toBe(1);
    expect(roundCall.state.when.rounds).toEqual([expect.objectContaining({ round: 1, acted: 2 })]);
  });

  it('an unsure finding still counts when a spent cap weighs the grant: packet, event and history agree', async () => {
    const team = scriptedTeam({
      cap: 1,
      reviewerReplies: [
        revise(REAL, TONE, TITLE),
        revise(SURE, UNSURE),
        PASS,
      ],
      judgeReplies: [(prompt: string) => {
        const { state, questions } = JSON.parse(prompt) as {
          state: { when: { round: number } };
          questions: Record<string, unknown>;
        };
        const answers: Record<string, unknown> = { ...roundAnswers('continue') };
        for (const key of Object.keys(questions)) {
          if (!key.startsWith('finding-')) continue;
          // Round 1 acts on all three; round 2 acts on the confident one,
          // and the unsure one rides with it.
          answers[key] = state.when.round === 2 && key !== 'finding-1'
            ? { score: 3, confidence: 0.5, reason: 'it may not matter' }
            : { score: 3, confidence: 0.95, reason: 'worth a round' };
        }
        return answers;
      }],
    });
    const events: LoopEvent[] = [];
    const result = await run(team.job, { cwd: workDir(), onEvent: (event) => events.push(event) });
    expect(result.outcome.status).toBe('pass');
    expect(team.writerCalls).toHaveLength(3);
    // The builder's last send-back carries both findings, the unsure one marked.
    expect(team.writerCalls[2]!.prompt).toContain(SURE.evidence);
    expect(team.writerCalls[2]!.prompt).toContain(UNSURE.evidence);
    expect(team.writerCalls[2]!.prompt).toContain('unsure');
    // The last round the cap allowed was granted on the falling acted count:
    // 2 findings sent back, the unsure one counted.
    const judged = judgeEventsOf(events);
    expect(judged).toHaveLength(2);
    expect(judged[1]).toMatchObject({
      route: 'again',
      rule: 'findings: 2 act, 0 held',
      reason: expect.stringContaining('the cap of 1 is spent, and the findings acted on fell from 3 to 2'),
    });
    // The packet the round-2 ask read names the same count, and the rounds
    // history it carried names round 1's.
    const roundCall = JSON.parse(roundCalls(team.judgeCalls)[1]!.prompt) as {
      state: { when: Record<string, unknown> };
    };
    expect(roundCall.state.when.actedOnThisRound).toBe(2);
    expect(roundCall.state.when.rounds).toEqual([expect.objectContaining({ round: 1, acted: 3 })]);
  });

  it('a saved pending finding is still settled by the person who was asked: unnamed held, named act sent back', async () => {
    const pauseTeam = {
      reviewerReplies: [revise(UNSURE)],
      judgeReplies: [(prompt: string) => {
        const { questions } = JSON.parse(prompt) as { questions: Record<string, unknown> };
        const answers: Record<string, unknown> = {
          ...roundAnswers('continue'),
          stop_reason: { choice: 'none_applies', confidence: 0.9 },
        };
        for (const key of Object.keys(questions)) {
          if (key.startsWith('finding-')) answers[key] = { score: 3, confidence: 0.5, reason: 'it may not matter' };
        }
        return answers;
      }],
    };
    // What an older run saved beside the question: the unsure call sat as
    // `pending` on the asked calls.
    const asSavedBefore = (file: string) => {
      const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => {
        const event = JSON.parse(line) as { kind?: string; data?: { state?: { decided?: { decision: string }[] } } };
        const decided = event.kind === 'interaction:checkpoint' ? event.data?.state?.decided : undefined;
        if (Array.isArray(decided)) for (const item of decided) item.decision = 'pending';
        return JSON.stringify(event);
      });
      writeFileSync(file, `${lines.join('\n')}\n`);
    };
    const pausedRequest = async (callbacks: ReturnType<typeof createCallbackClient>) => {
      const [request] = await callbacks.listPending();
      expect(request).toBeDefined();
      return request!;
    };
    const answer = async (
      callbacks: ReturnType<typeof createCallbackClient>,
      request: Awaited<ReturnType<typeof pausedRequest>>,
      response: JsonObject,
    ) => {
      const claim = await callbacks.claim(request.requestId, 'person');
      expect(claim).toMatchObject({ ok: true });
      if (!claim.ok) throw new Error('claim refused');
      expect(await callbacks.submit(request.requestId, claim.claimToken, 'person', request.digest, response))
        .toMatchObject({ ok: true });
    };

    // An answer that names no finding holds the saved pending one: nothing
    // is re-built, re-reviewed or re-asked, and the held finding reaches
    // minorFindings for the person who reads the run before it lands.
    {
      const dir = workDir();
      const record = join(dir, 'record.jsonl');
      const callbacks = createCallbackClient();
      const first = scriptedTeam(pauseTeam);
      expect((await run(first.job, { cwd: dir, recordTo: record, callbacks })).outcome.status).toBe('paused');
      asSavedBefore(record);
      const second = scriptedTeam(pauseTeam);
      expect((await run(second.job, { cwd: dir, recordTo: record, resume: true, callbacks })).outcome.status).toBe('paused');
      await answer(callbacks, await pausedRequest(callbacks), { feedback: {}, prompt: 'Ship it as it stands.' });
      const third = scriptedTeam({ ...pauseTeam, reviewerReplies: [] });
      const done = await run(third.job, { cwd: dir, recordTo: record, resume: true, callbacks });
      expect(done.outcome.status).toBe('pass');
      expect(third.writerCalls).toHaveLength(0);
      expect(third.reviewCalls).toHaveLength(0);
      expect(third.judgeCalls).toHaveLength(0);
      const data = done.outcome.data as Record<string, { minorFindings?: { evidence: string }[] }>;
      expect(data.write?.minorFindings).toEqual([
        expect.objectContaining({ evidence: UNSURE.evidence, decisionLevel: 'blocking', decisionConfidence: 0.5, decisionReason: 'it may not matter' }),
      ]);
    }

    // An answer that names the saved pending finding `act` sends it to the
    // builder with its unsure call still on it; the round it buys is built
    // and reviewed fresh, and the decision is never re-asked about the saved one.
    {
      const dir = workDir();
      const record = join(dir, 'record.jsonl');
      const callbacks = createCallbackClient();
      const first = scriptedTeam(pauseTeam);
      expect((await run(first.job, { cwd: dir, recordTo: record, callbacks })).outcome.status).toBe('paused');
      asSavedBefore(record);
      const second = scriptedTeam(pauseTeam);
      expect((await run(second.job, { cwd: dir, recordTo: record, resume: true, callbacks })).outcome.status).toBe('paused');
      await answer(callbacks, await pausedRequest(callbacks), {
        feedback: { findings: { 'finding-1': 'act' } },
        prompt: 'Send the README line back.',
      });
      const third = scriptedTeam({ ...pauseTeam, reviewerReplies: [PASS], draftText: 'revised' });
      const done = await run(third.job, { cwd: dir, recordTo: record, resume: true, callbacks });
      expect(done.outcome.status).toBe('pass');
      expect(third.writerCalls).toHaveLength(1);
      expect(third.writerCalls[0]!.prompt).toContain(UNSURE.evidence);
      expect(third.writerCalls[0]!.prompt).toContain('unsure');
      expect(third.writerCalls[0]!.prompt).toContain('Send the README line back.');
      expect(third.reviewCalls).toHaveLength(1);
      expect(third.judgeCalls).toHaveLength(0);
    }
  });
});
