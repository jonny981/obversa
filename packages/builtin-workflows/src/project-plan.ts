import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  agentJob,
  createCallbackGate,
  fnJob,
  pipeline,
  run,
  type JsonObject,
  type Outcome,
  type RunOptions,
  type TeamSeat,
} from '@obversa/runtime';
import { decisionCheckpoint } from '@obversa/runtime/workflow-support';
import type { ProjectDelivery, ProjectSnapshot } from './project-brief.js';
import { renderPrompt, type WorkflowFile } from './workflow-files.js';

type Basis = { reason: string; evidence: string };
export type ProjectChange = Basis &
  (
    | { kind: 'revise'; id: string; title: string; brief: string }
    | { kind: 'drop'; id: string }
    | { kind: 'new'; title: string; brief: string }
  );
export type ProjectPlanProposal = ProjectChange | (Basis & { kind: 'keep'; id: string });

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const digest = (value: unknown) =>
  'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function readPlanProposals(raw: string, remaining: readonly string[]): ProjectPlanProposal[] {
  const packet = JSON.parse(raw.trim().replace(/^```json\s*\n([\s\S]*)\n```$/, '$1'));
  if (!object(packet) || !Array.isArray(packet.proposals)) throw Error('Expected a proposals array.');
  const ids = new Set(remaining);
  const proposals = packet.proposals.map((row: unknown): ProjectPlanProposal => {
    if (!object(row) || !text(row.reason) || !text(row.evidence))
      throw Error('A proposal needs a reason and evidence from the delivery.');
    const fields = [
      'kind',
      'reason',
      'evidence',
      ...(row.kind === 'new' ? [] : ['id']),
      ...(['new', 'revise'].includes(String(row.kind)) ? ['title', 'brief'] : []),
    ];
    if (Object.keys(row).some((field) => !fields.includes(field)))
      throw Error('Unexpected field on a project plan proposal.');
    const basis = { reason: row.reason, evidence: row.evidence };
    if (row.kind !== 'new' && (!text(row.id) || !ids.delete(row.id)))
      throw Error('A proposal must name a distinct remaining issue.');
    if (row.kind === 'keep' || row.kind === 'drop') return { ...basis, kind: row.kind, id: String(row.id) };
    if (!text(row.title) || !text(row.brief)) throw Error('An issue needs a title and brief.');
    const wording = { title: row.title, brief: row.brief };
    if (row.kind === 'new' && !Object.hasOwn(row, 'id')) return { ...basis, ...wording, kind: 'new' };
    if (row.kind === 'revise') return { ...basis, ...wording, kind: 'revise', id: String(row.id) };
    throw Error('Unknown proposal kind or ID on a new issue.');
  });
  if (proposals.length && ids.size)
    throw Error('The plan review omitted remaining issues: ' + [...ids].join(', '));
  return proposals;
}

export function agreedChanges(changes: readonly ProjectChange[], answers: unknown) {
  if (!object(answers) || Object.keys(answers).length !== changes.length)
    throw Error('Choose agree, edit or reject for every proposal.');
  return changes.flatMap((change, index): { index: number; change: ProjectChange }[] => {
    const answer = answers[String(index + 1)];
    if (!object(answer)) throw Error('Missing decision for proposal ' + (index + 1));
    if (Object.keys(answer).length === 1 && answer.decision === 'reject') return [];
    if (Object.keys(answer).length === 1 && answer.decision === 'agree') return [{ index, change }];
    if (
      answer.decision !== 'edit' ||
      !text(answer.title) ||
      !text(answer.brief) ||
      Object.keys(answer).some((k) => !['decision', 'title', 'brief'].includes(k))
    )
      throw Error('An edited proposal needs its new title and brief.');
    return [
      {
        index,
        change: {
          ...change,
          kind: change.kind === 'new' ? 'new' : 'revise',
          title: answer.title,
          brief: answer.brief,
        } as ProjectChange,
      },
    ];
  });
}

type PlanInput = {
  snapshot: ProjectSnapshot;
  delivered: ProjectDelivery;
  completed?: readonly string[];
  exclude?: readonly string[];
  seat: TeamSeat;
  gate: string;
  planPrompt: WorkflowFile;
  agreePrompt: WorkflowFile;
  /** A replay with the same key must return the prior write, including for new issues. */
  apply(change: ProjectChange, key: string): Promise<unknown>;
};

/** The existing issues held by a plan waiting for the owner. */
export function parkedPlanTargets(outcome: Outcome): string[] | undefined {
  if (outcome.status !== 'paused' || !object(outcome.data)) return undefined;
  const input = outcome.data.input;
  if (!object(input) || input.kind !== 'project-plan' || !Array.isArray(input.changes) || !input.changes.length) return undefined;
  const blocked: string[] = [];
  for (const change of input.changes) {
    if (!object(change)) return undefined;
    if (change.kind === 'new') continue;
    if ((change.kind !== 'revise' && change.kind !== 'drop') || !text(change.id)) return undefined;
    blocked.push(change.id);
  }
  return blocked;
}

export async function runProjectPlan(input: PlanInput, options: RunOptions): Promise<Outcome> {
  const { snapshot, delivered, seat, gate, planPrompt, agreePrompt } = input;
  if (!options.recordTo) throw Error('Plan review requires a durable run record.');
  const identity = digest([
    options.recordTo,
    snapshot,
    delivered,
    input.completed ?? [],
    ...(input.exclude?.length ? [input.exclude] : []),
    seat.identity,
    gate,
    planPrompt,
    agreePrompt,
  ]);
  const values = {
    snapshot: JSON.stringify(snapshot, null, 2),
    delivered: JSON.stringify(delivered, null, 2),
  };
  const completed = new Set([delivered.id, ...(input.completed ?? []), ...(input.exclude ?? [])]);
  const remaining = snapshot.issues
    .filter((issue) => !completed.has(issue.id) && !['completed', 'canceled'].includes(issue.state))
    .map((issue) => issue.id);
  const steps = pipeline('project-plan-' + identity.slice(7), [
    {
      name: 'review',
      retrySafe: true,
      job: fnJob('review', async (ctx) => {
        const tools = seat.identity.tools.filter((tool) =>
          /^(read|read_file|list_dir|grep|glob)$/i.test(tool)
        );
        const keepPlan = (reason: string): Outcome => {
          const warning = 'Plan review after ' + delivered.id + ' could not propose changes. Continuing with the current plan. ' + reason;
          return { status: 'pass', summary: warning, data: { warning } };
        };
        let diff = '';
        if (delivered.candidate) {
          try {
            const { base, tree } = delivered.candidate;
            const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
            if (!oid.test(base) || !oid.test(tree))
              throw Error('The delivered change needs exact Git object IDs.');
            const result = await promisify(execFile)(
              'git',
              [
                '--no-replace-objects',
                'diff',
                '--no-ext-diff',
                '--no-textconv',
                '--no-color',
                base,
                tree,
                '--',
              ],
              { cwd: ctx.workspace.dir, signal: ctx.signal, maxBuffer: 8 * 1024 * 1024 }
            );
            diff = result.stdout;
          } catch (error) {
            if (ctx.signal.aborted) throw error;
            const reason = error instanceof Error ? error.message : String(error);
            return keepPlan('The reviewer could not read the delivered change. ' + reason);
          }
        }
        const review = await agentJob({
          label: 'Review the remaining project plan',
          engine: seat.engine,
          identity: seat.identity,
          model: seat.identity.model,
          workspaceMode: 'read',
          tools,
          allowedTools: tools,
          prompt: renderPrompt(planPrompt, { ...values, diff, remaining: JSON.stringify(remaining) }),
          outcome: (raw) => {
            try {
              return { status: 'pass', data: readPlanProposals(raw, remaining) };
            } catch (error) {
              return keepPlan(error instanceof Error ? error.message : String(error));
            }
          },
        })(ctx);
        if (ctx.signal.aborted || review.status === 'aborted' || review.status === 'pass') return review;
        return keepPlan(review.summary || 'The reviewer returned no usable answer.');
      }),
    },
    {
      name: 'agree',
      needs: ['review'],
      retrySafe: true,
      job: fnJob('agree', async (ctx) => {
        const reviewed = ctx.needs!.review!.data;
        if (object(reviewed) && text(reviewed.warning)) {
          return { status: 'pass', data: { writes: [], answers: {}, warning: reviewed.warning } };
        }
        const proposals = reviewed as ProjectPlanProposal[];
        const changes = proposals.filter((row): row is ProjectChange => row.kind !== 'keep');
        if (!changes.length) return { status: 'pass', data: { writes: [], answers: {} } };
        if (!ctx.callbacks) throw Error('Plan agreement requires a stored callback inbox.');
        const numbers = changes.map((_, index) => String(index + 1));
        const choice: JsonObject = {
          type: 'object',
          anyOf: [
            {
              properties: { decision: { type: 'string', enum: ['agree', 'reject'] } },
              required: ['decision'],
              additionalProperties: false,
            },
            {
              properties: {
                decision: { type: 'string', enum: ['edit'] },
                title: { type: 'string', pattern: '\\S' },
                brief: { type: 'string', pattern: '\\S' },
              },
              required: ['decision', 'title', 'brief'],
              additionalProperties: false,
            },
          ],
        };
        const previous = changes.map(change => change.kind === 'new'
          ? undefined : snapshot.issues.find(issue => issue.id === change.id));
        const request = createCallbackGate({
          presentation: { comparison: {
            proposalLabels: previous.map(issue => issue ? (issue.identifier ?? issue.id) + ' — ' + issue.title : null),
            proposalBefore: previous.map(issue => issue ? {title: issue.title, brief: issue.brief} : null),
          } },
          gateId: gate,
          gateVersion: 1,
          input: { kind: 'project-plan', ticket: delivered.id, identity, changes },
          decisionText: renderPrompt(agreePrompt, {
            ...values,
            proposals: changes
              .map((change, index) => {
                const issue = previous[index];
                const title =
                  change.kind === 'new'
                    ? 'Create ' + change.title
                    : (change.kind === 'drop' ? 'Drop ' : 'Revise ') +
                      (issue?.identifier ?? change.id) +
                      ' — ' +
                      issue?.title;
                return [
                  '### ' + (index + 1) + '. ' + title,
                  ...(issue
                    ? ['**Current wording**\n\n' + issue.title + '\n\n' + (issue.brief || '(No description)')]
                    : []),
                  ...(change.kind !== 'drop'
                    ? ['**Proposed wording**\n\n' + change.title + '\n\n' + change.brief]
                    : []),
                  '**Reason** ' + change.reason,
                  '**Evidence** ' + change.evidence,
                ].join('\n\n');
              })
              .join('\n\n'),
          }),
          responseSchema: {
            type: 'object',
            required: numbers,
            properties: Object.fromEntries(numbers.map((n) => [n, choice])),
            additionalProperties: false,
          },
        });
        let history = await ctx.callbacks.history(request.requestId);
        if (!history.length) {
          await ctx.callbacks.post(request);
          history = await ctx.callbacks.history(request.requestId);
        }
        const submitted = history.findLast((event) => event.kind === 'callback-submitted');
        if (submitted?.kind !== 'callback-submitted')
          return {
            status: 'paused',
            summary: 'Waiting for project plan agreement after ' + delivered.id,
            data: request,
          };
        return {
          status: 'pass',
          data: { writes: agreedChanges(changes, submitted.response), answers: submitted.response },
        };
      }),
    },
    {
      name: 'apply',
      needs: ['agree'],
      retrySafe: true,
      job: fnJob('apply', async (ctx) => {
        const decision = ctx.needs!.agree!.data as {
          writes: { index: number; change: ProjectChange }[];
          answers: unknown;
          warning?: string;
        };
        for (const { index, change } of decision.writes) {
          const key = digest([identity, index, change]);
          if (decisionCheckpoint(ctx, key)) continue;
          try {
            await input.apply(change, key);
          } catch (error) {
            return {
              status: 'paused',
              summary:
                'Could not apply agreed project change ' +
                (index + 1) +
                '. Resume to retry: ' +
                (error instanceof Error ? error.message : String(error)),
              data: { key, change },
            };
          }
          decisionCheckpoint(ctx, key, { applied: true });
        }
        return { status: 'pass', summary: decision.warning ?? 'Reviewed the remaining project plan', data: decision };
      }),
    },
  ]);
  const result = await run(steps, { ...options, resume: true, onCallback: 'exit' });
  const stages = result.outcome.data as Partial<Record<'review' | 'agree' | 'apply', Outcome>> | undefined;
  return (
    [stages?.apply, stages?.agree, stages?.review].find((stage) => stage?.status === result.outcome.status) ??
    result.outcome
  );
}
