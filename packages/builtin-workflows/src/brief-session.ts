import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { checkPlanChoice, planAnswers, readSessionPlan, type PlanChoice, type SessionPlan } from './session-plan.js';
import type { ProjectChange } from './project-plan.js';
import type { ConversationChoice, ConversationKind, ConversationSelection, ConversationSettings, ConversationSettingsView } from './conversation-settings.js';
import type { OwnerQueueRowFacts } from './owner-queue.js';

import { acceptedBrief, readStructuredBrief, type BriefQuestion, type QuestionDecision, type StructuredBrief, type StructuredBriefSources } from './structured-brief.js';

export type { BriefQuestion, BriefReference, StructuredBrief, StructuredBriefSources } from './structured-brief.js';
type QuestionAction = 'answer' | 'recommendation' | 'accept' | 'dismiss' | 'reopen';
export interface BriefSessionSource {
  title: string; issueId?: string; cwd: string; artifactPath: string; initialArtifact?: string; instructions: string;
  questions: readonly BriefQuestion[];
  structuredBrief?: StructuredBriefSources;
  briefAnswers?: {
    read(): Record<string, QuestionDecision> | undefined;
    write(answers: Record<string, QuestionDecision>): void;
  };
  proposals?: readonly ProjectChange[];
  proposalDestination?: string;
  proposalLabels?: readonly (string | null)[];
  proposalBefore?: readonly ({title: string; brief: string} | null)[];
  questionsForArtifact?(artifact: string): readonly BriefQuestion[];
  keepBriefSession?: boolean;
  builderConversation?: { sessionId: string; summary?: string } | { summary: string };
  claudeSessionId?: string;
  kind?: 'brief' | 'outcome' | 'plan';
  facts?: OwnerQueueRowFacts;
  diff?(path: string): Promise<string>;
  publicationAutomatic?: boolean;
  existingPr?: { url: string; originalText: string };
}
export interface BriefEdit {
  count: number; revision: string; start: number; end: number; previousText: string; text: string;
}
export interface BriefExecution {
  requestedModel?: string;
  model?: string;
  effort?: ConversationSelection['effort'];
}
export interface BriefMessage {
  id: string; role: 'owner' | 'assistant'; text: string; edit?: BriefEdit;
  steps?: readonly {label:string;detail?:string}[];
  builderContext?: 'session' | 'summary';
  canEdit?: boolean;
  canRetry?: boolean;
  execution?: BriefExecution;
}
interface ReplyChange { messageId: string; requestId: string }
export type EditBriefMessage = ReplyChange & { text: string };
export type RetryBriefReply = ReplyChange;
type Decision = 'agree' | 'approve' | 'send-back' | 'stop';
type FinalStatus = 'agreed' | 'approved' | 'sent-back' | 'stopped';
const finalStatus: Record<Decision, FinalStatus> = { agree:'agreed',approve:'approved','send-back':'sent-back',stop:'stopped' };
interface PrEdit { url: string; originalRevision: string }
/** The host may report this only before writing to the pull request or recording approval. */
export class BriefPrConflictError extends Error {
  constructor(readonly latestText: string) { super('The pull request description changed. Compare it before approving.'); }
}

export interface BriefSessionSnapshot {
  title: string;
  settings?: ConversationSettingsView;
  issueId?: string;
  kind?: 'brief' | 'outcome' | 'plan';
  facts?: OwnerQueueRowFacts;
  plan?: SessionPlan;
  brief?: StructuredBrief;
  topic?: string;
  suggestedTopic?: string;
  briefError?: string;
  publicationAutomatic?: boolean;
  prEditRequired?: boolean;
  prConflict?: { originalText?: string; latestText: string; latestRevision: string };
  artifact: { text: string; revision: string; previousText?: string };
  questions: readonly (BriefQuestion & { settled: boolean })[];
  messages: readonly BriefMessage[];
  status: 'idle' | 'working' | 'interrupted' | FinalStatus;
  retryOwnerMessage?: boolean;
  pendingDecision?: Decision;
  activity?: string;
  error?: string;
}
export type BriefTurnInput = Pick<BriefSessionSource, 'cwd' | 'instructions' | 'artifactPath'> & {
  readOnlyCode?: boolean; sessionId: string; resume: boolean; text: string; settings?: ConversationSelection; operation?: 'continue' | 'edit' | 'retry';
};
export class MissingBuilderSessionError extends Error {}
export type BriefTurnEvent = { type: 'text'; text: string } | { type: 'activity'; text: string; detail?: string } | { type: 'started' } | {type:'execution';execution:BriefExecution};
export type BriefTurn = (input: BriefTurnInput, emit: (event: BriefTurnEvent) => void, signal: AbortSignal) => Promise<void>;
export interface BriefFinish {
  key: string; revision: string; artifact: string; openQuestions: number; decision: Decision;
  planAnswers?: Record<string, PlanChoice>;
  structured?: { source: string; answers: Record<string, QuestionDecision> };
  instruction?: string;
  messageId?: string;
  builderSessionId?: string;
  prEdit?: PrEdit;
}
export interface BriefSession {
  snapshot(): Promise<BriefSessionSnapshot>;
  setSettings?(choice:ConversationChoice):Promise<BriefSessionSnapshot>;
  subscribe(listener: (snapshot: BriefSessionSnapshot) => void): () => void;
  turn(input: { text: string; requestId: string }): Promise<BriefSessionSnapshot>;
  continue(input: { requestId: string }): Promise<BriefSessionSnapshot>;
  edit?(input: EditBriefMessage): Promise<BriefSessionSnapshot>;
  retry?(input: RetryBriefReply): Promise<BriefSessionSnapshot>;
  proposal?(input: { revision: string; index: number; choice: unknown }): Promise<BriefSessionSnapshot>;
  topic?(input: { revision: string; id: string | null; requestId: string }): Promise<BriefSessionSnapshot>;
  question?(input: { revision: string; id: string; action: QuestionAction; answer?: string }): Promise<BriefSessionSnapshot>;
  reference?(id: string): Promise<string>;
  interrupt(): Promise<BriefSessionSnapshot>;
  agree(input: { revision: string; allowOpen?: boolean }): Promise<BriefSessionSnapshot>;
  stop(): Promise<BriefSessionSnapshot>;
  approve?(input: { revision: string; allowOpen?: boolean; confirmPrEdit?: boolean; prRevision?: string }): Promise<BriefSessionSnapshot>;
  sendBack?(input: { revision: string; messageId: string; instruction?: string }): Promise<BriefSessionSnapshot>;
  diff?(path: string): Promise<string>;
}
interface Saved {
  snapshot: BriefSessionSnapshot;
  builderContext?: 'session' | 'summary';
  claude: { id: string; started: boolean };
  requests: Record<string, string>;
  lastText?: string;
  lastPrompt?: string;
  lastReplay?: 'edit' | 'retry';
  answers?: Record<string, QuestionDecision>;
  intent?: BriefFinish;
  pr?: PrEdit & { originalText?: string };
  conflictLatest?: string;
  conflictCompared?: string;
  pid?: number;
}
type Listener = (snapshot: BriefSessionSnapshot) => void;
const listeners = new Map<string, Set<Listener>>();
const active = new Map<string, AbortController>();
const replies = new Map<string, Promise<void>>();
const recovering = new Set<string>();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function read(file: string) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function alive(pid: number | undefined) {
  if (!Number.isSafeInteger(pid) || !pid || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; return false; }
}
const finished = (state: Saved) => Object.values(finalStatus).some(status => status === state.snapshot.status);
const githubPull = /^https:\/\/github\.com\/[a-z\d][a-z\d-]*\/[a-z\d_.-]+\/pull\/[1-9]\d*$/i;

/** The queue service is the single writer. A turn is saved before its worker starts. */
export function createBriefSessions(options: {
  directory: string;
  settings?: ConversationSettings;
  settingsKind?: ConversationKind;
  load(key: string): Promise<BriefSessionSource | undefined>;
  turn: BriefTurn;
  canReplay?(messages: readonly BriefMessage[]): boolean;
  finish(input: BriefFinish): Promise<void>;
}): (key: string) => Promise<BriefSession | undefined> {
  const directory = resolve(options.directory);
  return async key => {
    if (!key || key.length > 256) return undefined;
    const file = join(directory, digest(key) + '.json');
    const source = await options.load(key);
    if (!source && read(file) === undefined) return undefined;
    const available = () => {
      if (!source) throw Error('This brief is no longer waiting.');
      return source;
    };
    function replyActions(state: Saved) {
      const messages = state.snapshot.messages;
      const owner = messages.findLastIndex(message => message.role === 'owner');
      const last = messages.at(-1);
      const allowed = owner >= 0 && last?.role === 'assistant' && state.snapshot.status !== 'working' &&
        !finished(state) && !state.intent && (options.canReplay?.(messages.slice(owner + 1)) ?? true);
      delete state.snapshot.retryOwnerMessage;
      if (allowed && state.snapshot.status==='interrupted' && !last.edit && !last.steps?.length &&
          ((source?.keepBriefSession && source.claudeSessionId && !last.text && state.snapshot.error?.includes('EEXIST: file already exists') && state.snapshot.error.endsWith("/session-id'")) || state.snapshot.error==='Could not finish the reply. Claude is not signed in.' ||
          (last.text==='Not logged in · Please run /login' && state.snapshot.error==='Could not finish the reply. Claude could not finish this turn.'))) {
        state.snapshot.retryOwnerMessage=true;
      }
      for (const message of messages) {
        delete message.canEdit;
        delete message.canRetry;
      }
      if (allowed) {
        messages[owner]!.canEdit = true;
        last.canRetry = true;
      }
      return state;
    }
    const settingsKind = (state:Saved) => options.settingsKind ?? state.snapshot.kind ?? source?.kind ?? 'brief';
    function shownSettings(state:Saved) {
      if(source?.facts?.decisions){
        state.snapshot.facts={...state.snapshot.facts,...source.facts};
        if(source.kind==='outcome')state.snapshot.questions=source.questions.map(question=>({
          ...question,settled:question.settled??false,...state.snapshot.questions.find(saved=>saved.id===question.id && saved.text===question.text)
        }));
      }
      state.snapshot.settings = options.settings?.read(settingsKind(state));
      return state;
    }
    function publish(state:Saved) {
      for (const listener of listeners.get(file) ?? []) {
        try { listener(structuredClone(state.snapshot)); } catch { /* Viewer went away. */ }
      }
    }
    function save(state: Saved) {
      replyActions(state);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = file + '.' + randomUUID();
      writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 });
      renameSync(temporary, file);
      publish(state);
    }
    function refreshPr(state: Saved) {
      if (!state.pr) return false;
      const current = source?.existingPr;
      const compared = state.conflictCompared ?? state.pr.originalRevision;
      const latest = current?.url === state.pr.url && digest(current.originalText) !== compared
        ? current.originalText : state.conflictLatest;
      const latestRevision = latest === undefined ? state.pr.originalRevision : digest(latest);
      const conflict = latest !== undefined && latestRevision !== state.pr.originalRevision ? {
        originalText: state.pr.originalText, latestText: latest, latestRevision,
      } : undefined;
      const changed = state.snapshot.publicationAutomatic !== source?.publicationAutomatic || state.snapshot.prConflict?.latestRevision !== conflict?.latestRevision ||
        state.snapshot.prEditRequired !== (state.snapshot.artifact.revision !== latestRevision);
      state.snapshot.publicationAutomatic = source?.publicationAutomatic;
      state.snapshot.prConflict = conflict;
      state.snapshot.prEditRequired = state.snapshot.artifact.revision !== latestRevision;
      return changed;
    }
    function refreshPlan(state: Saved) {
      if (source?.kind !== 'plan') return;
      if (!source.proposals?.length) throw Error('The saved request has no plan proposals.');
      const artifact = state.snapshot.artifact;
      const plan = readSessionPlan(source.proposals, artifact.text, state.snapshot.plan);
      plan.original = source.proposals;
      if (source.proposalDestination) plan.destination = source.proposalDestination;
      if (source.proposalLabels) plan.labels = source.proposalLabels;
      if (source.proposalBefore) plan.before = source.proposalBefore;
      state.snapshot.plan = plan;
      artifact.revision = digest(JSON.stringify([artifact.text, plan.choices, plan.destination]));
    }
    function refreshBrief(state: Saved, text: string) {
      const sources = source?.structuredBrief;
      if (!sources) return;
      const sharedAnswers = source?.briefAnswers?.read();
      if (sharedAnswers) state.answers = sharedAnswers;
      else if (state.answers) source?.briefAnswers?.write(state.answers);
      const { brief, questions } = readStructuredBrief(text, sources, state.answers);
      state.snapshot.brief = brief;
      state.snapshot.questions = questions;
      state.snapshot.suggestedTopic = questions.find(question => !question.settled)?.id;
      if (!questions.some(question => question.id === state.snapshot.topic && !question.settled)) state.snapshot.topic = undefined;
      state.snapshot.artifact.revision = digest(JSON.stringify([text, state.answers ?? {}]));
    }
    function refresh(state: Saved) {
      if (!source || state.intent || finished(state)) return false;
      const text = read(source.artifactPath) ?? source.initialArtifact ?? '';
      if (source.structuredBrief) {
        const previous = state.snapshot.artifact;
        const previousRevision = previous.revision;
        const priorError = state.snapshot.briefError;
        try {
          if (text !== previous.text) state.snapshot.artifact = { text, revision: digest(text), previousText: previous.text };
          refreshBrief(state, text);
          state.snapshot.briefError = undefined;
        } catch {
          state.snapshot.artifact = previous;
          state.snapshot.briefError = 'The draft has an invalid section. Keep talking to repair the draft before agreeing.';
        }
        return state.snapshot.artifact.revision !== previousRevision || state.snapshot.briefError !== priorError;
      }
      if (text === state.snapshot.artifact.text) {
        if (source.kind !== 'plan') return refreshPr(state);
        const previous = JSON.stringify(state.snapshot.plan);
        refreshPlan(state);
        return JSON.stringify(state.snapshot.plan) !== previous;
      }
      state.snapshot.artifact = { text, revision: digest(text), previousText: state.snapshot.artifact.text };
      refreshPlan(state);
      refreshPr(state);
      const explicit = source.questionsForArtifact?.(text);
      if (explicit) state.snapshot.questions = state.snapshot.questions.map(question => ({
        ...question, settled: explicit.find(row => row.id === question.id)?.settled ?? question.settled,
      }));
      return true;
    }
    function formerWorker(state: Saved): number | undefined {
      // A new queue process must stop the exact old print-mode turn before
      // letting a replacement write the same draft. Include the launch gap
      // before the old queue could save the child PID.
      const row = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', timeout: 1000 });
      if (row.status !== 0) throw Error('Could not check whether the previous reply is still running.');
      if (!/^[a-f\d-]{36}$/i.test(state.claude.id)) return;
      const sessionArg = new RegExp(' --(?:session-id|resume) ' + state.claude.id + '(?: |$)');
      for (const line of row.stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (match && match[2]!.includes(' -p --output-format stream-json ') && sessionArg.test(match[2]!)) return Number(match[1]);
      }
    }
    function recoverWorker(state: Saved, pid: number) {
      if (recovering.has(file)) return;
      recovering.add(file);
      const started = Date.now();
      const signalWorker = (signal: NodeJS.Signals) => {
        if (formerWorker(state) !== pid) return;
        try { process.kill(pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      };
      signalWorker('SIGTERM');
      const timer = setInterval(() => {
        try {
          if (formerWorker(state) === pid) {
            if (Date.now() - started < 2000) return;
            signalWorker('SIGKILL');
            return;
          }
          clearInterval(timer);
          recovering.delete(file);
          readState();
        } catch { clearInterval(timer); recovering.delete(file); }
      }, 100);
      timer.unref();
    }
    function initialQuestions(initial: BriefSessionSource, text: string) {
      const recorded = initial.questionsForArtifact?.(text);
      return initial.questions.map(question => ({
        ...question, settled: recorded?.find(row => row.id === question.id)?.settled ?? question.settled ?? false,
      }));
    }
    function attachBuilder(state: Saved): boolean {
      const builder = source?.kind === 'outcome' && source.builderConversation;
      if (!builder || !['idle', 'interrupted'].includes(state.snapshot.status)) return false;
      if (state.builderContext === 'summary' || (state.builderContext === 'session' && 'sessionId' in builder)) return false;
      if ('sessionId' in builder) {
        state.claude = {id: builder.sessionId, started: true};
        state.builderContext = 'session';
      } else {
        state.claude = {id: randomUUID(), started: false};
        state.builderContext = 'summary';
      }
      return true;
    }
    function readState(): Saved {
      const content = read(file);
      if (content !== undefined) {
        const state = JSON.parse(content) as Saved;
        const dead = state.snapshot.status === 'working' && !active.has(file) && (state.pid === process.pid || !alive(state.pid));
        const former = dead && formerWorker(state);
        if (former) {
          recoverWorker(state, former);
          return state;
        }
        if (dead) {
          state.snapshot.pendingDecision = state.intent?.decision;
          state.snapshot.status = 'interrupted';
          state.snapshot.activity = undefined;
          state.snapshot.error = state.intent ? 'Retry the saved decision.' : 'The reply was interrupted. Continue when you are ready.';
          state.pid = undefined;
        }
        const reopened = state.snapshot.status === 'stopped' && state.snapshot.kind !== 'outcome' && source !== undefined;
        if (reopened) {
          state.intent = undefined;
          state.snapshot = { ...state.snapshot, status: 'idle', pendingDecision: undefined, error: undefined };
        }
        const savedBriefId=source?.keepBriefSession && (source.kind ?? 'brief')==='brief' && source.claudeSessionId;
        const restoredBrief=!!savedBriefId && savedBriefId!==state.claude.id && ['idle','interrupted'].includes(state.snapshot.status);
        if(restoredBrief)state.claude={id:savedBriefId,started:true};
        const attached = attachBuilder(state);
        if ((!active.has(file) && refresh(state)) || restoredBrief || attached || dead || reopened) save(state);
        return shownSettings(replyActions(state));
      }
      const initial = available();
      const text = read(initial.artifactPath) ?? initial.initialArtifact ?? '';
      const revision = digest(text);
      const existingPr = initial.kind === 'outcome' && initial.existingPr;
      if (existingPr && !githubPull.test(existingPr.url)) throw Error('The saved pull request link is invalid.');
      const pr = existingPr ? { url: existingPr.url, originalRevision: digest(existingPr.originalText), originalText: existingPr.originalText } : undefined;
      const state: Saved = { snapshot: {
        title: initial.title, ...(initial.issueId && { issueId: initial.issueId }),
        ...(initial.kind && { kind: initial.kind }), ...(initial.facts && { facts: initial.facts }),
        ...(initial.publicationAutomatic && {publicationAutomatic:true}),
        ...(pr && { prEditRequired: revision !== pr.originalRevision }),
        artifact: { text, revision }, messages: [], status: 'idle',
        questions: initialQuestions(initial, text),
      }, claude: { id: initial.claudeSessionId ?? randomUUID(), started: !!initial.claudeSessionId }, requests: {}, ...(pr && { pr }) };
      attachBuilder(state);
      refreshPlan(state);
      refreshBrief(state, text);
      if (initial.kind === 'outcome' || initial.kind === 'plan') save(state);
      return shownSettings(state);

    }
    function start(requestId: string, text?: string, topic?: string, change?: { messageId: string; kind: 'edit' | 'retry' }): BriefSessionSnapshot {
      const binding = available();
      const state = readState();
      if (!requestId || requestId.length > 128) throw Error('A turn needs a request ID.');
      const fingerprint = digest(change ? JSON.stringify([change.kind, change.messageId, text]) :
        topic === undefined ? text ?? '' : JSON.stringify(['topic', topic]));
      if (Object.hasOwn(state.requests, requestId)) {
        if (state.requests[requestId] !== fingerprint) throw Error('This request ID already belongs to another message.');
        return state.snapshot;
      }
      if (state.snapshot.status === 'working') throw Error('Wait for the current reply or stop it first.');
      if (state.intent || finished(state)) throw Error('This brief is finishing or has already finished.');
      if (!change && text === undefined && state.snapshot.status !== 'interrupted') throw Error('There is no interrupted reply to continue.');
      if (text !== undefined && (!text.trim() || text.length > 64_000)) throw Error('Enter a message of up to 64,000 characters.');
      const previous = state.snapshot.messages;
      const lastOwner = previous.findLastIndex(message => message.role === 'owner');
      if (!change && text===undefined && state.snapshot.retryOwnerMessage) change={kind:'retry',messageId:previous.at(-1)!.id};
      if (change) {
        const target = change.kind === 'edit' ? previous[lastOwner] : previous.at(-1);
        if (!target || target.id !== change.messageId) throw Error('Choose the latest message.');
        if (!(change.kind === 'edit' ? target.canEdit : target.canRetry)) throw Error('This reply recorded an action and cannot be edited or retried.');
      }
      const ownerText = text ?? (change ? previous[lastOwner]?.text : state.lastText);
      if (!ownerText) throw Error('There is no saved message to continue.');
      const question = topic === undefined ? undefined : state.snapshot.questions.find(item => item.id === topic && !item.settled);
      if (topic !== undefined && !question) throw Error('Choose an open question.');
      const passages = question && (binding.structuredBrief?.references ?? [])
        .filter(reference => question.references?.includes(reference.id))
        .map(({id, title, text}) => ({id, title, text}));
      const selected = question && [
        readFileSync(new URL('../assets/runtime/brief-session-topic.md', import.meta.url), 'utf8').trim(),
        JSON.stringify({text: question.text, recommendation: question.recommendation, reason: question.reason, passages}),
      ].join('\n');
      const prompt = selected || ((text === undefined || change?.kind === 'retry') ? state.lastPrompt ?? ownerText : ownerText);
      const earlier = change ? previous.slice(0, lastOwner) : previous;
      const sameConversation = state.builderContext || ((binding.kind ?? 'brief') === 'brief' && binding.keepBriefSession);
      if (change && !sameConversation) state.claude = { id: randomUUID(), started: false };
      const configured = state.snapshot.settings;
      const turnSettings = configured?.model && configured.effort ? {model:configured.model,effort:configured.effort} : undefined;
      const controller = new AbortController();
      const assistant: BriefMessage = { id: randomUUID(), role: 'assistant', text: '', ...(state.builderContext && {builderContext: state.builderContext}) };
      const original = state.snapshot.artifact.text;
      let changes = 0;
      const logEdit = () => {
        const before = state.snapshot.artifact.revision;
        if (!refresh(state)) return false;
        const { text, revision } = state.snapshot.artifact;
        if (revision === before) return true;
        changes++;
        let start = 0, prior = original.length, end = text.length;
        const shortest = Math.min(prior, end);
        while (start < shortest && original[start] === text[start]) start++;
        while (prior > start && end > start && original[prior - 1] === text[end - 1]) { prior--; end--; }
        assistant.edit = { count: changes, revision, start, end, previousText: original.slice(start, prior), text: text.slice(start, end) };
        return true;
      };
      const owner = { id: requestId, role: 'owner' as const, text: ownerText };
      const latestOwner = change?.kind === 'retry' ? previous[lastOwner]! : owner;
      const messages = [...earlier, ...(change || text !== undefined ? [latestOwner] : []), assistant];
      const resume = state.claude.started;
      active.set(file, controller);
      state.requests = { ...state.requests, [requestId]: fingerprint };
      state.lastText = ownerText;
      state.lastPrompt = prompt;
      if (change || text !== undefined) state.lastReplay = change?.kind;
      if (topic !== undefined) state.snapshot.topic = topic;
      state.pid = process.pid;
      state.snapshot = { ...state.snapshot, status: 'working', activity: 'Writing a reply', error: undefined, messages };
      try { save(state); } catch (error) { active.delete(file); throw error; }
      const tick = setInterval(() => {
        try { if (logEdit()) save(state); } catch { controller.abort(); }
      }, 300);
      tick.unref();
      const runTurn = (resume: boolean) => options.turn({
        sessionId: state.claude.id, resume, text: !change && text === undefined && resume ? 'Continue your interrupted reply to my last message.' : prompt,
        operation: change?.kind ?? (text === undefined ? state.lastReplay ?? 'continue' : undefined),
        cwd: binding.cwd,
        ...(state.builderContext && {readOnlyCode: true}),
        ...(turnSettings && {settings:turnSettings}),
        instructions: binding.instructions + (change && sameConversation ? '\n\nThe owner is replacing the previous turn. Answer the owner message below in place of your previous reply.' : '') + (state.builderContext === 'summary' && !resume && binding.builderConversation && 'summary' in binding.builderConversation
          ? '\n\nThe builder’s saved summary:\n' + binding.builderConversation.summary : '') + (binding.structuredBrief ?
          '\n\nCite saved passages with [record:ID], using only the supplied reference IDs. Propose answers for the owner to settle. Available references: ' +
          JSON.stringify((binding.structuredBrief.references ?? []).map(({id,title})=>({id,title}))) : '') + ((change || (state.builderContext === 'summary' && !resume)) && earlier.length ?
          '\n\nPrevious conversation (read-only context): ' + JSON.stringify(earlier.map(({role,text}) => ({role,text}))) : '') +
          (state.snapshot.brief ? '\n\nOwner-confirmed answers (authoritative for this turn): ' +
          JSON.stringify(state.snapshot.questions.filter(question => question.settled).map(({ id, text, answer }) => ({ id, text, answer }))) +
          '\nCurrent topic: ' + JSON.stringify(state.snapshot.questions.find(question => question.id === state.snapshot.topic)?.text ?? null) : ''),
        artifactPath: binding.artifactPath,
      }, event => {
        if (event.type === 'started') state.claude.started = true;
        if (event.type === 'text') assistant.text += event.text;
        if (event.type === 'execution') assistant.execution = event.execution;
        if (event.type === 'activity') {
          state.snapshot.activity = event.text;
          const last = assistant.steps?.at(-1);
          if (last?.label !== event.text || last.detail !== event.detail) {
            assistant.steps = [...(assistant.steps ?? []), {label:event.text, ...(event.detail && {detail:event.detail})}];
          }
        }
        logEdit();
        save(state);
      }, controller.signal);
      const reply = Promise.resolve().then(() => runTurn(resume)).catch(error => {
        const summary = binding.builderConversation?.summary;
        if (!(error instanceof MissingBuilderSessionError) || !resume || !state.builderContext || !summary ||
            controller.signal.aborted || assistant.text || assistant.steps?.length || changes) throw error;
        state.builderContext = 'summary';
        assistant.builderContext = 'summary';
        state.claude = {id: randomUUID(), started: false};
        save(state);
        return runTurn(false);
      }).then(() => {
        state.claude.started = true;
        state.snapshot.status = controller.signal.aborted ? 'interrupted' : 'idle';
      }, error => {
        state.snapshot.status = 'interrupted';
        state.snapshot.error = controller.signal.aborted ? 'Reply stopped. Continue when you are ready.' :
          'Could not finish the reply. ' + (error instanceof Error ? error.message : '');
      }).finally(() => {
        clearInterval(tick);
        active.delete(file);
        replies.delete(file);
        state.pid = undefined;
        state.snapshot.activity = undefined;
        logEdit();
        save(state);
      }).catch(() => {});
      replies.set(file, reply);
      return structuredClone(state.snapshot);
    }
    async function finish(decision: Decision, input: {
      revision?: string; allowOpen?: boolean; confirmPrEdit?: boolean; prRevision?: string; messageId?: string; instruction?: string;
    } = {}) {
      const state = readState();
      const outcome = state.snapshot.kind === 'outcome';
      if ((outcome && decision === 'agree') || (!outcome && (decision === 'approve' || decision === 'send-back'))) {
        throw Error('This decision does not apply to the session.');
      }
      if (state.snapshot.kind === 'plan' && decision !== 'agree') throw Error('Agree to the reviewed plan to finish.');
      const artifact = state.snapshot.artifact;
      if (decision !== 'stop' && input.revision !== artifact.revision) throw Error('The artifact changed. Read the latest revision before confirming.');
      const owner = decision === 'send-back' ? state.snapshot.messages.findLast(message => message.role === 'owner') : undefined;
      const replacement=decision==='send-back' && input.messageId==='saved-owner-replacement' && !owner && typeof input.instruction==='string' && state.snapshot.facts?.decisions?.pendingOverrides?.includes(input.instruction);
      if (decision === 'send-back' && !replacement && (!owner || owner.id !== input.messageId || !owner.text.trim())) {
        throw Error('Confirm the last owner message before sending this back.');
      }
      if (owner && input.instruction !== undefined && (!input.instruction.trim() || input.instruction.length > 64_000)) {
        throw Error('Enter a nonempty send-back instruction of up to 64,000 characters.');
      }
      if (owner && state.intent?.instruction !== undefined && input.instruction !== undefined && input.instruction !== state.intent.instruction) {
        throw Error('Retry the saved instruction without further edits.');
      }
      const final = finalStatus[decision];
      if (finished(state)) {
        if (state.snapshot.status !== final) throw Error('This session already finished.');
        return state.snapshot;
      }
      if (!state.intent) available();
      if(decision==='approve' && state.snapshot.facts?.decisions?.pendingOverrides?.length && !state.intent)throw Error('Send the outcome back to apply your replacement before approving.');
      if (decision === 'agree' && state.snapshot.briefError && !state.intent) throw Error(state.snapshot.briefError);
      if (state.snapshot.status === 'working') throw Error('Wait for the current reply or stop it first.');
      const openQuestions = state.snapshot.questions.filter(question => !question.settled).length;
      if ((decision === 'agree' || decision === 'approve') && openQuestions && !input.allowOpen && !state.intent) {
        throw Error('There are open questions. Confirm that you want to accept the artifact as shown.');
      }
      if (state.intent && state.intent.decision !== decision) throw Error('Retry the previously saved decision.');
      if (decision === 'approve' && state.pr && source?.existingPr && source.existingPr.url !== state.pr.url) {
        throw Error('The pull request changed. Open the matching outcome before approving.');
      }
      const conflict = state.snapshot.prConflict;
      const prEdit = decision === 'approve' && state.snapshot.prEditRequired && state.pr ? {
        url: state.pr.url, originalRevision: conflict?.latestRevision ?? state.pr.originalRevision,
      } : undefined;
      if (prEdit && !state.intent) {
        if (conflict && input.prRevision !== conflict.latestRevision) throw Error('Compare the latest pull request description before approving.');
        if (!source?.publicationAutomatic && !input.confirmPrEdit) throw Error('Confirm the change to the pull request description before updating it.');
      }
      state.intent ??= { key, decision, artifact: state.snapshot.brief ? acceptedBrief(state.snapshot.brief, state.snapshot.questions) : artifact.text, revision: artifact.revision, openQuestions,
        ...(state.snapshot.brief && { structured: { source: artifact.text, answers: state.answers ?? {} } }),
        ...(state.snapshot.plan && {planAnswers: planAnswers(available().proposals!, state.snapshot.plan)}),
        ...(decision === 'send-back' && state.builderContext && state.claude.started && {builderSessionId:state.claude.id}),
        ...(replacement && {instruction:input.instruction,messageId:input.messageId}), ...(owner && { instruction: input.instruction ?? owner.text, messageId: owner.id }), ...(prEdit && { prEdit }),
      };
      state.snapshot = { ...state.snapshot, status: 'working', activity: 'Saving your decision', pendingDecision: undefined, error: undefined };
      active.set(file, new AbortController());
      state.pid = process.pid;
      try {
        save(state);
        await options.finish(state.intent);
        state.snapshot.status = final;
      } catch (error) {
        state.snapshot.status = 'interrupted';
        if (error instanceof BriefPrConflictError && state.intent.prEdit) {
          state.conflictCompared = source?.existingPr ? digest(source.existingPr.originalText) : state.intent.prEdit.originalRevision;
          state.conflictLatest = error.latestText;
          state.intent = undefined;
          state.snapshot.pendingDecision = undefined;
          refreshPr(state);
          state.snapshot.error = error.message;
        } else {
          state.snapshot.pendingDecision = state.intent.decision;
          state.snapshot.error = 'Could not finish saving your decision. Retry the same decision.';
        }
        throw error;
      } finally {
        active.delete(file);
        state.pid = undefined;
        state.snapshot.activity = undefined;
        save(state);
      }
      return state.snapshot;
    }
    function editableBrief(revision: string) {
      available();
      const state = readState();
      if (!state.snapshot.brief) throw Error('This session has no structured brief.');
      if (state.intent || finished(state) || state.snapshot.status === 'working') throw Error('Wait for the current action to finish.');
      if (revision !== state.snapshot.artifact.revision) throw Error('The brief changed. Read the latest draft.');
      if (state.snapshot.briefError) throw Error(state.snapshot.briefError);
      return state;
    }
    return {
      async snapshot() { return readState().snapshot; },
      ...(options.settings && { async setSettings(choice:ConversationChoice) {
        const state = readState();
        if (state.snapshot.status === 'working') throw Error('Wait for the current reply before changing settings.');
        state.snapshot.settings = options.settings!.set(settingsKind(state),choice);
        publish(state);
        return state.snapshot;
      }}),
      subscribe(listener) {
        const group = listeners.get(file) ?? new Set<Listener>();
        listeners.set(file, group);
        group.add(listener);
        return () => { group.delete(listener); if (!group.size) listeners.delete(file); };
      },
      async turn({ text, requestId }) { return start(requestId, text); },
      async continue({ requestId }) { return start(requestId); },
      async edit({ requestId, messageId, text }) { return start(requestId, text, undefined, { messageId, kind:'edit' }); },
      async retry({ requestId, messageId }) { return start(requestId, undefined, undefined, { messageId, kind:'retry' }); },
      async proposal({revision, index, choice}) {
        available();
        const state = readState();
        const plan = state.snapshot.plan;
        if (!plan || plan.error) throw Error(plan?.error ?? 'This session has no plan proposals.');
        if (state.intent || finished(state) || state.snapshot.status === 'working') throw Error('Wait for the current action to finish.');
        if (revision !== state.snapshot.artifact.revision) throw Error('The plan changed. Read the latest proposal.');
        const proposal = plan.proposals[index - 1];
        if (!Number.isSafeInteger(index) || !proposal) throw Error('Choose a proposal from this plan.');
        plan.choices[String(index)] = checkPlanChoice(proposal, choice);
        refreshPlan(state);
        save(state);
        return structuredClone(state.snapshot);
      },
      async topic({ revision, id, requestId }) {
        const state = readState();
        const repeated = id !== null && Object.hasOwn(state.requests, requestId);
        if (repeated) return start(requestId, 'Discuss this question', id);
        if (!state.snapshot.brief || revision !== state.snapshot.artifact.revision) throw Error('The brief changed. Read the latest draft.');
        if (id !== null && !state.snapshot.questions.some(question => question.id === id && !question.settled)) throw Error('Choose an open question.');
        if (replies.has(file)) {
          active.get(file)?.abort();
          await replies.get(file);
        }
        const latest = editableBrief(revision);
        if (id === null) {
          latest.snapshot.topic = undefined;
          save(latest);
          return latest.snapshot;
        }
        const question = latest.snapshot.questions.find(row => row.id === id)!;
        return start(requestId, 'Discuss: ' + question.text, id);
      },
      async question({ revision, id, action, answer }) {
        const state = editableBrief(revision);
        const question = state.snapshot.questions.find(row => row.id === id);
        if (!question) throw Error('Choose a question from this brief.');
        const value = action === 'recommendation' ? question.recommendation
          : action === 'accept' ? question.proposedAnswer
          : action === 'answer' ? answer ?? question.proposedAnswer : undefined;
        if (action === 'dismiss' && !question.proposedAnswer) throw Error('There is no proposed answer.');
        if (action !== 'dismiss' && action !== 'reopen' && (!value?.trim() || /[\r\n]/.test(value) || value.length > 2000)) {
          throw Error('Enter one line to settle the question.');
        }
        state.answers = { ...state.answers, [id]: {
          text: question.text, answer: value, dismissed: action === 'dismiss' || action === 'reopen' ? question.proposedAnswer ?? question.answer : undefined,
        } };
        source?.briefAnswers?.write(state.answers);
        refreshBrief(state, state.snapshot.artifact.text);
        save(state);
        return state.snapshot;
      },
      async reference(id) {
        const sources = available().structuredBrief;
        const found = sources?.background?.id === id ? sources.background : sources?.references?.find(reference => reference.id === id);
        if (!found) throw Error('This reference is outside the brief.');
        return found.text;
      },
      async interrupt() {
        const state = readState();
        if (state.intent) throw Error('Your decision is being saved.');
        active.get(file)?.abort();
        return state.snapshot;
      },
      agree: input => finish('agree', input),
      approve: input => finish('approve', input),
      sendBack: input => finish('send-back', input),
      async diff(path) {
        const state = readState();
        if (state.snapshot.kind !== 'outcome' || path.includes('\x00') || win32.isAbsolute(path) ||
          path.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
          !state.snapshot.facts?.diff?.entries.some(entry => entry.path === path)) {
          throw Error('This file is outside the reviewed change.');
        }
        if (!source?.diff) throw Error('The saved patch for this file is unavailable.');
        return source.diff(path);
      },
      stop: () => finish('stop'),
    };
  };
}
