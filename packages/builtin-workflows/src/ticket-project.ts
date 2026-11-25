import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digestJson } from '@obversa/api';
import { run, type JobContext, type Outcome, type RunCallbacks, type RunOptions, type TeamSeat } from '@obversa/runtime';

import { ticketDelivery, type TicketDeliveryConfig } from './ticket-delivery.js';
import { readContinuePrompt, readPrompt, readSameChangeQuestion, renderPrompt } from './workflow-files.js';
import { ticketProgress } from './ticket-progress.js';
import { withTicketProjectRecord } from './ticket-project-record.js';

type File<Kind extends string> = { readonly kind: Kind; readonly path: string };
export const prompt = (path: string): File<'prompt'> => ({ kind: 'prompt', path });
export const questions = (path: string): File<'questions'> => ({ kind: 'questions', path });
export const curate = () => ({ kind: 'curate' } as const);
type Judge = { readonly kind: 'judge'; readonly file?: File<'questions'> };
export function judge(file: File<'questions'>): Judge & { readonly file: File<'questions'> };
export function judge(): Judge;
export function judge(file?: File<'questions'>): Judge {
  return file ? { kind: 'judge', file } : { kind: 'judge' };
}

export interface ProjectSource { readonly project: string; readonly state: string }
export interface ProjectTicket { readonly id: string; readonly brief: string; readonly blockedBy?: readonly string[] }

export const tickets = { linear: (source: ProjectSource) => ({ ...source, kind: 'linear' } as const) };
export const agentJob = (options: {
  readonly label: string; readonly engine: string; readonly prompt: File<'prompt'>; readonly memory: ReturnType<typeof curate>;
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
type ReviewerName = 'spec' | 'standards' | 'simplify';
export const reviewPanel = (options: {
  readonly reviewers: readonly { readonly name: ReviewerName; readonly review: ReturnType<typeof agentCheck> }[];
  readonly judge?: ReturnType<typeof judge>;
  readonly synthesise?: ReturnType<typeof agentCheck>;
  readonly verify?: ReturnType<typeof agentCheck>;
}) => ({ ...options, kind: 'review-panel' } as const);

type Build = {
  readonly name: string; readonly max?: number; readonly commit?: boolean; readonly body: ReturnType<typeof agentJob>;
  readonly until: readonly (ReturnType<typeof commandSucceeds> | ReturnType<typeof predicate>)[];
  readonly review: ReturnType<typeof reviewPanel>;
};
type Ticket = {
  readonly name: string; readonly worktree: { readonly from: string };
  readonly nodes: Readonly<Record<string,
    (Build & { readonly kind: 'loop' }) |
    { readonly needs: readonly string[]; readonly job: ReturnType<typeof humanGate> | ReturnType<typeof pullRequestJob> }>>;
};
type Project = {
  readonly name: string; readonly max: number; readonly body: Ticket & { readonly kind: 'dag' };
  readonly over: ReturnType<typeof tickets.linear>;
};
export function loop(options: Build): Build & { readonly kind: 'loop' };
export function loop(options: Project): Project & { readonly kind: 'loop' };
export function loop(options: Build | Project) { return { ...options, kind: 'loop' } as const; }
export const dag = <const Definition extends Ticket>(options: Definition) => ({ ...options, kind: 'dag' } as const);
export const defineJob = (job: Project & { readonly kind: 'loop' }) => job;

export interface ProjectSettings {
  readonly engines: Readonly<Record<string, { readonly adapter: string; readonly model: string }>>;
  readonly judge?: string;
  readonly sameChange?: string;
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
  approvals?(settings: ProjectSettings, ticket: string): Promise<RunCallbacks>;
};

export interface ProjectConfig {
  readonly engines: Readonly<Record<string, TeamSeat>>;
  readonly judge?: string;
  readonly sameChange?: string;
  readonly records: string;
  readonly report?: (line: string) => void;
  readonly projectRules?: string;
  readonly openItems?: string;
  readonly runId?: string;
  readonly curate: {
    recall(brief: string, options: { readonly signal: AbortSignal }): Promise<{ readonly log: string; readonly rules: string }>;
  };
  readonly tracker: {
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

function file(value: unknown, kind: 'prompt' | 'questions', where: string) {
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

function compileProject<Seat>(value: unknown, config: {
  engine: (value: unknown, where: string) => Seat;
  family: (seat: Seat) => string;
  host?: ProjectConfig['host'];
}) {
  const project = fields(value, 'project', ['name', 'max', 'body', 'over'], 'loop');
  const name = word(project.name, 'project.name');
  const max = positive(project.max, 'project.max');
  const source = fields(project.over, 'project.over', ['project', 'state'], 'linear');
  const query = { project: word(source.project, 'project.over.project'), state: word(source.state, 'project.over.state') };
  const ticket = fields(project.body, 'ticket', ['name', 'worktree', 'nodes'], 'dag');
  const ticketName = word(ticket.name, 'ticket.name');
  const base = word(fields(ticket.worktree, 'ticket.worktree', ['from']).from, 'ticket.worktree.from');
  const nodes = Object.entries(objectAt(ticket.nodes, 'ticket.nodes')).map(([id, value]) => {
    word(id, 'ticket node ID');
    const node = objectAt(value, id);
    return { id, node, kind: node.kind ?? objectAt(node.job, id + '.job').kind };
  });
  if (nodes.length !== 3) throw new TypeError('Ticket must have one build loop, one human gate and one pull request');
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
  const build = fields(buildStep.node, buildStep.id, ['name', 'max', 'body', 'until', 'review', 'commit'], 'loop');
  if (build.commit !== undefined && typeof build.commit !== 'boolean') throw new TypeError('build.commit must be a boolean');
  if (build.commit && config.host && typeof config.host.target.checkpoint !== 'function') throw new TypeError('build.commit needs a local checkpoint binding');
  const writer = fields(build.body, buildStep.id + '.body', ['label', 'engine', 'prompt', 'memory'], 'agent-job');
  const names = {
    ticket: ticketName, buildNode: buildStep.id, buildLoop: word(build.name, 'build loop name'), writer: word(writer.label, 'agent label'),
    approveNode: approvalStep.id, gate: word(gate.name, 'human gate name'), shipNode: shipStep.id,
  };
  fields(writer.memory, 'build.body.memory', [], 'curate');
  const writerSeat = config.engine(writer.engine, 'build.body.engine');
  const panel = fields(build.review, 'build.review', ['reviewers', 'judge', 'synthesise', 'verify'], 'review-panel');
  const judgeFile = panel.judge === undefined ? undefined : fields(panel.judge, 'build.review.judge', ['file'], 'judge').file;
  if (!Array.isArray(panel.reviewers) || panel.reviewers.length !== 3) throw new TypeError('build.review must declare spec, standards and simplify reviewers');
  const roles = new Set<unknown>(['spec', 'standards', 'simplify']);
  const review = panel.reviewers.map((entry: unknown) => {
    const { name, review } = fields(entry, 'reviewer', ['name', 'review']);
    if (!roles.delete(name)) throw new TypeError('Reviewer must have a unique name: spec, standards or simplify');
    const spec = fields(review, String(name) + '.review', ['engine', 'prompt'], 'agent-check');
    const seat = config.engine(spec.engine, String(name) + '.review.engine');
    if (config.family(seat) === config.family(writerSeat)) throw new TypeError(String(name) + ' reviewer must use a different model family from the builder');
    return { name: name as ReviewerName, seat, prompt: file(spec.prompt, 'prompt', String(name) + '.review.prompt') };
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
    body: writerSeat, review, ...(synthesise && { synthesise }), ...(verify && { verify }), ...(build.max !== undefined && { max: positive(build.max, 'build.max') }), ...(build.commit === true && { commit: true }),
    until: checks(build.until),
  };
  const files = {
    build: file(writer.prompt, 'prompt', 'build.body.prompt'),
    ...(judgeFile !== undefined && { judge: file(judgeFile, 'questions', 'build.review.judge.file') }),
    approve: file(gate.prompt, 'prompt', 'approve.job.prompt'),
  };
  return { name, query, max, loop, files, base, names };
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
  return atDeclaration(url, () => compileProject(declaration, {
    host: config.host,
    engine: (alias, where) => engine(config.engines, alias, where),
    family: seat => seat.identity.modelFamily,
  }));
}

function validateProjectFiles(url: URL, config: Pick<ProjectConfig, 'projectRules' | 'openItems' | 'sameChange'>, project: ReturnType<typeof compileProject>) {
  const common = {
    ticket: '', brief: '', memory: '',
    ...(typeof config.projectRules === 'string' && { projectRules: config.projectRules }),
    ...(typeof config.openItems === 'string' && { openItems: config.openItems }),
  };
  renderPrompt(readPrompt(url, project.files.build), { ...common, feedback: '' });
  for (const role of project.loop.review) renderPrompt(readPrompt(url, role.prompt), { ...common, diff: '', builderReport: '', commitMessage: '' });
  if (project.loop.synthesise) renderPrompt(readPrompt(url, project.loop.synthesise.prompt), { brief: '', findings: '' });
  if (project.loop.verify) renderPrompt(readPrompt(url, project.loop.verify.prompt), { brief: '', others: '', finding: '', diff: '', builderReport: '', commitMessage: '' });
  const approve = readPrompt(url, project.files.approve);
  renderPrompt(approve, { ticket: '', destination: '', base: '', tree: '', held: '', report: '', milestone: '', reviewedDiff: '', builderReport: '', commitMessage: '' });
  if (project.loop.commit && !/\{\{\s*milestone\s*\}\}/u.test(approve.source)) {
    throw new Error(approve.path + ':1: checkpoint approval requires {{milestone}}');
  }
  renderPrompt(readContinuePrompt(url), { ticket: '', reason: '', open: '' });
  if (!project.loop.synthesise && config.sameChange) readSameChangeQuestion(url);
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
  const pairwise = project.loop.synthesise ? undefined : settings.sameChange;
  if (pairwise !== undefined && !Object.hasOwn(settings.engines, pairwise)) {
    throw new TypeError('obversa.config.ts: sameChange has no engine configured for ' + pairwise);
  }
  const errors = [...(settings.bindings?.setupIssues ?? [])];
  try { validateProjectFiles(url, settings, project); }
  catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  if (errors.length) throw new Error(errors.join('\n'));
  return new Set([project.loop.body.adapter, ...project.loop.review.map(role => role.seat.adapter),
    ...(project.loop.synthesise ? [project.loop.synthesise.seat.adapter] : []),
    ...(project.loop.verify ? [project.loop.verify.seat.adapter] : []),
    ...(pairwise ? [settings.engines[pairwise]!.adapter] : [])]);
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
      const bindings = await settings.bindings({ ...settings, records: resolve(directory, settings.records), worktrees: resolve(directory, settings.worktrees) });
      for (const adapter of adapters) {
        if (typeof bindings?.engines?.[adapter] !== 'function') throw new TypeError('Missing engine factory for ' + adapter + ' in project bindings');
      }
      for (const [name, binding] of Object.entries({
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
export async function runProject(workflowUrl: string | URL, config: ProjectConfig, declaration: unknown, resolveLegacyJudge?: () => Promise<TeamSeat>): Promise<Outcome | undefined> {
  const url = workflowFile(workflowUrl);
  const project = compileAt(url, declaration, config);
  const { target } = config.host;
  const destination = word(target.destination, 'host.target.destination');
  const key = JSON.stringify([config.runId ?? '', project.query, project.base, destination]);
  const sameChange = project.loop.synthesise || config.sameChange === undefined ? undefined : engine(config.engines, config.sameChange, 'sameChange');
  const declarationFor = (landingRetrySafe: boolean, oldSeat?: TeamSeat) => digestJson(JSON.parse(JSON.stringify({
    declaration, url: url.href, destination, ...(oldSeat && { judge: config.judge }), projectRules: config.projectRules, openItems: config.openItems,
    ...(sameChange && { sameChange: sameChange.identity }),
    ...(project.loop.synthesise && { synthesise: project.loop.synthesise.seat.identity }),
    ...(project.loop.verify && { verify: project.loop.verify.seat.identity }),
    ...(landingRetrySafe && { landingRetrySafe: true }),
    seats: [project.loop.body, ...project.loop.review.map(entry => entry.seat), ...(oldSeat ? [oldSeat] : [])].map(seat => seat.identity),
  }, (_, value) => typeof value === 'function' ? value.toString() : value)));
  const unmarked = declarationFor(false);
  const declarationId = target.landingRetrySafe ? declarationFor(true) : unmarked;
  let legacySeat: TeamSeat | undefined;
  return withTicketProjectRecord(word(config.records, 'records'), key, async (record) => {
    const attempted = new Set<string>();
    const pauses: Outcome[] = [];
    const eligible = (item: ProjectTicket) => !record.completed.has(item.id) && !record.pending.has(item.id) &&
      !item.blockedBy?.some(blocker => !record.completed.has(blocker));
    for (;;) {
      const pending = [...record.pending.values()].find(item => !attempted.has(item.id));
      let pinnedSeat: TeamSeat | undefined;
      let retrySafe = target.landingRetrySafe === true && (!pending || pending.declaration === declarationId);
      if (pending?.declaration && pending.declaration !== declarationId && pending.declaration !== unmarked) {
        if (project.files.judge && config.judge) {
          legacySeat ??= config.engines[config.judge] ?? await resolveLegacyJudge?.();
          if (legacySeat) {
            retrySafe = target.landingRetrySafe === true && pending.declaration === declarationFor(true, legacySeat);
            if (retrySafe || pending.declaration === declarationFor(false, legacySeat)) pinnedSeat = legacySeat;
          }
        }
        if (!pinnedSeat) throw new Error('The declaration changed for pending ticket ' + pending.id + '. Restore its workflow and settings to resume.');
      }
      let value: ProjectTicket | undefined = pending;
      if (value === undefined) {
        if (record.completed.size + record.pending.size >= project.max && pauses.length) break;
        // A saved ticket uses its own captured files. Check editable sources before starting fresh work.
        const checkingFirstTicket = attempted.size === 0;
        if (checkingFirstTicket) validateProjectFiles(url, config, project);
        value = (await config.tracker.ready(project.query)).find(eligible);
        if (!value) break;
        if (record.completed.size + record.pending.size >= project.max) {
          pauses.push({ status: 'paused', summary: project.name + ' reached its limit of ' + project.max +
            ' tickets. ' + value.id + ' is still ready. Increase max to continue with this project record.' });
          break;
        }
        if (!checkingFirstTicket) validateProjectFiles(url, config, project);
      }
      attempted.add(value.id);
      const ticket = { id: word(value.id, 'ticket.id'), brief: word(value.brief, 'ticket.brief') };
      const job = ticketDelivery({
        ticket: ticket.id, brief: ticket.brief, destination, loop: { ...project.loop, ...(sameChange && { sameChange }), ...(pinnedSeat && { judge: pinnedSeat }) }, names: project.names,
        projectRules: config.projectRules, openItems: config.openItems,
        files: { ...project.files, workflowUrl: url },
        memory: (_, signal) => config.curate.recall(ticket.brief, { signal }),
        checkpoint: target.checkpoint && ((candidate, ctx) => target.checkpoint!(candidate, ctx)),
        signoff: (candidate, question, ctx, gateName) => target.signoff(candidate, question, ctx, gateName),
        landingRetrySafe: retrySafe || undefined,
        land: (candidate, ctx) => target.land(candidate, ctx),
      });
      if (pending === undefined) await record.start({ ...ticket, declaration: declarationId });
      const session = await config.host.open(ticket.id, project.base);
      if (session.commit || !session.cwd || !session.callbacks || !session.recordTo || session.recordTo === 'auto') {
        throw new TypeError('The ticket host must provide a worktree, stored approvals and an explicit run record, with automatic commits disabled');
      }
      const budget = session.budget;
      if (project.loop.max === undefined && !(typeof budget === 'number' ? Number.isSafeInteger(budget) && budget > 0 :
        budget && !budget.soft && Number.isSafeInteger(budget.limit) && budget.limit > 0)) {
        throw new TypeError('An uncapped ticket needs a positive hard token budget');
      }
      const progress = ticketProgress(ticket.id, project.names.writer, config.report, Boolean(project.files.judge && config.judge));
      let stopReason: string | undefined;
      const { outcome } = await run(job, {
        ...session, onCallback: 'exit',
        onEvent(event) {
          session.onEvent?.(event);
          progress.observe(event);
          if (event.kind === 'dag:kickback' && event.to === 'build' && !event.accepted
              && event.limit !== undefined && event.count > event.limit) {
            stopReason = ticket.id + ' reached its limit of ' + project.loop.max + ' builds.';
          }
        },
      });
      if (outcome.status === 'fail' && stopReason) return { ...outcome, summary: stopReason };
      if (outcome.status === 'paused') { pauses.push(progress.outcome(outcome)); continue; }
      if (outcome.status !== 'pass') return progress.outcome(outcome);
      await config.tracker.markDelivered(ticket.id);
      await record.finish(ticket.id);
    }
    if (pauses.length === 1) return pauses[0];
    if (pauses.length > 1) return { status: 'paused', summary: pauses.map(item => item.summary).filter(Boolean).join('\n\n') };
  });
}
