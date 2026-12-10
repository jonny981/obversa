import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digestJson, type JsonValue } from '@obversa/api';
import { fnJob, pipeline, run, type CallbackRequest, type JobContext, type Outcome, type RunCallbacks, type RunOptions, type TeamSeat } from '@obversa/runtime';

import { ticketDelivery, type TicketDeliveryConfig } from './ticket-delivery.js';
import { readContinuePrompt, readPrompt, renderPrompt } from './workflow-files.js';
import { captureProjectDelivery, orderProjectTickets, projectTicketUnblocked, renderProjectBrief, type ProjectSnapshot } from './project-brief.js';
import { parkedPlanTargets, runProjectPlan, type ProjectChange } from './project-plan.js';
import { ticketProgress } from './ticket-progress.js';
import { withTicketProjectRecord } from './ticket-project-record.js';

import { defineQuestions, type TicketDecision } from './ticket-decision-definition.js';
import { evaluateDecision, validateDecisionSeat } from './typed-decision.js';
import { ticketInbox } from './ticket-inbox.js';
import { chain, type Block, type Connected, type Input, type Output, type Last } from './factory-block.js';

type File<Kind extends string> = { readonly kind: Kind; readonly path: string };
export const prompt = (path: string): File<'prompt'> => ({ kind: 'prompt', path });
export const curate = () => ({ kind: 'curate' } as const);
export interface ProjectSource { readonly project: string; readonly state: string }
export interface ProjectTicket {
  readonly id: string; readonly brief: string;
  readonly blockedBy?: readonly string[];
  /** Live dependency states from the tracker, including completed and canceled issues. */
  readonly blockers?: readonly { readonly id: string; readonly state: string }[];
}

export const tickets = { linear: (source: ProjectSource) => ({ ...source, kind: 'linear' } as const) };
export const agentJob = (options: {
  readonly label: string; readonly session?: 'fresh' | 'continue'; readonly engine: string; readonly prompt: File<'prompt'>; readonly memory: ReturnType<typeof curate>;
}) => ({ ...options, kind: 'agent-job' } as const);
export const agentCheck = (options: { readonly engine: string; readonly prompt: File<'prompt'> }) =>
  ({ ...options, kind: 'agent-check' } as const);
export const commandSucceeds = (command: string, args: readonly string[] = [], options: { readonly timeoutMs?: number; readonly script?: string } = {}) =>
  ({ ...options, kind: 'command', command, args } as const);
export const predicate = (test: (ctx: JobContext, last: Outcome | undefined) => boolean | Promise<boolean>, reason = 'predicate') =>
  ({ kind: 'predicate', test, reason } as const);
export const humanGate = (options: { readonly name: string; readonly prompt: File<'prompt'> }) =>
  ({ ...options, kind: 'human-gate' } as const);
export const pullRequestJob = (options: { readonly base: string }) => ({ ...options, kind: 'pull-request' } as const);

export const reviewPanel = (options: {
  readonly reviewers: readonly { readonly name: string; readonly format?: 'findings'; readonly review: ReturnType<typeof agentCheck> }[];
  readonly synthesise?: ReturnType<typeof agentCheck>;
  readonly verify?: ReturnType<typeof agentCheck>;
}) => ({ ...options, kind: 'review-panel' } as const);

type Build = {
  readonly stop?: { readonly done: 'checkpoint'; readonly repair: 'repeat'; readonly stalled: 'session' };
  readonly name: string; readonly max?: number; readonly commit?: boolean; readonly body: ReturnType<typeof agentJob>;
  readonly until: readonly (ReturnType<typeof commandSucceeds> | ReturnType<typeof predicate>)[];
  readonly review: ReturnType<typeof reviewPanel>;
};
type Ticket = {
  readonly name: string; readonly worktree: { readonly from: string };
  readonly nodes: Readonly<Record<string,
    TicketDecision | (Build & { readonly kind: 'loop' }) |
    { readonly needs: readonly string[]; readonly job: ReturnType<typeof humanGate> | ReturnType<typeof pullRequestJob> }>>;
};
type Project = {
  readonly brief?: File<'prompt'>;
  readonly order?: readonly ['unblocked', 'priority', 'most-unblocking'];
  readonly review?: { readonly plan: ReturnType<typeof agentCheck>; readonly agree: ReturnType<typeof humanGate> };
  readonly issue?: import('./ticket-issue.js').IssueComposition;
  readonly name: string; readonly max: number; readonly body: Ticket & { readonly kind: 'dag' };
  readonly over: ReturnType<typeof tickets.linear>;
};
export function loop(options: Build): Build & { readonly kind: 'loop' };
export function loop(options: Project): Project & { readonly kind: 'loop' };
export function loop(options: Build | Project) { return { ...options, kind: 'loop' } as const; }
export function dag<const D extends Ticket>(options: D): D & { readonly kind: 'dag' };
export function dag<const B extends readonly [Block<never, unknown>, ...Block<never, unknown>[]]>(...jobs: B & Connected<B>): Block<Input<B[0]>, Output<Last<B>>>;
export function dag(first: Ticket | Block<never, unknown>, ...rest: Block<never, unknown>[]) {
  if ('nodes' in first) return { ...first, kind: 'dag' } as const;
  return chain(first, ...rest);
}
export const defineJob = (job: Project & { readonly kind: 'loop' }) => job;

export interface ProjectSettings {
  /** Load the already-reviewed patch for this pending outcome, when the host has it. */
  readonly sessionAgent?: (request:CallbackRequest)=>Promise<import('./ticket-session.js').IssueSessionAgent | undefined>;
  readonly sessionDiff?: (request: CallbackRequest) => Promise<string | undefined>;
  readonly sessionPrompt?: string;
  readonly sessionOutcome?: (request: CallbackRequest) => Promise<string | undefined>;
  readonly sessionApprovalNote?: (request: CallbackRequest) => string | undefined;
  /** Set only when every configured check can safely run again after interruption. */
  readonly checksRetrySafe?: boolean;
  readonly sessionOpener?: 'cmux' | 'terminal';
  readonly engines: Readonly<Record<string, { readonly adapter: string; readonly model: string }>>;
  readonly intake?: { readonly excludeBlocked: boolean };
  readonly workerTimeoutMs: number;
  readonly tokenBudget: number;
  readonly records: string;
  readonly worktrees: string;
  readonly projectRules?: string;
  readonly openItems?: string;
  readonly bindings?: BindProject | undefined;
}

export interface ProjectBindings {
  readonly engines: Readonly<Record<string, (model: string) => TeamSeat | Promise<TeamSeat>>>;
  readonly tracker: ProjectConfig['tracker'];
  readonly curate: ProjectConfig['curate'];
  readonly host: ProjectConfig['host'];
}

/** A bindings module receives settings with both directory paths made absolute. */
export type BindProject = {
  (settings: ProjectSettings): ProjectBindings | Promise<ProjectBindings>;
  /** Setup instructions for a copied template that still contains examples. */
  readonly setupIssues?: readonly string[];
  /** Open a stored approval without loading the worker's engines or services. */
  approvals?(settings: ProjectSettings, ticket: string, mode?: 'existing'): Promise<RunCallbacks>;
};

export interface ProjectConfig {
  /** Resume only this previously admitted issue after its owner answers. */
  resumeTicket?: string;
  initialBuilderTree?: (ticket:string)=>{base:string;tree:string}|undefined;
  initialBuilderSession?: (ticket: string) => string | undefined;
  outcomeBuilderSession?: TicketDeliveryConfig['outcomeBuilderSession'];
  /** Serve the runtime monitor during each project plan review. */
  readonly monitor?: boolean;
  /** Already-rendered project context for a nested issue workflow. */
  readonly projectBrief?: string;
  /** Run an issue with its own workflow and approvals. A pass needs its checkout and landed journal. */
  /** Check a previously parked issue without starting its worker. */
  readonly isIssueWaiting?: (ticket: string) => Promise<boolean>;
  readonly runIssue?: (input: { readonly ticket: string; readonly brief: string; readonly projectBrief?: string }) =>
    Promise<{ readonly outcome: Outcome; readonly cwd?: string; readonly recordPath?: string }>;
  readonly serialReviews?: boolean;
  readonly editablePrompts?: { readonly projectRules: string };
  readonly isolatedWorkRetrySafe?: TicketDeliveryConfig['isolatedWorkRetrySafe'];
  readonly approveReviewHandoff?: TicketDeliveryConfig['approveReviewHandoff'];
  readonly finalReview?: TicketDeliveryConfig['finalReview'];
  readonly normalizeWorktree?: TicketDeliveryConfig['normalizeWorktree'];
  readonly checkEnvironment?: TicketDeliveryConfig['checkEnvironment'];
  readonly finalWideCheck?: TicketDeliveryConfig['finalWideCheck'];
  readonly browserVerification?: TicketDeliveryConfig['browserVerification'];
  readonly obligationReview?: TicketDeliveryConfig['obligationReview'];
  readonly reviewRepair?: TicketDeliveryConfig['reviewRepair'];
  readonly classifyCheckFailure?: TicketDeliveryConfig['classifyCheckFailure'];
  readonly checkBlocker?: TicketDeliveryConfig['checkBlocker'];
  readonly verifyCriteria?: TicketDeliveryConfig['verifyCriteria'];
  /** Set only when every configured check can safely run again after interruption. */
  readonly checksRetrySafe?: boolean;
  readonly decisionBudget?: number;
  readonly decisionTimeoutMs?: number;
  readonly onDecisionWait?: (ticket: string, outcome: Outcome) => void;
  readonly engines: Readonly<Record<string, TeamSeat>>;
  readonly records: string;
  readonly report?: (line: string) => void;
  readonly projectRules?: string;
  readonly openItems?: string;
  readonly runId?: string;
  readonly curate: {
    recall(brief: string, options: { readonly signal: AbortSignal }): Promise<{ readonly log: string; readonly rules: string }>;
  };
  readonly tracker: {
    project?(source: ProjectSource): Promise<ProjectSnapshot>;
    /** The same key may be replayed after a successful write. */
    apply?(source: ProjectSource, change: ProjectChange, key: string): Promise<void>;
    ready(source: ProjectSource): readonly ProjectTicket[] | Promise<readonly ProjectTicket[]>;
    /** May be retried after the tracker accepted the update. */
    markDelivered(id: string): Promise<void>;
  };
  readonly host: {
    readonly branch: string;
    /** Open the ticket's stored approval inbox without starting a worker or worktree. */
    approvals?(ticket: string): Promise<RunCallbacks>;
    /** A live land binding returns pass only after the approved head passes the required checks and lands.
     * It returns paused while that confirmation is pending. The local example records a Git receipt. */
    readonly target: Pick<TicketDeliveryConfig, 'destination' | 'signoff' | 'land' | 'checkpoint' | 'landingRetrySafe'>;
    open(ticket: string, base: string): Promise<RunOptions>;
  };
}

function objectAt(value: unknown, where: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(where + ' must be an object');
  return value as Readonly<Record<string, unknown>>;
}

function fields(value: unknown, where: string, allowed: readonly string[], kind?: string) {
  const object = objectAt(value, where);
  for (const key of Object.keys(object)) {
    if (!(kind !== undefined && key === 'kind') && !allowed.includes(key)) throw new TypeError(where + ' has unknown field ' + key);
  }
  if (kind !== undefined && object.kind !== kind) throw new TypeError(where + ' must be a ' + kind + ' declaration');
  return object;
}

function word(value: unknown, where: string) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(where + ' must be nonempty text');
  return value;
}

function exact(value: unknown, wanted: string, where: string) {
  if (value !== wanted) throw new TypeError(where + ' must be ' + wanted);
}

function needs(value: unknown, required: string, where: string) {
  if (!Array.isArray(value) || value.length !== 1 || value[0] !== required) {
    throw new TypeError(where + ' must be [' + required + ']');
  }
}

function positive(value: unknown, where: string) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new TypeError(where + ' must be a positive whole number');
  return value;
}

function file(value: unknown, kind: 'prompt', where: string) {
  const path = word(fields(value, where, ['path'], kind).path, where + '.path');
  if (!path.startsWith('./') && !path.startsWith('../')) throw new TypeError(where + '.path must be relative to the workflow');
  return path;
}

function engine(engines: ProjectConfig['engines'], name: unknown, where: string) {
  const alias = word(name, where);
  if (!Object.hasOwn(engines, alias) || !engines[alias]?.identity.modelFamily) throw new TypeError(where + ' has no engine configured for ' + alias);
  return engines[alias];
}

function checks(value: unknown) {
  if (!Array.isArray(value) || !value.length) throw new TypeError('build.until must declare at least one check');
  return value.map((entry: unknown, index) => {
    const where = 'build.until[' + index + ']';
    if (entry !== null && typeof entry === 'object' && 'kind' in entry && entry.kind === 'predicate') {
      const { test, reason } = fields(entry, where, ['test', 'reason'], 'predicate');
      if (typeof test !== 'function') throw new TypeError(where + ' must supply a predicate function');
      return predicate(test as ReturnType<typeof predicate>['test'], word(reason, where + '.reason'));
    }
    const { command, args, timeoutMs, script } = fields(entry, where, ['command', 'args', 'timeoutMs', 'script'], 'command');
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new TypeError(where + '.args must be strings without NUL bytes');
    }
    const executable = word(command, where + '.command');
    if (executable.includes('\0')) throw new TypeError(where + '.command cannot contain a NUL byte');
    if (script !== undefined && (typeof script !== 'string' || !/^\.{1,2}\//u.test(script))) {
      throw new TypeError(where + '.script must be a workflow-relative file path');
    }
    return { command: executable, args: args as string[], ...(typeof script === 'string' && { script }), ...(timeoutMs === undefined ? {} : { timeoutMs: positive(timeoutMs, where + '.timeoutMs') }) };
  });
}

function compileTicketDecisions<Seat>(nodes: { id: string; node: Readonly<Record<string, unknown>> }[],
  engine: (alias: unknown, where: string) => Seat, buildId: string) {
  const phases = ['ready', 'route', 'progress'] as const;
  type Phase = typeof phases[number];
  const decisions: Partial<Record<Phase, TicketDecision & { seat: Seat }>> = {};
  const destinations = { ready: [buildId, 'defer'], route: ['progress', 'done'], progress: ['repeat', 'pause'] };
  const facts = { ready: ['intake.ticket', 'intake.blockers', 'deliveries'], route: ['checks', 'review'], progress: ['loop.history', 'review', 'budget'] };
  for (const { id } of nodes) if (!phases.some(phase => id === phase)) throw new TypeError('Unknown ticket decision position ' + id);
  for (const phase of phases) {
    const entry = nodes.find(node => node.id === phase);
    if (!entry) continue;
    const node = entry.node as unknown as TicketDecision;
    exact(node.name, phase, phase + '.name');
    defineQuestions(node.questions);
    if (!node.on || !Object.hasOwn(node.questions, node.on.property)) throw new TypeError(phase + ': unknown on property ' + node.on?.property);
    const levels = Object.keys(node.questions[node.on.property]!.levels);
    const branches = Object.entries(node.on.branches);
    if (branches.length !== levels.length || branches.some(([key, target]) => !levels.includes(key) || !destinations[phase].includes(target))) {
      throw new TypeError(phase + ': invalid decision branch');
    }
    if (phase === 'ready' && node.questions[node.on.property]!.mode === 'observe' &&
        destinations.ready.some(target => branches.filter(([, destination]) => destination === target).length !== 1)) {
      throw new TypeError('Observed readiness needs one level for starting and one for deferring');
    }
    for (const ref of Object.values(node.facts)) {
      if (ref.kind === 'fact' && facts[phase].includes(ref.name)) continue;
      if (ref.kind === 'decision-output') {
        const earlier = decisions[ref.stage as Phase];
        if (earlier && Object.hasOwn(earlier.questions, ref.property)) continue;
      }
      throw new TypeError(phase + ' reads an unavailable decision input ' + JSON.stringify(ref));
    }
    decisions[phase] = { ...node, seat: engine(node.engine, phase + '.engine') };
  }
  return decisions;
}

function compileProject<Seat>(value: unknown, config: {
  engine: (value: unknown, where: string) => Seat;
  family: (seat: Seat) => string;
  host?: ProjectConfig['host'];
  delegated?: boolean;
}) {
  const project = fields(value, 'project', ['name', 'max', 'body', 'over', 'issue', 'brief', 'order', 'review'], 'loop');
  if (project.issue !== undefined && typeof project.issue !== 'function') throw new TypeError('project.issue must be a block composition');
  const name = word(project.name, 'project.name');
  const max = positive(project.max, 'project.max');
  const source = fields(project.over, 'project.over', ['project', 'state'], 'linear');
  const query = { project: word(source.project, 'project.over.project'), state: word(source.state, 'project.over.state') };
  const brief = project.brief === undefined ? undefined : file(project.brief, 'prompt', 'project.brief');
  if (project.order !== undefined && JSON.stringify(project.order) !== JSON.stringify(['unblocked', 'priority', 'most-unblocking'])) {
    throw new TypeError('project.order must be unblocked, priority, most-unblocking');
  }
  function compilePlan(value: unknown) {
    const review = fields(value, 'project.review', ['plan', 'agree']);
    const plan = fields(review.plan, 'project.review.plan', ['engine', 'prompt'], 'agent-check');
    const agree = fields(review.agree, 'project.review.agree', ['name', 'prompt'], 'human-gate');
    return { seat: config.engine(plan.engine, 'project.review.plan.engine'), plan: file(plan.prompt, 'prompt', 'project.review.plan.prompt'),
      gate: word(agree.name, 'project.review.agree.name'), agree: file(agree.prompt, 'prompt', 'project.review.agree.prompt') };
  }
  const planReview = project.review === undefined ? undefined : compilePlan(project.review);
  const ticket = fields(project.body, 'ticket', ['name', 'worktree', 'nodes'], 'dag');
  const ticketName = word(ticket.name, 'ticket.name');
  const base = word(fields(ticket.worktree, 'ticket.worktree', ['from']).from, 'ticket.worktree.from');
  const nodes = Object.entries(objectAt(ticket.nodes, 'ticket.nodes')).map(([id, value]) => {
    word(id, 'ticket node ID');
    const node = objectAt(value, id);
    return { id, node, kind: node.kind ?? objectAt(node.job, id + '.job').kind };
  });
  if (nodes.filter(node => node.kind !== 'decision').length !== 3) throw new TypeError('Ticket must have one build loop, one human gate and one pull request');
  function step(kind: string) {
    const matches = nodes.filter(node => node.kind === kind);
    if (matches.length !== 1) throw new TypeError('Ticket needs exactly one ' + kind);
    return matches[0]!;
  }
  const buildStep = step('loop');
  const approvalStep = step('human-gate');
  const shipStep = step('pull-request');
  function dependent(spec: typeof shipStep, parent: string, properties: string[]) {
    const node = fields(spec.node, spec.id, ['needs', 'job']);
    needs(node.needs, parent, spec.id + '.needs');
    return fields(node.job, spec.id + '.job', properties, spec.kind as string);
  }
  const ship = dependent(shipStep, approvalStep.id, ['base']);
  exact(ship.base, base, shipStep.id + '.job.base');
  if (config.host) exact(config.host.branch, base, 'host.branch');
  const gate = dependent(approvalStep, buildStep.id, ['name', 'prompt']);
  const build = fields(buildStep.node, buildStep.id, ['name', 'max', 'body', 'until', 'review', 'commit', 'stop'], 'loop');
  if (build.stop !== undefined) {
    const stop = fields(build.stop, 'build.stop', ['done', 'repair', 'stalled']);
    exact(stop.done, 'checkpoint', 'build.stop.done');
    exact(stop.repair, 'repeat', 'build.stop.repair');
    exact(stop.stalled, 'session', 'build.stop.stalled');
    if (!build.commit) throw new TypeError('build.stop.done checkpoint requires build.commit');
    if (nodes.some(node => node.kind === 'decision' && ['route', 'progress'].includes(node.id))) {
      throw new TypeError('Use either the verified build stop rule or custom route and progress decisions');
    }
  }
  if (build.commit !== undefined && typeof build.commit !== 'boolean') throw new TypeError('build.commit must be a boolean');
  if (build.commit && config.host && !config.delegated && typeof config.host.target.checkpoint !== 'function') throw new TypeError('build.commit needs a local checkpoint binding');
  const writer = fields(build.body, buildStep.id + '.body', ['label', 'engine', 'prompt', 'memory', 'session'], 'agent-job');
  if (writer.session !== undefined && writer.session !== 'fresh' && writer.session !== 'continue') throw new TypeError('build.body.session must be continue or fresh');
  const names = {
    ticket: ticketName, buildNode: buildStep.id, buildLoop: word(build.name, 'build loop name'), writer: word(writer.label, 'agent label'),
    approveNode: approvalStep.id, gate: word(gate.name, 'human gate name'), shipNode: shipStep.id,
  };
  fields(writer.memory, 'build.body.memory', [], 'curate');
  const writerSeat = config.engine(writer.engine, 'build.body.engine');
  const panel = fields(build.review, 'build.review', ['reviewers', 'synthesise', 'verify'], 'review-panel');
  if (!Array.isArray(panel.reviewers) || panel.reviewers.length !== 3) throw new TypeError('build.review must declare spec, standards and simplify reviewers');
  const roles = new Set<string>();
  const review = panel.reviewers.map((entry: unknown) => {
    const { name, review, format } = fields(entry, 'reviewer', ['name', 'review', 'format']);
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name) || roles.has(name) ||
        !(format === 'findings' || (format === undefined && ['spec', 'standards', 'simplify'].includes(name)))) throw new TypeError('Reviewer must have a unique name: spec, standards or simplify');
    roles.add(name);
    const spec = fields(review, String(name) + '.review', ['engine', 'prompt'], 'agent-check');
    const seat = config.engine(spec.engine, String(name) + '.review.engine');
    if (config.family(seat) === config.family(writerSeat)) throw new TypeError(String(name) + ' reviewer must use a different model family from the builder');
    return { name, ...(format === 'findings' && { format: 'findings' as const }), seat, prompt: file(spec.prompt, 'prompt', String(name) + '.review.prompt') };
  });

  function panelCheck(name: 'synthesise' | 'verify') {
    if (panel[name] === undefined) return;
    const spec = fields(panel[name], name, ['engine', 'prompt'], 'agent-check');
    return { seat: config.engine(spec.engine, name + '.engine'), prompt: file(spec.prompt, 'prompt', name + '.prompt') };
  }
  const synthesise = panelCheck('synthesise');
  const verify = panelCheck('verify');
  if (synthesise && !verify) throw new TypeError('synthesise requires a verify agent check');
  if (verify) {
    const conflict = review.find(role => config.family(role.seat) === config.family(verify.seat));
    if (conflict) throw new TypeError('verify.engine must use a different model family from the ' + conflict.name + ' reviewer so an independent model checks its findings');
  }

  const loop = {
    body: writerSeat, ...(writer.session && { session: writer.session as 'continue' | 'fresh' }), review, ...(synthesise && { synthesise }), ...(verify && { verify }), ...(build.max !== undefined && { max: positive(build.max, 'build.max') }), ...(build.commit === true && { commit: true }),
    until: checks(build.until),
  };
  const files = {
    build: file(writer.prompt, 'prompt', 'build.body.prompt'),
    approve: file(gate.prompt, 'prompt', 'approve.job.prompt'),
  };
  const decisions = compileTicketDecisions(nodes.filter(entry => entry.kind === 'decision'), config.engine, buildStep.id);
  return { name, query, max, brief, ordered: project.order !== undefined, planReview, loop, files, base, names, decisions, issue: project.issue as Project['issue'] };
}

function workflowFile(value: string | URL): URL {
  if (value instanceof URL) return value;
  return /^[a-z][a-z0-9+.-]*:/iu.test(value) ? new URL(value) : pathToFileURL(resolve(value));
}

function atDeclaration<T>(url: URL, read: () => T): T {
  try { return read(); }
  catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    const path = fileURLToPath(url);
    // The declaration can also be constructed in memory. Point to its entry when
    // the failing property has no literal in the supplied workflow module.
    let line = 1;
    try {
      const lines = readFileSync(url, 'utf8').split(/\r?\n/u);
      const role = /^(spec|standards|simplify)\.review/.exec(cause.message)?.[1];
      const alias = /has no engine configured for (.+)$/u.exec(cause.message)?.[1];
      const nodeName = /^(\w+)\.(?:needs|job)\b/u.exec(cause.message)?.[1];
      const option = /has unknown field (\w+)/u.exec(cause.message)?.[1];
      const max = /^(project|build)\.max\b/u.exec(cause.message)?.[1];
      let near = -1;
      if (role) near = lines.findIndex(value => value.includes("name: '" + role + "'") || value.includes('name: "' + role + '"'));
      else if (alias) near = lines.findIndex(value => value.includes("'" + alias + "'") || value.includes('"' + alias + '"'));
      else if (option) near = lines.findIndex(value => new RegExp('\\b' + option + '\\s*:').test(value));
      else if (max) {
        const section = lines.findIndex(value => value.includes("name: '" + max + "'") || value.includes('name: "' + max + '"'));
        near = lines.findIndex((value, index) => index >= section && /\bmax\s*:/u.test(value));
        if (near < 0) near = section;
      } else if (nodeName) near = lines.findIndex(value => value.trimStart().startsWith(nodeName + ':'));
      else {
        const field = /^(\w+)/u.exec(cause.message)?.[1];
        if (field) near = lines.findIndex(value => new RegExp('\\b' + field + '\\s*:').test(value));
      }
      if (near >= 0) line = near + 1;
    } catch { /* In-memory declarations have no source text. */ }
    throw new TypeError(`${path}:${line}: ${cause.message}`, { cause });
  }
}

function compileAt(url: URL, declaration: unknown, config: ProjectConfig) {
  const project = atDeclaration(url, () => compileProject(declaration, {
    host: config.host, delegated: Boolean(config.runIssue),
    engine: (alias, where) => engine(config.engines, alias, where),
    family: seat => seat.identity.modelFamily,
  }));
  for (const stage of Object.values(project.decisions)) validateDecisionSeat(stage.seat);
  return project;
}

function validateProjectFiles(url: URL, config: Pick<ProjectConfig, 'projectRules' | 'openItems'>, project: ReturnType<typeof compileProject>) {
  if (project.brief) renderPrompt(readPrompt(url, project.brief), { current: '', goal: '', description: '', issues: '', delivered: '', remaining: '' });
  if (project.planReview) {
    renderPrompt(readPrompt(url, project.planReview.plan), { snapshot: '', delivered: '', diff: '', remaining: '' });
    renderPrompt(readPrompt(url, project.planReview.agree), { proposals: '', delivered: '' });
  }
  const common = {
    ticket: '', brief: '', memory: '', projectBrief: '',
    ...(typeof config.projectRules === 'string' && { projectRules: config.projectRules }),
    ...(typeof config.openItems === 'string' && { openItems: config.openItems }),
  };
  renderPrompt(readPrompt(url, project.files.build), { ...common, feedback: '' });
  for (const role of project.loop.review) renderPrompt(readPrompt(url, role.prompt), { ...common, diff: '', checkEvidence: '', builderReport: '', commitMessage: '' });
  if (project.loop.synthesise) renderPrompt(readPrompt(url, project.loop.synthesise.prompt), { projectBrief: '', brief: '', findings: '' });
  if (project.loop.verify) renderPrompt(readPrompt(url, project.loop.verify.prompt), { projectBrief: '', brief: '', others: '', finding: '', diff: '', checkEvidence: '', memory: '', builderReport: '', commitMessage: '', projectRules: '' });
  const approve = readPrompt(url, project.files.approve);
  renderPrompt(approve, { projectBrief: '', ticket: '', destination: '', brief: '', checks: '', base: '', tree: '', held: '', report: '', milestone: '', reviewedDiff: '', builderReport: '', commitMessage: '' });
  if (project.loop.commit && !/\{\{\s*milestone\s*\}\}/u.test(approve.source)) {
    throw new Error(approve.path + ':1: checkpoint approval requires {{milestone}}');
  }
  renderPrompt(readContinuePrompt(url), { ticket: '', reason: '', open: '' });
  const examples: string[] = [];
  if (project.query.project === 'PROJECT-ID') examples.push('workflow.ts: replace PROJECT-ID with the Linear project ID');
  for (const check of project.loop.until) {
    if (!('script' in check) || !check.script) continue;
    const script = readPrompt(url, check.script);
    if (script.source.includes('@obversa-example-acceptance') || script.source.includes("assert.equal(output.trim(), '42', 'The program must return 42.');")) {
      examples.push(check.script + ': replace the example 42 assertion with your project acceptance check');
    }
    const nul = script.source.indexOf('\0');
    if (nul !== -1) throw new Error(check.script + ':' + (script.source.slice(0, nul).split('\n').length) + ': check script contains a NUL byte');
  }
  if (examples.length) throw new Error(examples.join('\n'));
}

/** Check local inputs before opening operator connections on a fresh start. */
export function checkProjectSetup(workflowUrl: string | URL, settings: ProjectSettings, declaration: unknown) {
  const url = workflowFile(workflowUrl);
  atDeclaration(new URL('./obversa.config.ts', url), () => {
    positive(settings.workerTimeoutMs, 'workerTimeoutMs');
    if (settings.workerTimeoutMs > 2_147_483_647) throw new TypeError('workerTimeoutMs exceeds the timer limit');
    positive(settings.tokenBudget, 'tokenBudget');
    word(settings.records, 'records');
    word(settings.worktrees, 'worktrees');
    if (typeof settings.bindings !== 'function') throw new TypeError('Set bindings in obversa.config.ts');
    for (const [alias, engine] of Object.entries(settings.engines)) {
      word(alias, 'engine alias');
      word(engine.adapter, alias + '.adapter');
      word(engine.model, alias + '.model');
    }
  });
  const project = atDeclaration(url, () => compileProject(declaration, {
      engine(value, where) {
        const alias = word(value, where);
        if (!Object.hasOwn(settings.engines, alias)) throw new TypeError(where + ' has no engine configured for ' + alias);
        return settings.engines[alias]!;
      },
      // Alias validation can identify the same declared model. Bound seats also
      // report their effective model family, checked by compileAt before intake.
      family: seat => seat.model,
    }));
  for (const stage of Object.values(project.decisions)) {
    if (/(?:^|[-:/])latest$/i.test(stage.seat.model)) throw new TypeError(stage.name + '.engine needs a pinned decision model');
  }
  const errors = [...(settings.bindings?.setupIssues ?? [])];
  try { validateProjectFiles(url, settings, project); }
  catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  if (errors.length) throw new Error(errors.join('\n'));
  return new Set([...(project.planReview ? [project.planReview.seat.adapter] : []), project.loop.body.adapter, ...project.loop.review.map(role => role.seat.adapter),
    ...(project.loop.synthesise ? [project.loop.synthesise.seat.adapter] : []),
    ...(project.loop.verify ? [project.loop.verify.seat.adapter] : []),
    ...Object.values(project.decisions).map(stage => stage.seat.adapter)]);
}

/** Open the configured bindings to check the connections without polling for work. */
export async function validateProject(workflowUrl: string | URL, settings: ProjectSettings, declaration: unknown): Promise<void> {
  const url = workflowFile(workflowUrl);
  const errors = new Set<string>();
  let adapters = new Set<string>();
  try { adapters = checkProjectSetup(url, settings, declaration); }
  catch (error) { errors.add(error instanceof Error ? error.message : String(error)); }
  if (settings.bindings) {
    const directory = dirname(fileURLToPath(url));
    try {
      const options = objectAt(declaration, 'project');
      const bindings = await settings.bindings({ ...settings, records: resolve(directory, settings.records), worktrees: resolve(directory, settings.worktrees) });
      for (const adapter of adapters) {
        if (typeof bindings?.engines?.[adapter] !== 'function') throw new TypeError('Missing engine factory for ' + adapter + ' in project bindings');
      }
      for (const [name, binding] of Object.entries({
        ...((options.brief !== undefined || options.order !== undefined || options.review !== undefined) && { 'tracker.project': bindings?.tracker?.project }),
        ...(options.review !== undefined && { 'tracker.apply': bindings?.tracker?.apply }),
        'tracker.ready': bindings?.tracker?.ready, 'tracker.markDelivered': bindings?.tracker?.markDelivered,
        'curate.recall': bindings?.curate?.recall, 'host.open': bindings?.host?.open,
        'host.target.signoff': bindings?.host?.target?.signoff, 'host.target.land': bindings?.host?.target?.land,
      })) {
        if (typeof binding !== 'function') throw new TypeError('Missing ' + name + ' in project bindings');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (![...errors].some(previous => previous.includes(message))) errors.add(message);
    }
  }
  if (errors.size) throw new Error([...errors].join('\n'));
}

/** Run the imported declaration. Its module URL resolves relative prompt and question paths. */
export async function runProject(workflowUrl: string | URL, config: ProjectConfig, declaration: unknown,
  dispatch?: { admit(ticket: ProjectTicket, snapshot: ProjectSnapshot | undefined): Promise<void>; changed(): void },
): Promise<Outcome | undefined> {
  const url = workflowFile(workflowUrl);
  const project = compileAt(url, declaration, config);
  const needsSnapshot = Boolean(project.brief || project.ordered || project.planReview);
  if (needsSnapshot && !config.tracker.project) throw new TypeError('Project delivery needs tracker.project');
  if (project.planReview && !config.tracker.apply) throw new TypeError('Project plan review needs tracker.apply');
  const { target } = config.host;
  const destination = word(target.destination, 'host.target.destination');
  const key = JSON.stringify([config.runId ?? '', project.query, project.base, destination]);
  const declarationFor = (landingRetrySafe: boolean) => digestJson(JSON.parse(JSON.stringify({
    declaration, url: url.href, destination, projectRules: config.projectRules, openItems: config.openItems,
    projectBrief: config.projectBrief, ...(config.runIssue && { runIssue: true }),
    ...(project.planReview && { planSeat: project.planReview.seat.identity }),
    decisionSeats: Object.values(project.decisions).map(stage => stage.seat.identity),
    ...(project.loop.synthesise && { synthesise: project.loop.synthesise.seat.identity }),
    ...(project.loop.verify && { verify: project.loop.verify.seat.identity }),
    ...(config.obligationReview ? { obligationReview: true, ...(config.browserVerification && {browserVerification:true}), ...(config.normalizeWorktree && { normalizeWorktree:true }), ...(config.checkEnvironment && {checkEnvironment:true}), ...(config.finalWideCheck && {finalWideCheck:true}) } : config.reviewRepair && { reviewRepair: true }),
    ...(landingRetrySafe && { landingRetrySafe: true }),
    seats: [project.loop.body, ...project.loop.review.map(entry => entry.seat)].map(seat => seat.identity),
  }, (_, value) => typeof value === 'function' ? value.toString() : value)));
  const unmarked = declarationFor(false);
  const declarationId = target.landingRetrySafe ? declarationFor(true) : unmarked;
  return withTicketProjectRecord(word(config.records, 'records'), key, async (record) => {
    const attempted = new Set<string>();
    const deferred = new Set<string>();
    const waitingPlans = new Map<string, Outcome>();
    const waitingIssues = new Map<string, Outcome>();
    const issueInboxes = new Map<string, RunCallbacks>();
    const pauses: Outcome[] = [];
    const resolved = (state: string) => state === 'completed' || state === 'canceled';
    const eligible = (item: ProjectTicket) => item.blockers
      ? item.blockers.every(blocker => resolved(blocker.state))
      : !item.blockedBy?.some(blocker => !record.completed.has(blocker));
    for (;;) {
      if (config.resumeTicket && (!record.pending.has(config.resumeTicket) || attempted.has(config.resumeTicket))) break;
      const held = new Set<string>();
      for (const saved of record.plans.values()) {
        if (saved.declaration !== declarationId || !project.planReview) throw Error('Restore the workflow to finish the pending project plan review');
        const id = saved.delivery.id;
        const callbacks = config.host.approvals ? await config.host.approvals(id) : (await config.host.open(id, project.base)).callbacks;
        const previous = waitingPlans.get(id);
        const posted = previous?.data as { requestId?: string } | undefined;
        if (posted?.requestId && (await callbacks!.listPending()).some(row => row.requestId === posted.requestId)) {
          for (const target of parkedPlanTargets(previous!)!) held.add(target);
          continue;
        }
        const outcome = await runProjectPlan({
          ...saved, delivered: saved.delivery, completed: saved.completed ?? [...record.completed], seat: project.planReview.seat, gate: project.planReview.gate,
          apply: (change, replayKey) => config.tracker.apply!(project.query, change, replayKey),
        }, { cwd: saved.cwd, callbacks, recordTo: join(config.records, 'plan-' + digestJson([key, id]).split(':')[1] + '.jsonl'),
          resume: true, onCallback: 'exit', monitor: config.monitor, budget: config.decisionBudget,
          signal: config.decisionTimeoutMs ? AbortSignal.timeout(config.decisionTimeoutMs) : undefined });
        if (outcome.status !== 'pass') {
          config.onDecisionWait?.(id, outcome);
          const targets = parkedPlanTargets(outcome);
          if (!targets) return outcome;
          waitingPlans.set(id, outcome);
          for (const target of targets) held.add(target);
          continue;
        }
        waitingPlans.delete(id);
        const { writes, warning } = outcome.data as { writes: { change: ProjectChange }[]; warning?: string };
        const decisions = writes.map(({ change }) => {
          const issue = change.kind === 'new' ? change.title :
            saved.snapshot.issues.find(row => row.id === change.id)?.identifier ?? change.id;
          const decision = change.kind === 'revise' ? `Revise ${issue} to “${change.title}”` :
            change.kind === 'drop' ? `Drop ${issue}` : `Add “${issue}”`;
          return decision + '. ' + change.reason;
        });
        if (warning) {
          config.report?.(warning);
          decisions.push(warning);
        }
        await record.finishPlan(id, decisions);
        if (writes.length) dispatch?.changed();
      }
      // Interrupted work resumes first. A parked ticket rejoins ordinary priority ordering when answered.
      let pending = [...record.pending.values()].find(item => (!config.resumeTicket || item.id === config.resumeTicket) && !item.parked && !held.has(item.id) && !attempted.has(item.id));
      const available = [];
      for (const item of record.pending.values()) {
        if ((config.resumeTicket && item.id !== config.resumeTicket) || !item.parked || held.has(item.id)) continue;
        const { summary, requestId } = item.parked;
        const inbox = requestId ? issueInboxes.get(item.id) ?? (config.host.approvals
          ? await config.host.approvals(item.id) : (await config.host.open(item.id, project.base)).callbacks) : undefined;
        const history = await inbox?.history(requestId);
        const stillWaiting = history ? !history.some(event => event.kind === 'callback-submitted')
          : config.isIssueWaiting ? await config.isIssueWaiting(item.id) : attempted.has(item.id);
        if (stillWaiting) {
          if (waitingIssues.has(item.id)) continue;
          const outcome: Outcome = { status: 'paused', summary };
          waitingIssues.set(item.id, outcome);
          const posted = history?.find(event => event.kind === 'callback-requested');
          if (posted) config.onDecisionWait?.(item.id, { ...outcome, data: posted.request });
        } else {
          waitingIssues.delete(item.id);
          attempted.delete(item.id);
          available.push(item);
        }
      }
      const resumingInterrupted = pending !== undefined;
      let snapshot: ProjectSnapshot | undefined;
      let value: ProjectTicket | undefined = pending;
      let decisionOutputs = pending?.decisionOutputs;
      let readinessSpent = 0;
      let deadline: AbortSignal | undefined;
      if (value === undefined) {
        if (!available.length && record.completed.size + record.pending.size >= project.max &&
            (pauses.length || waitingIssues.size || waitingPlans.size)) break;
        // A saved ticket uses its own captured files. Check editable sources before starting fresh work.
        const checkingFirstTicket = attempted.size === 0;
        if (checkingFirstTicket && !available.length) validateProjectFiles(url, config, project);
        let ready = await config.tracker.ready(project.query);
        snapshot = needsSnapshot ? await config.tracker.project!(project.query) : undefined;
        const resumable = new Set(available.map(item => item.id));
        ready = [...ready, ...available.filter(item => !ready.some(ticket => ticket.id === item.id))];
        if (available.length && record.completed.size + record.pending.size >= project.max) {
          ready = ready.filter(item => resumable.has(item.id));
        }
        if (project.ordered) ready = orderProjectTickets(ready, snapshot!, record.completed);
        value = ready.find(item =>
          (!config.resumeTicket || item.id === config.resumeTicket) && !held.has(item.id) && !record.completed.has(item.id) && (!record.pending.has(item.id) || resumable.has(item.id)) && !attempted.has(item.id) && !deferred.has(item.id) &&
          (project.ordered ? projectTicketUnblocked(item, snapshot!, record.completed) : project.decisions.ready || eligible(item)));
        if (!value) {
          if (snapshot && !pauses.length && !waitingIssues.size && !waitingPlans.size) {
            const remaining = snapshot.issues.filter(issue => !resolved(issue.state) && !record.completed.has(issue.id));
            if (remaining.length) return { status: 'paused', summary: 'No project issue can start. Remaining: ' +
              remaining.map(issue => (issue.identifier ?? issue.id) + ' (' + issue.state + ')').join(', ') };
          }
          break;
        }
        pending = record.pending.get(value.id);
        decisionOutputs = pending?.decisionOutputs;
        if (pending) value = pending;
        if (!pending && record.completed.size + record.pending.size >= project.max) {
          pauses.push({ status: 'paused', summary: project.name + ' reached its limit of ' + project.max +
            ' tickets. ' + value.id + ' is still ready. Increase max to continue with this project record.' });
          break;
        }
        if (!pending && (!checkingFirstTicket || available.length)) validateProjectFiles(url, config, project);
        await dispatch?.admit(value, snapshot);
        const readiness = !pending && project.decisions.ready;
        if (readiness) {
          const canStart = project.ordered ? projectTicketUnblocked(value, snapshot!, record.completed) : eligible(value);
          const raw: Record<string, JsonValue> = {
            'intake.ticket': { id: value.id, brief: value.brief },
            'intake.blockers': value.blockers
              ? [...value.blockers].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, state }) =>
                ({ id, state, resolved: resolved(state), delivered: state === 'completed' }))
              : [...(value.blockedBy ?? [])].sort().map(id => ({ id, delivered: record.completed.has(id) })),
            deliveries: [...record.completed].sort(),
          };
          const facts = Object.fromEntries(Object.entries(readiness.facts).map(([name, ref]) =>
            [name, raw[ref.kind === 'fact' ? ref.name : '']!]));
          const id = digestJson({ project: key, declarationId, ticket: value.id, facts, canStart });
          deadline = config.decisionTimeoutMs ? AbortSignal.timeout(config.decisionTimeoutMs) : undefined;
          const callbacks = config.host.approvals ? await config.host.approvals(value.id) :
            (await ticketInbox(config.records, destination)(value.id)).callbacks;
          const control = readiness.on.property;
          const destinationForRule = canStart ? project.names.buildNode : 'defer';
          const level = Object.keys(readiness.on.branches).find(key => readiness.on.branches[key] === destinationForRule);
          const question = readiness.questions[control]!;
          let ruleValue: string | number | boolean | null = level ?? null;
          if (level !== undefined && question.type === 'noul') ruleValue = level === 'true';
          if (level !== undefined && question.type === 'score') ruleValue = Number(level);
          const job = pipeline('intake', [{ name: 'ready', retrySafe: true, job: fnJob('ready', async ctx => {
            const outcome = await evaluateDecision(readiness, facts, { [control]: ruleValue }, ctx);
            if (canStart || outcome.status !== 'pass') return outcome;
            const data = outcome.data as { route: string };
            return { ...outcome, summary: 'Ticket is waiting for unresolved blockers',
              data: { ...data, decisionRoute: data.route, route: 'defer', blockers: raw['intake.blockers'] } };
          }) }]);
          const result = await run(job, {
            cwd: config.records, recordTo: join(config.records, 'ready-' + id.replace(':', '-') + '.jsonl'), resume: true,
            callbacks, onCallback: 'exit', budget: config.decisionBudget, signal: deadline,
          });
          const outcome = (result.outcome.data as { ready?: Outcome } | undefined)?.ready ?? result.outcome;
          if (outcome.status === 'fail') return outcome;
          if (outcome.status !== 'pass') {
            attempted.add(value.id);
            config.onDecisionWait?.(value.id, outcome);
            pauses.push(outcome);
            continue;
          }
          const output = outcome.data as { properties: Record<string, string | number | boolean | null>; route: string };
          if (output.route === 'defer' || !canStart) {
            deferred.add(value.id);
            config.report?.(value.id + (canStart ? ' deferred by ticket readiness' : ' waiting for unresolved blockers'));
            continue;
          }
          if (result.budget && (result.usage.unmeasuredCalls || result.budget.remaining <= 0)) {
            attempted.add(value.id);
            pauses.push({ status: 'paused', summary: value.id + (result.usage.unmeasuredCalls
              ? ': readiness token usage is unknown' : ': readiness consumed the ticket token budget') });
            continue;
          }
          readinessSpent = result.budget?.spent ?? 0;
          decisionOutputs = { ready: output.properties };
        }
      }
      if (resumingInterrupted && dispatch) await dispatch.admit(value, needsSnapshot ? await config.tracker.project!(project.query) : undefined);
      const retrySafe = target.landingRetrySafe === true && (!pending || pending.declaration === declarationId);
      if (pending?.declaration && pending.declaration !== declarationId && pending.declaration !== unmarked) {
        throw new Error('The declaration changed for pending ticket ' + pending.id + '. Restore its workflow and settings to resume.');
      }
      attempted.add(value.id);
      const ticket = { id: word(value.id, 'ticket.id'), brief: word(value.brief, 'ticket.brief') };
      const issue = snapshot?.issues.find(issue => issue.id === ticket.id);
      if (snapshot && !issue) throw Error('Ready ticket is absent from the project snapshot: ' + ticket.id);
      const title = pending?.title ?? issue?.title ?? (config.runIssue ? ticket.id : undefined);
      const projectBrief = pending ? pending.projectBrief : project.brief
        ? [config.projectBrief, renderProjectBrief(readPrompt(url, project.brief), snapshot!, record.deliveries, ticket.id)].filter(Boolean).join('\n\n')
        : config.projectBrief ?? (project.planReview || config.runIssue ? '' : undefined);
      const reviewPrompts = pending ? pending.reviewPrompts : project.planReview && {
        planPrompt: readPrompt(url, project.planReview.plan), agreePrompt: readPrompt(url, project.planReview.agree) };
      const start = () => pending === undefined && record.start({ ...ticket, declaration: declarationId, ...(title && { title }),
        ...(projectBrief !== undefined && { projectBrief }), ...(reviewPrompts && { reviewPrompts }), ...(decisionOutputs && { decisionOutputs }) });
      let execution: Awaited<ReturnType<NonNullable<ProjectConfig['runIssue']>>>;
      if (config.runIssue) {
        await start();
        execution = await config.runIssue({ ticket: ticket.id, brief: ticket.brief, ...(projectBrief !== undefined && { projectBrief }) });
      } else {
        const job = ticketDelivery({
          initialBuilderSession: config.initialBuilderSession?.(ticket.id),
          initialBuilderTree: config.initialBuilderTree?.(ticket.id),
          outcomeBuilderSession: config.outcomeBuilderSession,
          ...(projectBrief !== undefined && { projectBrief }),
          ...(project.issue && { issue: project.issue }), ticket: ticket.id, brief: ticket.brief, destination, loop: project.loop, decisions: project.decisions, decisionOutputs, names: project.names,
          projectRules: config.projectRules, openItems: config.openItems,
          files: { ...project.files, workflowUrl: url },
          approveReviewHandoff: config.approveReviewHandoff,
          finalReview: config.finalReview,
          normalizeWorktree: config.normalizeWorktree,
          checkEnvironment: config.checkEnvironment,
          finalWideCheck: config.finalWideCheck,
          browserVerification: config.browserVerification,
          obligationReview: config.obligationReview,
          reviewRepair: config.reviewRepair,
          classifyCheckFailure: config.classifyCheckFailure,
          checkBlocker: config.checkBlocker,
          verifyCriteria: config.verifyCriteria,
          memory: (_, signal) => config.curate.recall(ticket.brief, { signal }),
          checkpoint: target.checkpoint && ((candidate, ctx) => target.checkpoint!(candidate, ctx)),
          signoff: (candidate, question, ctx, gateName) => target.signoff(candidate, question, ctx, gateName),
          landingRetrySafe: retrySafe || undefined,
          checksRetrySafe: config.checksRetrySafe === true,
          isolatedWorkRetrySafe: config.isolatedWorkRetrySafe === true,
          serialReviews: config.serialReviews,
          editablePrompts: config.editablePrompts,
          land: (candidate, ctx) => target.land(candidate, ctx),
        });
        await start();
        const session = await config.host.open(ticket.id, project.base);
        if (session.commit || !session.cwd || !session.callbacks || !session.recordTo || session.recordTo === 'auto') {
          throw new TypeError('The ticket host must provide a worktree, stored approvals and an explicit run record, with automatic commits disabled');
        }
        issueInboxes.set(ticket.id, session.callbacks);
        let budget = session.budget;
        if (readinessSpent > 0 && config.decisionBudget !== undefined) {
          const limit = Math.min(config.decisionBudget, typeof budget === 'number' ? budget : budget?.limit ?? Infinity) - readinessSpent;
          if (limit <= 0) { pauses.push({ status: 'paused', summary: ticket.id + ': readiness consumed the ticket token budget' }); continue; }
          budget = typeof budget === 'object' ? { ...budget, limit } : limit;
        }
        if (project.loop.max === undefined && !(typeof budget === 'number' ? Number.isSafeInteger(budget) && budget > 0 :
          budget && !budget.soft && Number.isSafeInteger(budget.limit) && budget.limit > 0)) {
          throw new TypeError('An uncapped ticket needs a positive hard token budget');
        }
        const progress = ticketProgress(ticket.id, project.names.writer, config.report);
        let stopReason: string | undefined;
        const result = await run(job, {
          ...session, budget, signal: deadline && session.signal ? AbortSignal.any([deadline, session.signal]) : deadline ?? session.signal, onCallback: 'exit',
          onEvent(event) {
            session.onEvent?.(event);
            progress.observe(event);
            if (event.kind === 'dag:kickback' && event.to === 'build' && !event.accepted
                && event.limit !== undefined && event.count > event.limit) {
              stopReason = ticket.id + ' reached its limit of ' + project.loop.max + ' builds.';
            }
          },
        });
        const outcome = result.outcome.status === 'fail' && stopReason
          ? { ...result.outcome, summary: stopReason }
          : result.outcome.status === 'pass' ? result.outcome : progress.outcome(result.outcome);
        execution = { outcome, cwd: session.cwd, recordPath: result.recordPath ?? session.recordTo };
      }
      const { outcome, cwd, recordPath } = execution;
      if (outcome.status === 'paused') {
        const pause = outcome.data as { ownerWait?: string; requestId?: string; resumeReconciliation?: boolean } | undefined;
        const marker = pause?.ownerWait;
        const inbox = issueInboxes.get(ticket.id);
        const recoveryId = pause?.resumeReconciliation === true ? pause.requestId : undefined;
        const requestId = recoveryId ?? (await inbox?.listPending?.())?.find(row => {
          const input = row.input as { kind?: string; ticket?: string; stage?: string } | null;
          return (input?.kind === 'ticket-outcome' && input.ticket === ticket.id) ||
            (typeof input?.stage === 'string' && row.gateId === 'reconcile ' + input.stage);
        })?.requestId;
        if (requestId || marker === 'brief' || marker === 'outcome' || await config.isIssueWaiting?.(ticket.id)) {
          const summary = outcome.summary ?? ticket.id + ' is waiting for its owner';
          await record.park(ticket.id, {summary, ...(requestId && {requestId})});
          waitingIssues.set(ticket.id, {...outcome,summary});
        } else {
          if (pending?.parked) await record.park(ticket.id, undefined);
          if (project.planReview) return outcome;
          pauses.push(outcome);
        }
        continue;
      }
      if (outcome.status !== 'pass') return outcome;
      if (config.runIssue && (!cwd?.trim() || !recordPath?.trim() || recordPath === 'auto')) {
        throw new TypeError('The delegated issue must provide its checkout and landed run record on pass');
      }
      const delivery = title && projectBrief !== undefined
        ? captureProjectDelivery({ id: ticket.id, title }, outcome, recordPath!, config.runIssue !== undefined) : undefined;
      await config.tracker.markDelivered(ticket.id);
      const review = delivery && reviewPrompts ? { declaration: declarationId, delivery, ...reviewPrompts,
        snapshot: await config.tracker.project!(project.query), cwd: cwd! } : undefined;
      const excluded = [...new Set([...held, ...record.pending.keys()])].filter(id => id !== ticket.id);
      await record.finish(ticket.id, delivery, review && {...review, completed:[...record.completed, ticket.id],
        ...(excluded.length && {exclude:excluded})});
      dispatch?.changed();
      deferred.clear();
    }
    pauses.push(...waitingIssues.values(), ...waitingPlans.values());
    if (pauses.length === 1) return pauses[0];
    if (pauses.length > 1) return { status: 'paused', summary: pauses.map(item => item.summary).filter(Boolean).join('\n\n') };
  });
}
