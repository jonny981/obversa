import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validateCallbackRequest, validateCallbackResponse, type RunOptions } from '@obversa/runtime';
import { runProject, checkProjectSetup, type defineJob, type ProjectSettings } from './ticket-project.js';

export type { ProjectSettings, ProjectBindings, BindProject } from './ticket-project.js';

type Declaration = ReturnType<typeof defineJob>;

function positive(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(label + ' must be a positive whole number');
  return value;
}

function file(value: string | URL, label: string) {
  if (typeof value === 'string' && !value.trim()) throw new TypeError(label + ' needs a file path');
  const url = value instanceof URL ? value
    : /^[a-z][a-z0-9+.-]*:/iu.test(value) ? new URL(value) : pathToFileURL(resolve(value));
  if (url.protocol !== 'file:') throw new TypeError(label + ' must be a local file');
  return url;
}

function hardBudget(host: RunOptions['budget'], ceiling: number): RunOptions['budget'] {
  if (host === undefined) return ceiling;
  if (typeof host === 'number') return Math.min(positive(host, 'host token budget'), ceiling);
  return { ...host, limit: Math.min(positive(host.limit, 'host token budget'), ceiling), soft: false };
}

function bindingPaths(workflow: URL, settings: ProjectSettings) {
  const directory = dirname(fileURLToPath(workflow));
  return { ...settings, records: resolve(directory, settings.records), worktrees: resolve(directory, settings.worktrees) };
}

/** Answer one exact stored request without starting the worker. */
export async function answerTicketApproval(
  workflowUrl: string | URL, settings: ProjectSettings, ticket: string, requestId: string, approved: boolean,
): Promise<void> {
  if (!ticket.trim() || !requestId.trim() || typeof approved !== 'boolean') {
    throw new TypeError('An approval answer needs the ticket, request ID and decision');
  }
  if (typeof settings.bindings !== 'function') throw new TypeError('Connect the project bindings in obversa.config.ts');
  const resolved = bindingPaths(file(workflowUrl, 'Workflow'), settings);
  let callbacks;
  if (settings.bindings.approvals) {
    callbacks = await settings.bindings.approvals(resolved, ticket);
  } else {
    const { host } = await settings.bindings(resolved);
    if (!host.approvals) throw new TypeError('Configure host.approvals(ticket) to open the stored approval inbox');
    callbacks = await host.approvals(ticket);
  }
  const pending = (await callbacks.listPending()).find(request => request.requestId === requestId);
  if (!pending) throw new Error('No pending approval ' + requestId + ' for ticket ' + ticket);
  const request = validateCallbackRequest(pending);
  const response = { approved };
  const validation = validateCallbackResponse(response, request.responseSchema);
  if (!validation.ok) throw new Error('This request does not accept an approval answer: ' + validation.reason);
  const router = 'ticket operator';
  const claim = await callbacks.claim(requestId, router);
  if (!claim.ok) throw new Error('Could not claim approval ' + requestId + ': ' + claim.kind);
  try {
    const submitted = await callbacks.submit(requestId, claim.claimToken, router, request.digest, response);
    if (!submitted.ok) throw new Error('Could not record approval answer: ' + submitted.reason);
  } catch (error) {
    await callbacks.release(requestId, claim.claimToken);
    throw error;
  }
}

function approvalCommand(runnerPath: string, verb: 'approve' | 'reject', ticket: string, requestId: string) {
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  return ['pnpm exec tsx', quote(resolve(runnerPath)), verb, quote(ticket), quote(requestId)].join(' ');
}

async function hasPendingProject(records: string) {
  let entries: string[];
  try { entries = await readdir(records); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  for (const name of entries.filter(name => /^project-[a-f0-9]{64}\.json$/u.test(name))) {
    const record = JSON.parse(await readFile(join(records, name), 'utf8'));
    if (record.pending || record.unfinished?.length) return true;
  }
  return false;
}

/** Start or resume the declared project with the operator's integrations. */
export async function startProject(workflowUrl: string | URL, settings: ProjectSettings, declaration: Declaration, report?: (line: string) => void, runnerPath?: string) {
  const workflow = file(workflowUrl, 'Workflow');
  const timeout = positive(settings.workerTimeoutMs, 'workerTimeoutMs');
  if (timeout > 2_147_483_647) throw new TypeError('workerTimeoutMs exceeds the timer limit');
  const budget = positive(settings.tokenBudget, 'tokenBudget');
  if (!settings.records.trim() || !settings.worktrees.trim()) throw new TypeError('Configure records and worktrees directories');
  const loaded = bindingPaths(workflow, settings);
  if (typeof settings.bindings !== 'function') throw new TypeError('Set bindings in obversa.config.ts to your project’s bindings function');
  // A pending ticket can finish from its captured files. runProject validates fresh
  // intake after that ticket, including when several projects share a record directory.
  if (!await hasPendingProject(loaded.records)) checkProjectSetup(workflow, settings, declaration);
  const bindings = await settings.bindings(loaded);
  const panels = Object.values(declaration.body.nodes).filter(node => 'body' in node);
  const used = new Set(panels.flatMap(node => [node.body.engine, ...node.review.reviewers.map(role => role.review.engine),
    ...[node.review.synthesise, node.review.verify].flatMap(role => role ? [role.engine] : [])]));
  const sameChange = panels.some(node => node.review.synthesise) ? undefined : settings.sameChange;
  if (sameChange !== undefined) used.add(sameChange);
  async function bind(alias: string) {
    const spec = Object.hasOwn(settings.engines, alias) && settings.engines[alias];
    if (!spec) throw new TypeError('No engine configured for ' + alias);
    const { adapter, model } = spec;
    if (!alias.trim() || !adapter.trim() || !model.trim()) throw new TypeError('Every engine needs an alias, adapter and model');
    if (!Object.hasOwn(bindings.engines, adapter) || typeof bindings.engines[adapter] !== 'function') {
      throw new TypeError('No engine factory for ' + adapter + ' (alias ' + alias + ')');
    }
    return bindings.engines[adapter]!(model);
  }
  const engines = Object.fromEntries(await Promise.all([...used].map(async alias => [alias, await bind(alias)] as const)));
  const legacyAlias = settings.judge;
  return runProject(workflow, {
    engines, ...(sameChange !== undefined && { sameChange }), ...(legacyAlias === undefined ? {} : { judge: legacyAlias }), records: loaded.records, report, tracker: bindings.tracker, curate: bindings.curate,
    ...(settings.projectRules === undefined ? {} : { projectRules: settings.projectRules }),
    ...(settings.openItems === undefined ? {} : { openItems: settings.openItems }),
    host: {
      branch: bindings.host.branch,
      target: bindings.host.target,
      async open(id, base) {
        const session = await bindings.host.open(id, base);
        const deadline = AbortSignal.timeout(timeout);
        const shown = new Set<string>();
        return {
          ...session,
          onEvent(event) {
            session.onEvent?.(event);
            if (!report || !runnerPath || !bindings.host.approvals || event.kind !== 'dag:node'
              || event.phase !== 'done' || event.outcome?.status !== 'paused') return;
            let request;
            try { request = validateCallbackRequest(event.outcome.data); } catch { return; }
            if (shown.has(request.requestId) || !validateCallbackResponse({ approved: true }, request.responseSchema).ok) return;
            shown.add(request.requestId);
            report('To approve, run ' + approvalCommand(runnerPath, 'approve', id, request.requestId));
            report('To reject, run ' + approvalCommand(runnerPath, 'reject', id, request.requestId));
          },
          signal: session.signal ? AbortSignal.any([session.signal, deadline]) : deadline,
          budget: hardBudget(session.budget, budget),
        };
      },
    },
  }, declaration, legacyAlias === undefined ? undefined : () => bind(legacyAlias));
}

/** Command-line entry for a copied workflow. A pause has the same exit code as the runtime. */
export async function projectMain(workflow: URL, declaration: Declaration, settings: ProjectSettings, args: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    if (args.length) {
      const [action, ticket, requestId] = args;
      if (args.length !== 3 || (action !== 'approve' && action !== 'reject') || !ticket || !requestId) {
        throw new TypeError('Use approve TICKET REQUEST_ID or reject TICKET REQUEST_ID');
      }
      await answerTicketApproval(workflow, settings, ticket, requestId, action === 'approve');
      console.log('Recorded ' + (action === 'approve' ? 'approval' : 'rejection') + ' for ' + ticket);
      return 0;
    }
    const outcome = await startProject(workflow, settings, declaration, console.log, process.argv[1]);
    if (!outcome) { console.log('complete'); return 0; }
    console.log([outcome.status, outcome.summary].filter(Boolean).join(' — '));
    return outcome.status === 'paused' ? 75 : outcome.status === 'pass' ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
