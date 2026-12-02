/** Run one local ticket against a private bare repository. Reuse the same root
 * and ticket ID to continue after an outcome session. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { commandSucceeds, projectMain, runProject, type ProjectTicket, type BindProject } from '@obversa/builtin-workflows';
import { claude } from '@obversa/engine-claude-cli';
import { codex } from '@obversa/engine-codex-cli';
import { projectHost } from './ticket-project-host.js';
import workflow from '@obversa/builtin-workflows/ticket/workflow';

const root = process.env.TRIAL_ROOT;
const args = process.argv.slice(2);
if (!root) throw Error('Set TRIAL_ROOT to the private trial directory.');
const records = resolve(root, 'records');
const workflowUrl = pathToFileURL(join(createRequire(import.meta.url).resolve('@obversa/builtin-workflows/package.json'), '..', 'assets/ticket/workflow.ts'));
const localHost = () => projectHost(join(root, 'intake.git'), 'main', records, join(root, 'worktrees'), { workerTimeoutMs: 3_600_000, tokenBudget: 600_000 });
const bindings = Object.assign(async () => { throw Error('Local session uses stored callbacks.'); },
  { approvals: async (_settings: unknown, ticket: string) => (await localHost().inbox(ticket, false)).callbacks }) satisfies BindProject;
const operator = { records, worktrees: resolve(root, 'worktrees'), engines: {}, workerTimeoutMs: 3_600_000, tokenBudget: 600_000, bindings };
if (args[0] === 'overview') process.exit(await projectMain(workflowUrl, workflow, operator, args));
const local = localHost();
const sessionCommand = args[0] === 'session';
const id = sessionCommand ? args[2] : args[0];
if (!id || basename(id) !== id || id === '..') throw Error('Pass one local ticket ID.');
const tickets = JSON.parse(await readFile(join(root, 'tickets.json'), 'utf8')) as ProjectTicket[];
const ticket = tickets.find(ticket => ticket.id === id);
if (!ticket) throw Error('Unknown local ticket: ' + id);
const host = { ...local, async open(ticket: string) {
  const session = await local.open(ticket);
  const exec = promisify(execFile);
  await exec('git', ['config', '--local', 'extensions.worktreeConfig', 'true'], { cwd: session.cwd });
  await exec('git', ['config', '--worktree', 'core.bare', 'false'], { cwd: session.cwd });
  if (!existsSync(join(session.cwd, 'node_modules/.modules.yaml'))) {
    await promisify(execFile)('pnpm', ['install', '--offline', '--frozen-lockfile'], { cwd: session.cwd, signal: session.signal, maxBuffer: 8 * 1024 * 1024 });
  }
  return session;
} };
const checksFile = join(root, 'checks-' + id + '.json');
const checks: [string, ...string[]][] = existsSync(checksFile) ? JSON.parse(await readFile(checksFile, 'utf8')) : [['pnpm', 'ci:local']];
if (!Array.isArray(checks) || !checks.length || checks.some(check => !Array.isArray(check) || !check.length || check.some(arg => typeof arg !== 'string'))) throw Error('Expected one or more command argument arrays in ' + checksFile);
const { build, approve, ship } = workflow.body.nodes;
if (!build || !('body' in build)) throw Error('Missing starter build loop');
const { stop: _declaredStop, ...boundBuild } = build;
const declaration = { ...workflow, over: { ...workflow.over, project: 'private-local-trial' }, body: { ...workflow.body, nodes: { build: { ...boundBuild, until: checks.map(([cmd, ...args]) => commandSucceeds(cmd, args, { timeoutMs: 45 * 60_000 })) }, approve, ship } } };
if (sessionCommand) {
  const runner = join(root, 'review-ticket.mts');
  // A new terminal can reopen this ticket without inheriting TRIAL_ROOT.
  const driver = import.meta.url;
  const env = Object.fromEntries(['TRIAL_ROOT', 'PATH', 'TMPDIR', 'npm_config_offline', 'TRIAL_CLAUDE_MODEL', 'TRIAL_CODEX_MODEL']
    .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  await writeFile(runner, 'Object.assign(process.env,' + JSON.stringify(env) + ');\nawait import(' + JSON.stringify(driver) + ');\n', { mode: 0o600 });
  process.argv[1] = runner;
  const code = await projectMain(workflowUrl, declaration, operator, args);
  process.exit(code);
}
const outcome = await runProject(workflowUrl, {
  runId: id, records, host, report: console.log,
  projectRules: 'Work only on this local ticket and the reviewed checkout. Leave landing to the host.', openItems: '',
  engines: { claude: claude(process.env.TRIAL_CLAUDE_MODEL ?? 'sonnet'), codex: codex(process.env.TRIAL_CODEX_MODEL ?? 'gpt-5.6-luna') },
  tracker: { ready: () => [ticket], markDelivered: async () => {} },
  curate: { recall: async () => ({ log: await readFile(join(root, 'curate-' + id + '.md'), 'utf8'), rules: '' }) },
}, declaration);
if (outcome?.status === 'paused') {
  const pending = await (await local.approvals(id)).listPending();
  for (const request of pending) console.log('session open ' + id + ' ' + request.requestId);
}
console.log(outcome?.summary ?? 'Local ticket finished.');
if (outcome && outcome.status !== 'pass' && outcome.status !== 'paused') process.exitCode = 1;
