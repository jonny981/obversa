/** Public programmatic API for the Obversa graph runtime. */

export {
  briefFromFile,
  person,
  stage,
  workflow,
  type BriefSource,
  type NamedStage,
  type PersonRole,
  type WorkflowConfig,
  type WorkflowOptions,
  type WorkflowPostContext,
  type WorkflowRecord,
  type WorkflowRole,
  type WorkflowStage,
} from './workflow.js';
export type {
  TeamSeat,
  SeatAlternatives,
  SeatChoice,
  SeatRouteTarget,
  AvailabilityTarget,
  UnavailableEntry,
  AvailabilityStore,
} from '@obversa/api';
export { seatsOf } from '@obversa/api';

export type {
  JsonPrimitive,
  JsonObject,
  JsonValue,
  RunBrief,
  Sha256Digest,
  GraphValidationIssue,
} from './graph/value.js';
export { JsonValueError } from './graph/value.js';
export {
  GraphValidationError,
  type GraphId,
  type NodeId,
  type EdgeId,
  type GraphNode,
  type GraphEdge,
  type GraphDefinition,
  type CompiledGraphDefinition,
  type GraphKernel,
} from './graph/kernel.js';
export type {
  DispatchGraphCommand,
  PauseGraphCommand,
  CompleteGraphCommand,
  FailGraphCommand,
  GraphCommand,
} from './graph/commands.js';
export {
  compileGraph,
  type GraphEvent,
  type GraphEngineIdentity,
  type EngineAttemptRecordedPayload,
  type GraphBindings,
  type GraphTypeCompilation,
  type CompiledGraphType,
  type GraphType,
} from './graph/type.js';
export {
  dag as dagGraphType,
  type DagDefinition,
} from './graph-types/dag.js';
export {
  teamGraphType,
  type TeamNodeData,
  type TeamRoom,
  type TeamCommunication,
  type TeamGraphData,
  type TeamDefinition,
  type TeamPost,
  type TeamTurnResult,
  type TeamMessage,
  type TeamGraphResult,
} from './graph-types/team.js';
export {
  convergence,
  type ConvergenceDefinition,
  type ConvergenceEvent,
  type ConvergenceStatus,
} from './graph-types/loop.js';
export {
  createCallbackGate,
  callbackRequestDigest,
  validateCallbackRequest,
  validateCallbackResponse,
  type CallbackGateDefinition,
  type CallbackRequest,
} from './callback/gate.js';
export {
  createCallbackClient,
  replayCallbackClient,
  directRouter,
  validateCallbackEvent,
  type CallbackClient,
  type CallbackEvent,
  type ClaimResult,
  type SubmitResult,
  type ReleaseResult,
  type Responder,
} from './callback/client.js';
export {
  createStoredCallbackClient,
  type NewCallbackHistoryEvent,
  type StoredCallbackClient,
} from './callback/stored-client.js';
export {
  ApprovalSubjectError,
  approvalSubjectDigest,
  createApprovalCallbackGate,
  resolveApproval,
  validateApprovalRecord,
  type ApprovalBinding,
  type ApprovalEventPayload,
  type ApprovalRecord,
  type ApprovalResolutionInput,
  type ApprovalSubject,
  type ApprovalSubjectInput,
  type NewApprovalEvent,
} from './callback/approval.js';
export {
  acceptedResultMatches,
  createAcceptedResultRecord,
  resolveAcceptedResult,
  validateAcceptedResultRecord,
  type AcceptedResultBinding,
  type AcceptedResultBindingInput,
  type AcceptedResultEventPayload,
  type AcceptedResultGraph,
  type AcceptedResultRecord,
  type AcceptedResultResolution,
  type CreateAcceptedResultRecordInput,
  type NewAcceptedResultEvent,
} from './proof/acceptance.js';
export {
  writeProofArtifact,
  type ProofArtifactReference,
} from './proof/artifact.js';
export {
  createProofCache,
  type CachedProofPacket,
  type ProofCache,
  type ProofCacheCurrentBinding,
  type ProofCacheOptions,
  type ProofJob,
  type ProofPacket,
  type ProofPacketSource,
  type ProofSource,
} from './proof/cache.js';
export {
  createGraphExecutor,
  GraphExecutionError,
  type GraphExecutionErrorCode,
  type GraphNodeBinding,
  type GraphEngineBinding,
  type GraphExecutor,
  type GraphExecutorOptions,
  type GraphExecutorResult,
} from './runtime/graph-executor.js';
export { projectTeamRooms } from './runtime/team-rooms.js';
export { fileAvailabilityStore } from './runtime/availability.js';
export {
  resolveGraphPlan,
  validateGraphDescription,
  type PermissionDescriptor,
  type ExecutionTarget,
  type ExecutionLaneDescription,
  type GraphPhaseDescription,
  type GraphNodeDescription,
  type GraphEdgeDescription,
  type PlanBound,
  type GraphBounds,
  type GraphPolicyDescription,
  type GraphRequirements,
  type GraphDescriptionInput,
  type GraphDescription,
  type GraphPackageIdentity,
  type GraphPackageAdmission,
  type ExecutionLaneResolution,
  type RunPreflightPolicy,
  type PlanResolution,
  type ResolvedExecutionLane,
  type ResolvedPlan,
  type ResolvedPlanSnapshot,
} from './graph/plan.js';

export {
  StorageError,
  type StorageErrorCode,
} from './storage/error.js';
export {
  createGitWorktreeProvider,
} from './workspace/git-provider.js';
export type {
  WorkspaceProvider,
  WorkspaceAnchor,
  WorkspaceHeadDrift,
  WorkspaceFilesDrift,
  WorkspaceRepositoryDrift,
  WorkspaceDrift,
  VerifyResult,
  ForkOk,
  ForkChangedAnchor,
  ForkExists,
  ForkIncomplete,
  ForkUnleased,
  ForkNoRevision,
  ForkInvalidChild,
  ForkResult,
  LeaseClaimed,
  LeaseHeld,
  LeaseIncomplete,
  AcquireResult,
  WorkspaceReleaseResult,
  RecoverResult,
} from './workspace/provider.js';
export {
  validateDomainEventId,
  validateNewDomainEvent,
  validateDomainEventEnvelope,
  type DomainEventId,
  type EventStreamId,
  type StorageNamespace,
  type StreamRevision,
  type EventStreamRef,
  type NewDomainEvent,
  type DomainEventEnvelope,
} from './events/envelope.js';
export {
  validateDomainEventBatch,
  validateEventStreamRef,
  type DomainEventBatch,
  type EventStore,
} from './events/store.js';
export {
  validateArtifactReference,
  validateArtifactScope,
  validateNewArtifact,
  type ArtifactBatch,
  type ArtifactContentMode,
  type ArtifactScope,
  type NewArtifact,
  type ArtifactReference,
  type ArtifactStore,
} from './artifacts/store.js';
export {
  loadRunDefinition,
  persistRunDefinition,
  validateRunDefinition,
  validateRunStartRecord,
  validateRunStoragePolicy,
  validateRunStorageRecord,
  type StorageProviderRecord,
  type SensitiveContentPolicy,
  type RunStoragePolicy,
  type RunStorageRecord,
  type RunDefinition,
  type RunStartedPayload,
  type NewRunStartedEvent,
  type RunStartRecord,
  type RunStorageBinding,
} from './runtime/run-definition.js';
export {
  readRunPreflight,
  interruptRunPreflight,
  type RunPreflightState,
  type PreflightPauseResult,
  type PreflightFailureResult,
} from './runtime/preflight-record.js';
export type {
  AttemptBudgetPolicy,
  TokenBudget,
} from './runtime/budget.js';
export type {
  ActionDecision,
  AllowActionDecision,
  WaitActionDecision,
  DenyActionDecision,
  NodeDataContext,
} from './runtime/node-lifecycle.js';
export type { ResultContract } from './runtime/result-contract.js';
export type { NodeWorkspacePolicy } from './runtime/workspace-policy.js';

export type {
  Job,
  JobMeta,
  JobContext,
  Outcome,
  OutcomeStatus,
  FeedbackActionSeverity,
  FeedbackDecision,
  FeedbackFinding,
  FeedbackSeverity,
  FindingVote,
  PanelSynthesisEntry,
  RevisionRequest,
  RevisionRerun,
  GraphPosition,
  LimitPolicy,
  Condition,
  ConditionInput,
  ConditionResult,
  CheckRequirement,
  RawPredicate,
  LoopConfig,
  RetryPolicy,
  DagConfig,
  DagNode,
  Review,
  ReviewConfig,
  ReviewerSeat,
  LoopEvent,
  LogLevel,
  Workspace,
  ProofKind,
  ProofArtifact,
  ProofRecord,
  UsageTotals,
  CostTotals,
  CommandRun,
  RoundFileChange,
  ReviewInput,
  AcceptedProof,
  CarriedWork,
} from './core/types.js';

export { loop } from './core/loop.js';
export { dag, sequence, parallel } from './core/dag.js';
export { review, isReview } from './core/refine.js';
export { pipeline, type PipelineStage } from './core/pipeline.js';
export { tournament, type TournamentConfig } from './core/tournament.js';
export {
  team,
  type TeamAgent,
  type TeamAgentResult,
  type TeamConfig,
  type TeamResult,
  type TeamReview,
} from './core/team.js';
export {
  agentJob,
  fnJob,
  type FnJobResult,
  prove,
  kickback,
  revisionRequest,
  type AgentJobConfig,
  type AgentRoute,
  type ProofDescriptor,
  type ProofProducer,
  RECORDED_ENGINE_USAGE,
  type RecordedEngineUsage,
} from './core/job.js';
export { reviewPanel } from './core/synthesis.js';
export {
  changeUnderReview,
  changeTooLarge,
  diffTrees,
  workspaceTree,
  type ChangeUnderReview,
  type ChangeUnderReviewOptions,
  type ListedFile,
} from './core/review-input.js';
export { acceptedProofs, acceptProofs, noteProofSendBack, proofSendBacks, standingProofs, type ProofSendBacks } from './core/proofs.js';
export { commitMessageIn } from './runtime/commit-run.js';
export { readCarry, type RecordCarry } from './runtime/carry.js';
export { failingTests, failureLines } from './core/check-output.js';
export { inputLimitCharacters, CHARACTERS_PER_TOKEN, type EngineInputLimit } from '@obversa/api';
export { goalCheck, type GoalRequirement } from './goal.js';
export {
  reviewContext,
  type ReviewPanelConfig,
  type ReviewContextConfig,
  type RevisionRequestInput,
} from './core/feedback.js';
export {
  decision,
  isDecision,
  stopQuestions,
  findingQuestions,
  FINDING_LEVELS,
  DECISION_CONFIDENCE,
  type Decision,
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionQuestions,
  type SkippedFinding,
} from './core/judge.js';

export { copyJobMeta, jobMeta, renderPlan, describeConditions } from './core/describe.js';
export {
  assertGraph,
  type GraphShape,
  type GraphNodeShape,
} from './core/assert-graph.js';

export {
  defineAgent,
  defineSkill,
  fromFile,
  type AgentContractSummary,
  type AgentDef,
  type AgentFailureMode,
  type AgentOutputContract,
  type AgentSkillRef,
  type AgentTier,
  type Skill,
} from './core/agent.js';
export { defineAgentFromMarkdown } from './core/agent-md.js';

export { isolated, type IsolatedOptions } from './core/isolated.js';
export {
  confidenceCondition,
  confidenceFromText,
  lastDecisionLine,
  lastGateBrief,
  type ConfidenceConditionOptions,
  type LastDecisionLineOptions,
  type LastGateBriefOptions,
} from './core/decision.js';
export {
  toCondition,
  predicate,
  bodyPassed,
  minConfidence,
  commandSucceeds,
  all,
  any,
  not,
  quorum,
  always,
  never,
  agentCheck,
  gateJob,
  commandJob,
  passed,
  failed,
  type AgentCheckConfig,
} from './core/condition.js';
export { approval, type ApprovalAnswer, type ApprovalOptions } from './core/approval-job.js';
export type { RunCallbacks } from './core/types.js';
export { startRecordMonitor } from './runtime/monitor.js';
export type { RunMonitor, MonitorState, MonitorNodeState, MonitorNodePhase, MonitorKickback } from './runtime/monitor.js';
export type {
  NoProgressConfig,
  NoProgressInput,
  StallReport,
} from './core/progress.js';
export { LoopError, type LoopErrorCode } from './core/errors.js';
export type { BudgetConfig } from './core/budget.js';

export type {
  Engine,
  EngineRef,
  EngineName,
  AgentRequest,
  AgentResult,
  AgentResultPart,
  EngineIncompleteResultEvidence,
  EngineSelectionRecord,
  EngineTransportFailure,
  EngineStreamEvent,
  Usage,
  UsageReceipt,
  CostReceipt,
  Billing,
} from './engines/engine.js';
export { EngineError, EngineIncompleteResultError } from './engines/engine.js';
export {
  finalResultPart,
  finalResultText,
  validateAgentResult,
} from './runtime/result-parts.js';

export type { Environment, EnvHandle } from './env/environment.js';
export { withEnv } from './core/env-overlay.js';

export {
  run,
  exitCodeFor,
  EXIT_PAUSED,
  type RunOptions,
  type RunResult,
} from './runtime/runner.js';
export { RESUME_STAGE_OUTCOMES } from './runtime/runner.js';
export type { RecordedStage, ResumedStageRecords } from './runtime/persist.js';
// A run's events are handed to `onEvent` as data. This turns one of them into
// the line a person reads, so an example or a host can print a run as it
// happens without writing its own formatter.
export { formatEvent } from './runtime/supervisor.js';
export {
  renderRecord,
  summarizeRecord,
  type RecordSummary,
  type RecordNodeSummary,
  type RecordNodeRun,
  type RecordKickback,
  type RecordEngineCall,
  type RecordToolUse,
  type RecordLine,
  type RecordOutcome,
  type RecordUsage,
  type RenderRecordOptions,
} from './runtime/render-record.js';
export { readRunHistory, type RunHistory, type RunHistoryOptions } from './runtime/run-history.js';
export type { StatsSnapshot } from './core/stats.js';
export {
  classifyEngineFailure,
  LANE_DEAD_FAILURES,
  type EngineFailureKind,
} from './engines/failure.js';
export {
  fallbackEngine,
  type FallbackOptions,
  type FallbackInfo,
} from './engines/fallback.js';
export {
  preflight,
  preflightEngine,
  formatPreflight,
  type PreflightResult,
  type PreflightOptions,
} from './engines/preflight.js';
export {
  costReport,
  formatCostReport,
  type PriceTable,
  type ModelPrice,
  type ModelCost,
  type CostReport,
} from './core/cost.js';
export {
  ratchet,
  writeScope,
  sampled,
  type RatchetOptions,
  type WriteScopeOptions,
  type SampledOptions,
} from './core/guards.js';

import type { Job } from './core/types.js';

/** Preserve the exact `Job` type of a default export. */
export function defineJob(job: Job): Job {
  return job;
}

export { humanReview, type HumanReviewOptions, type InteractionBinding, type InteractionResponse } from './core/interaction.js';
