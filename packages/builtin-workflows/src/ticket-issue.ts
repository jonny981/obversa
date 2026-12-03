import { isDeepStrictEqual } from 'node:util';
import { fnJob, pipeline, type Job, type Outcome, type PipelineStage } from '@obversa/runtime';
import { block, type Block } from './factory-block.js';
export interface ReviewedCommit {
  readonly candidate: TicketCandidate & { readonly commit: string };
  readonly brief: string;
  readonly briefVersion: string;
  readonly evidence: string;
  readonly builderReport?: string;
  readonly checks: readonly { readonly command: string; readonly status: 'pass' | 'fail'; readonly output: string }[];
}

export interface TicketCandidate {
  readonly ticket: string;
  readonly destination: string;
  readonly base: string;
  readonly tree: string;
  readonly commit?: string;
}

export interface TicketBrief { readonly ticket: string; readonly brief: string }
export type IssueComposition = (blocks: {
  readonly build: Block<TicketBrief, ReviewedCommit>;
  readonly queueOutcome: Block<ReviewedCommit, Outcome>;
}) => Block<TicketBrief, Outcome>;

/** Compile the two durable blocks into the same native graph. This preserves
 * the queue's send-back edge and replays completed checks after a restart. */
export function composeTicket(name: string, stages: PipelineStage[], identity: string, compose: IssueComposition, input: TicketBrief): Job {
  const reviewed = stages.findIndex(stage => stage.name === 'reviewed');
  const signoff = stages[reviewed + 1]!;
  const execute = fnJob('queue outcome', async ctx => {
    const checked = ctx.needs!.reviewed!.data as ReviewedCommit;
    const build = block('build', (brief: TicketBrief) => {
      if (brief.ticket !== input.ticket || brief.brief !== input.brief) throw new Error('Build input differs from the reviewed ticket');
      return structuredClone(checked);
    });
    const queueOutcome = block('queue outcome', async (reviewed: ReviewedCommit) => {
      if (!isDeepStrictEqual(reviewed, checked)) throw new Error('The queued candidate, brief and evidence must match the reviewed result');
      return signoff.job!({ ...ctx, needs: { ...ctx.needs, reviewed: { status: 'pass', data: reviewed } } });
    });
    const composition = compose({ build, queueOutcome });
    if (composition.steps?.[0] !== build || composition.steps.at(-1) !== queueOutcome) {
      throw new Error('A ticket issue starts with build and ends with queueOutcome');
    }
    const outputs = new Map<symbol, unknown>();
    let value: unknown = input;
    for (const step of composition.steps) value = await step.run(value as never, outputs);
    return value as Outcome;
  });
  return pipeline(name, [...stages.slice(0, reviewed + 1), { ...signoff, job: execute }, ...stages.slice(reviewed + 2)], { brief: identity });
}
