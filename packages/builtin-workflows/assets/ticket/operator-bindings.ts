import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ticketInbox, type ProjectSettings } from '@obversa/builtin-workflows';
import { projectHost } from './project-host.js';

const exec = promisify(execFile);

export async function connectProject(settings: ProjectSettings, destination: string,
  directory = fileURLToPath(new URL('.', import.meta.url))) {
  const { GITHUB_TOKEN: _github, LINEAR_API_KEY: _linear, TYPESAFE_API_KEY: curateKey, ...localEnv } = process.env;
  const setup = (command: string, args: string[], fix: string) =>
    exec(command, args, { cwd: directory, env: localEnv, timeout: 30_000 }).catch(() => { throw new Error(fix); });
  const repository = (await setup('git', ['rev-parse', '--show-toplevel'], 'Copy the ticket workflow into a checked-out Git project.')).stdout.trim();
  const issues: string[] = [];
  const checked = await Promise.allSettled([
    setup('git', ['var', 'GIT_AUTHOR_IDENT'], 'Set your Git author name and email with git config user.name and git config user.email.'),
    setup('git', ['var', 'GIT_COMMITTER_IDENT'], 'Set your Git committer name and email with git config user.name and git config user.email.'),
    setup('claude', ['auth', 'status'], 'Install the Claude CLI and sign in with claude auth login.'),
    setup('codex', ['login', 'status'], 'Install the Codex CLI and sign in with codex login.'),
  ]);
  for (const result of checked) if (result.status === 'rejected') issues.push(result.reason.message);

  // An explicit source file keeps personal Curate history out of ticket runs.
  async function curate(task: string, signal?: AbortSignal) {
    const folder = await mkdtemp(join(tmpdir(), 'obversa-curate-'));
    const sources = join(folder, 'sources.json');
    try {
      await writeFile(sources, JSON.stringify({
        sources: [{ type: 'git', path: repository }],
        ...(process.env.OBVERSA_CURATE_EMBEDDING_MODEL && { embeddingModel: process.env.OBVERSA_CURATE_EMBEDDING_MODEL }),
      }), { mode: 0o600 });
      return (await exec('curate', ['--sources', sources, task], { cwd: repository, env: { ...localEnv, TYPESAFE_API_KEY: curateKey }, signal, maxBuffer: 16 * 1024 * 1024 })).stdout.trimEnd();
    } catch (error) {
      signal?.throwIfAborted();
      const cause = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (cause.code === 'ENOENT') throw new Error('Install Curate with npm install -g @curatejs/cli and run curate setup.');
      throw new Error('Curate failed. Run curate check in the project. ' + (cause.stderr || cause.stdout || '').trim(), { cause: error });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  if (!curateKey?.trim()) issues.push('Set TYPESAFE_API_KEY for Curate.');
  try { await curate('--check', AbortSignal.timeout(60_000)); }
  catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
  if (issues.length) throw new Error(issues.join('\n'));

  const [{ claude }, { codex }, { jev }] = await Promise.all([
    import('@obversa/engine-claude-cli'), import('@obversa/engine-codex-cli'), import('@obversa/engine-jev-api'),
  ]).catch((cause: unknown) => { throw new Error('Install the starter adapters with pnpm add @obversa/engine-claude-cli @obversa/engine-codex-cli @obversa/engine-jev-api.', { cause }); });
  const host = projectHost(repository, settings, destination);
  return {
    engines: { 'claude-cli': claude, 'codex-cli': codex,
      'jev-api': (model: string) => jev(model, { endpoint: 'https://api.typesafe.ai/v1/systemone', apiKey: curateKey }),
    },
    curate: { async recall(brief: string, { signal }: { signal: AbortSignal }) {
      return { rules: '', log: await curate('Ticket: ' + brief, signal) };
    } },
    open: host.open, approvals: host.approvals, checkpoint: host.checkpoint, signoff: host.signoff,
  };
}

connectProject.requiredEnvironment = ['TYPESAFE_API_KEY'] as const;

export async function storedApprovals(settings: ProjectSettings, destination: string, ticket: string, mode?: 'existing') {
  return (await ticketInbox(settings.records, destination)(ticket, mode !== 'existing')).callbacks;
}
