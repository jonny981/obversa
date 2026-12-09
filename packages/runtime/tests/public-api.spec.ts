import { describe, expect, it } from 'vitest';

import * as api from '../src/api.ts';
import * as commandEnvironmentApi from '../src/env/command.ts';
import * as localStorageApi from '../src/storage/local.ts';
import * as testingApi from '../src/testing.ts';
import type {
  GraphDefinition,
  GraphEvent,
  GraphKernel,
  ReleaseResult,
  WorkspaceReleaseResult,
} from '../src/api.ts';

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false;
type Expect<Value extends true> = Value;
type PublicValidatorTakesOneArgument = Expect<Equal<
  Parameters<typeof api.validateGraphDescription>,
  [value: unknown]
>>;
type PublicDomainEventIdValidatorSignature = Expect<Equal<
  [Parameters<typeof api.validateDomainEventId>, ReturnType<typeof api.validateDomainEventId>],
  [[value: unknown, path: string], string]
>>;
type PublicReleaseResultsStayDistinct = Expect<Equal<
  Equal<ReleaseResult, WorkspaceReleaseResult>,
  false
>>;
type PublicPreflightResume = Expect<Equal<
  Parameters<api.GraphExecutor['resume']>,
  [target: string | { readonly preflightEventId: string }, signal: AbortSignal]
>>;
type PublicPreflightScratch = Expect<Equal<
  Pick<api.GraphExecutorOptions, 'preflightScratchDirectory'>,
  { readonly preflightScratchDirectory?: string }
>>;

const publicValidatorTakesOneArgument: PublicValidatorTakesOneArgument = true;
const publicDomainEventIdValidatorSignature: PublicDomainEventIdValidatorSignature = true;
const publicGraphKernelType: GraphKernel | undefined = undefined;
const publicReleaseResultsStayDistinct: PublicReleaseResultsStayDistinct = true;
const publicPreflightResume: PublicPreflightResume = true;
const publicPreflightScratch: PublicPreflightScratch = true;
const publicPreflightPause: api.GraphExecutorResult = {
  kind: 'pause', code: 'PREFLIGHT_PAUSED', reason: 'Resume this recorded check.', preflightEventId: 'pause-event',
};
const publicPreflightFailure: api.GraphExecutorResult = {
  kind: 'fail', code: 'PREFLIGHT_FAILED', message: 'No declared target can enter work.',
};
const callbackReleaseResult: ReleaseResult = { ok: false, kind: 'missing' };
const workspaceReleaseResult: WorkspaceReleaseResult = { ok: false, kind: 'unknown-token' };

describe('public runtime API', () => {
  it('exposes read and interruption without exposing the internal preflight loader', () => {
    expect(api.readRunPreflight).toBeTypeOf('function');
    expect(api.interruptRunPreflight).toBeTypeOf('function');
    expect(api).not.toHaveProperty('loadRunPreflight');
    const state: api.RunPreflightState = {
      phase: 'paused',
      pause: { kind: 'pause', code: 'PREFLIGHT_PAUSED', reason: 'Explicit resume required.', preflightEventId: 'pause-id' },
      resumedPreflightEventId: null,
      unfinishedProbeEventId: null,
    };
    const failed: api.PreflightFailureResult = { kind: 'fail', code: 'PREFLIGHT_FAILED', message: 'No admissible target.' };
    expect(state.pause!.preflightEventId).toBe('pause-id');
    expect(failed.code).toBe('PREFLIGHT_FAILED');
  });

  it('lists the shared domain event id validator on the public runtime API', () => {
    expect(Object.hasOwn(api, 'validateDomainEventId')).toBe(true);
  });

  it('validates domain event ids through the public runtime API', () => {
    const boundary = 'é'.repeat(128);
    expect(api.validateDomainEventId(boundary, '/public-id')).toBe(boundary);
    expect(() => api.validateDomainEventId(`${boundary}a`, '/public-id')).toThrowError(expect.objectContaining({
      code: 'INVALID_STORED_VALUE',
      details: { path: '/public-id' },
    }));
  });

  it('exports only the reviewed programmatic surface', () => {
    expect(Object.keys(api).sort()).toEqual([
      'ApprovalSubjectError',
      'CHARACTERS_PER_TOKEN',
      'DECISION_CONFIDENCE',
      'EXIT_PAUSED',
      'EngineError',
      'EngineIncompleteResultError',
      'FINDING_LEVELS',
      'GraphExecutionError',
      'GraphValidationError',
      'JsonValueError',
      'LANE_DEAD_FAILURES',
      'LoopError',
      'RECORDED_ENGINE_USAGE',
      'RESUME_STAGE_OUTCOMES',
      'StorageError',
      'acceptProofs',
      'acceptedProofs',
      'acceptedResultMatches',
      'agentCheck',
      'agentJob',
      'all',
      'always',
      'any',
      'approval',
      'approvalSubjectDigest',
      'assertGraph',
      'bodyPassed',
      'briefFromFile',
      'callbackRequestDigest',
      'changeTooLarge',
      'changeUnderReview',
      'classifyEngineFailure',
      'commandJob',
      'commandSucceeds',
      'commitMessageIn',
      'compileGraph',
      'confidenceCondition',
      'confidenceFromText',
      'convergence',
      'copyJobMeta',
      'costReport',
      'createAcceptedResultRecord',
      'createApprovalCallbackGate',
      'createCallbackClient',
      'createCallbackGate',
      'createGitWorktreeProvider',
      'createGraphExecutor',
      'createProofCache',
      'createStoredCallbackClient',
      'dag',
      'dagGraphType',
      'decision',
      'defineAgent',
      'defineAgentFromMarkdown',
      'defineJob',
      'defineSkill',
      'describeConditions',
      'diffTrees',
      'directRouter',
      'exitCodeFor',
      'failed',
      'failingTests',
      'failureLines',
      'fallbackEngine',
      'fileAvailabilityStore',
      'finalResultPart',
      'finalResultText',
      'findingQuestions',
      'fnJob',
      'formatCostReport',
      'formatEvent',
      'formatPreflight',
      'fromFile',
      'gateJob',
      'goalCheck',
      'humanReview',
      'inputLimitCharacters',
      'interruptRunPreflight',
      'isDecision',
      'isReview',
      'isolated',
      'jobMeta',
      'kickback',
      'lastDecisionLine',
      'lastGateBrief',
      'loadRunDefinition',
      'loop',
      'minConfidence',
      'never',
      'not',
      'noteProofSendBack',
      'parallel',
      'passed',
      'persistRunDefinition',
      'person',
      'pipeline',
      'predicate',
      'preflight',
      'preflightEngine',
      'projectTeamRooms',
      'proofSendBacks',
      'prove',
      'quorum',
      'ratchet',
      'readCarry',
      'readRunHistory',
      'readRunPreflight',
      'renderPlan',
      'renderRecord',
      'replayCallbackClient',
      'resolveAcceptedResult',
      'resolveApproval',
      'resolveGraphPlan',
      'review',
      'reviewContext',
      'reviewPanel',
      'revisionRequest',
      'run',
      'sampled',
      'seatsOf',
      'sequence',
      'stage',
      'standingProofs',
      'startRecordMonitor',
      'stopQuestions',
      'summarizeRecord',
      'team',
      'teamGraphType',
      'toCondition',
      'tournament',
      'validateAcceptedResultRecord',
      'validateAgentResult',
      'validateApprovalRecord',
      'validateArtifactReference',
      'validateArtifactScope',
      'validateCallbackEvent',
      'validateCallbackRequest',
      'validateCallbackResponse',
      'validateDomainEventBatch',
      'validateDomainEventEnvelope',
      'validateDomainEventId',
      'validateEventStreamRef',
      'validateGraphDescription',
      'validateNewArtifact',
      'validateNewDomainEvent',
      'validateRunDefinition',
      'validateRunStartRecord',
      'validateRunStoragePolicy',
      'validateRunStorageRecord',
      'withEnv',
      'workflow',
      'workspaceTree',
      'writeProofArtifact',
      'writeScope',
    ]);
    expect(publicGraphKernelType).toBeUndefined();
    expect(publicDomainEventIdValidatorSignature).toBe(true);
    expect(publicReleaseResultsStayDistinct).toBe(true);
    expect(callbackReleaseResult.kind).toBe('missing');
    expect(workspaceReleaseResult.kind).toBe('unknown-token');
  });

  it('exports the invalid JSON error returned for bad run parameters', async () => {
    let ran = false;

    await expect(api.run(
      api.fnJob('never', async () => {
        ran = true;
        return { status: 'pass' };
      }),
      { params: null as never },
    )).rejects.toBeInstanceOf(api.JsonValueError);
    expect(ran).toBe(false);
  });

  it('validates and freezes a parsed graph description without host resolution', () => {
    const parsed: unknown = JSON.parse(JSON.stringify({
      schemaVersion: 1,
      graph: {
        id: 'empty',
        definitionVersion: 1,
        kind: 'empty',
        typeVersion: 1,
        definitionDigest: `sha256:${'1'.repeat(64)}`,
      },
      inputContract: {},
      outputContract: {},
      phases: [{ id: 'work', name: 'Work', nodeIds: [] }],
      nodes: [],
      edges: [],
      policies: {
        retry: null,
        stop: null,
        concurrency: null,
        write: null,
        budget: null,
        action: null,
      },
      executionLanes: [],
      requestedPermissions: [],
      bounds: {
        dispatches: {
          min: { kind: 'known', value: 0 },
          max: { kind: 'known', value: 0 },
        },
        maxConcurrency: { kind: 'known', value: 0 },
        maxFanOut: { kind: 'known', value: 0 },
      },
      requirements: { memory: 'unused' },
    }));
    const validate = api.validateGraphDescription;

    const validated = validate(parsed);

    expect(validated).toEqual(parsed);
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.graph)).toBe(true);
    expect(Object.isFrozen(validated.phases)).toBe(true);
    expect(() => validate({})).toThrowError(api.GraphValidationError);
    expect(publicValidatorTakesOneArgument).toBe(true);
  });

  it('keeps test and environment helpers on explicit subpaths', () => {
    expect(Object.keys(testingApi).sort()).toEqual([
      'MockEngine',
      'MockEnvironment',
      'assertArtifactStoreConformance',
      'assertEngineConformance',
      'assertEventStoreConformance',
      'assertGraphTypeConformance',
      'assertWorkspaceProviderConformance',
      'createGraphEventTrace',
      'defineGraphDefinition',
      'mockVerdict',
      'recordedDecision',
      'runArtifactStoreConformance',
      'runEngineConformance',
      'runEventStoreConformance',
      'runGraphTypeConformance',
      'runWorkspaceProviderConformance',
    ]);
    expect(Object.keys(commandEnvironmentApi).sort()).toEqual([
      'commandEnvironment',
    ]);
    expect(Object.keys(localStorageApi).sort()).toEqual([
      'createLocalArtifactStore',
      'createLocalEventStore',
      'createLocalRunStorage',
    ]);
  });

  it('provides frozen graph definitions and ordered event traces for package authors', () => {
    const source = {
      id: 'testing-helper',
      definitionVersion: 1,
      data: { label: 'original' },
      nodes: [{ id: 'worker', data: {} }],
      edges: [],
    } satisfies GraphDefinition;
    const graph = testingApi.defineGraphDefinition(source);
    source.data.label = 'changed';
    expect(graph.data).toEqual({ label: 'original' });
    expect(Object.isFrozen(graph)).toBe(true);
    expect(Object.isFrozen(graph.nodes)).toBe(true);
    expect(() => testingApi.defineGraphDefinition({
      ...source,
      nodes: [...source.nodes, { id: 'worker', data: {} }],
    })).toThrow(api.GraphValidationError);

    const eventPayload = { value: 1 };
    const first: GraphEvent<'first', { readonly value: number }> = {
      type: 'first',
      version: 1,
      payload: eventPayload,
    };
    const trace = testingApi.createGraphEventTrace<GraphEvent>([first]);
    eventPayload.value = 9;
    const second = trace.record({
      type: 'second',
      version: 1,
      payload: { value: 2 },
    });
    expect(trace.events).toEqual([{
      type: 'first',
      version: 1,
      payload: { value: 1 },
    }, second]);
    expect(Object.isFrozen(trace)).toBe(true);
    expect(Object.isFrozen(trace.events)).toBe(true);
    expect(Object.isFrozen(trace.events[0]?.payload)).toBe(true);
    expect(trace.events[0]?.payload).toEqual({ value: 1 });
    expect(() => testingApi.createGraphEventTrace([{
      type: '',
      version: 0,
      payload: {},
    }])).toThrow(api.GraphValidationError);
  });
});
