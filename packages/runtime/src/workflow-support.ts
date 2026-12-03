import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { cloneFrozenJson, type JsonObject } from '@obversa/api';
import { ROUNDS, STALE_UNTIL } from './core/context.js';
import { checkpointInteraction, savedInteraction } from './core/interaction.js';
import { agentJob } from './core/job.js';
import { LoopError } from './core/errors.js';
import { seatIdentity, seatList } from './core/seat.js';
import type { Job, JobContext } from './core/types.js';
import type { SeatChoice, TeamSeat } from '@obversa/api';
import { INVALID_TEAM_DECISION, outcomeFromAgentText } from './workflow-agent-response.js';

export {
  assertDistinctChoices,
  assertDistinctSeats,
  seatIdentity,
} from './core/seat.js';
export {
  requireNoFiles,
  requireNonEmptyFiles,
} from './core/refine.js';
export { assertBudget, hasHardTokenBudget, tokenBudgetSnapshot } from './core/budget.js';
export type { ReviewerSeat } from './core/types.js';
import type { ReviewerSeat } from './core/types.js';

type TeamWorkspaceMode = 'read' | 'write';

export interface TestCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs?: number;
}

export interface TeamInput {
  readonly brief: string;
  readonly workspace: string;
  readonly files: readonly string[];
  readonly test: TestCommand;
  /** The rules every seat reads, sent to each after the brief. */
  readonly houseRules?: string;
}

interface FileSnapshot {
  exists: boolean;
  hash: string | null;
}

async function snapshotFile(path: string): Promise<FileSnapshot> {
  try {
    const details = await stat(path);
    if (!details.isFile()) return { exists: true, hash: null };
    const contents = await readFile(path);
    return { exists: true, hash: createHash('sha256').update(contents).digest('hex') };
  } catch {
    return { exists: false, hash: null };
  }
}

function rolePrompt(role: string, brief: string): string {
  return [
    `Obversa team role: ${role}`,
    `Work brief: ${brief}`,
    'Work in the supplied cwd.',
  ].join('\n');
}

export function teamAgent(
  label: string,
  seat: SeatChoice,
  input: TeamInput,
  instructions: string | ((ctx: JobContext) => string),
  target?: string,
  decisionFile?: string,
  workspaceMode: TeamWorkspaceMode = 'write',
  recordAs?: { readonly role: 'writer' | 'reviewer'; readonly stage: string },
): Job {
  const seats = seatList(seat);
  const primary = seats[0]!;
  const alternatives = seats.slice(1);
  const identity = seatIdentity(primary);
  if (workspaceMode === 'read' && identity.tools.length === 0) {
    throw new TypeError(`${label} cannot read the workspace: reviewer seat declares no tools`);
  }
  const houseRules = input.houseRules ? `=== the house rules ===\n${input.houseRules}\n` : '';
  const agent = agentJob({
    label,
    engine: primary.engine,
    model: identity.model,
    identity,
    ...(alternatives.length === 0 ? {} : { candidates: alternatives }),
    tools: [...identity.tools],
    allowedTools: [...identity.tools],
    workspaceMode,
    cwd: input.workspace,
    consumeFeedback: target !== undefined,
    ...(recordAs === undefined ? {} : { recordAs }),
    prompt: (ctx) => `${rolePrompt(label, input.brief)}\n${houseRules}${typeof instructions === 'function' ? instructions(ctx) : instructions}\nReturn one JSON object: {"status":"pass"|"revise","summary":"...","findings":[{"evidence":"..."}]}`,
    outcome: (text) => outcomeFromAgentText(text, target),
  });
  if (!decisionFile) return agent;
  return async (ctx) => {
    const path = join(input.workspace, decisionFile);
    const before = await snapshotFile(path);
    const replyOutcome = await agent(ctx);
    const after = await snapshotFile(path);
    const changed = before.exists !== after.exists || before.hash !== after.hash;
    if (!changed || !after.exists || after.hash === null) return replyOutcome;
    try {
      const fileOutcome = outcomeFromAgentText(await readFile(path, 'utf8'), target);
      return fileOutcome.status === 'fail' && fileOutcome.summary === INVALID_TEAM_DECISION
        ? replyOutcome
        : fileOutcome;
    } catch {
      return replyOutcome;
    }
  };
}

export function panelReviewers(
  reviewers: readonly ReviewerSeat[],
  input: TeamInput,
  reviewTarget?: string,
  recordAs?: { readonly role: 'writer' | 'reviewer'; readonly stage: string },
  stage?: { readonly desc?: string; readonly gate?: string },
): Array<{ name: string; scope?: string; job: Job }> {
  return reviewers.map((reviewer) => {
    const instructions = [
      `Review target: ${reviewTarget ?? 'the supplied files and test evidence'}.`,
      stage?.desc ? `Task: ${stage.desc}` : undefined,
      stage?.gate ? `Gate: ${stage.gate}` : undefined,
      'Assess only that target against this stage gate; do not require files from another stage.',
      reviewer.scope ? `Scope: ${reviewer.scope}` : undefined,
    ].filter(Boolean).join('\n');
    const review = teamAgent(
      reviewer.name,
      reviewer.seat,
      input,
      instructions,
      undefined,
      undefined,
      'read',
      recordAs,
    );
    const retry = teamAgent(
      reviewer.name,
      reviewer.seat,
      input,
      `${instructions}\nYour previous response was not a valid decision. Return only the required JSON object.`,
      undefined,
      undefined,
      'read',
      recordAs,
    );
    const job: Job = async (ctx) => {
      const first = await review(ctx);
      if (first.status !== 'fail' || first.summary !== INVALID_TEAM_DECISION) return first;
      const second = await retry(ctx);
      if (second.status !== 'fail' || second.summary !== INVALID_TEAM_DECISION) return second;
      const summary = `reviewer ${reviewer.name} returned no decision`;
      return {
        status: 'fail',
        summary,
        error: new LoopError({ code: 'ENGINE', phase: 'review', message: summary }),
      };
    };
    return { name: reviewer.name, scope: reviewer.scope, job };
  });
}

export { INVALID_TEAM_DECISION, objectAt, outcomeFromAgentText } from './workflow-agent-response.js';
/** The feedback block a writer's prompt carries on a send-back, so a workflow can size its prompts against an engine's limit. */
export { feedbackBlock } from './core/feedback.js';

/** Cache an answer by its declared inputs, even if a surrounding loop advances. */
export function decisionCheckpoint(ctx: JobContext, digest: string, data?: JsonObject): JsonObject | undefined {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new TypeError('decision checkpoint needs a SHA-256 digest');
  const key = 'obversa:decision:' + digest;
  const memoryKey = JSON.stringify([key, ctx.workspace.dir]);
  const scoped = { ...ctx, [ROUNDS]: {}, [STALE_UNTIL]: 0 };
  if (data !== undefined) {
    const snapshot = cloneFrozenJson(data) as JsonObject;
    checkpointInteraction(scoped, [key], digest, snapshot, true);
    ctx.state[memoryKey] = snapshot;
  }
  return (ctx.state[memoryKey] as JsonObject | undefined) ?? savedInteraction(scoped, [key], digest);
}
