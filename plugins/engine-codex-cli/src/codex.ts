/**
 * Engine adapter: the `codex` CLI (GPT-5) as a non-interactive subprocess. A
 * different model behind the same `Engine` interface: point a reviewer at
 * `engine: 'codex'` for a second-model signal, with no bespoke integration.
 * The declarative seat defaults to workspace writes with approval prompts off;
 * callers can choose a read-only or full-access sandbox explicitly.
 *
 * `codex exec` reads the prompt from stdin (`-`) so large grounded prompts do
 * not ride argv; the final assistant message is captured via `-o <file>` rather
 * than scraped from the event stream.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  EngineError,
  assertReadAccess,
  assistantResult,
  classifyEngineFailure,
  engineSelection,
  reportedUsage,
  type AgentRequest,
  type AgentResult,
  type Billing,
  type Engine,
  type EngineEventSink,
  type EngineSelectionRecord,
  type UsageReceipt,
} from '@obversa/api';
import {
  attemptEnvironment,
  scrubCapture,
  DEFAULT_OWNED_COMMAND_LIMITS,
  OwnedCommandError,
  ownedCommandIdentity,
  resolveCommandExecutable,
  runOwnedCommand,
} from '@obversa/core/command';

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DIAGNOSTIC_MAX = 700;
const DIAGNOSTIC_HEAD = 180;
/** Whether a run leaves out the person's own setup when `clean` is not set. */
const CLEAN_BY_DEFAULT = true;

export interface CodexEngineOptions {
  readonly defaultModel?: string;
  readonly cliBinary?: string;
  readonly cliArgs?: readonly string[];
  readonly sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  readonly approvalPolicy?: 'on-request' | 'never';
  readonly permissionMode?:
    | 'default'
    | 'acceptEdits'
    | 'bypassPermissions'
    | 'plan'
    | 'dontAsk'
    | 'auto';
  /**
   * Passed as `codex exec -c model_reasoning_effort=<level>`, over the
   * person's own Codex config; a request's own `effort` wins.
   */
  readonly effort?: string;
  /**
   * Run without the person's own `config.toml` (their settings, MCP servers
   * and plugins) and their `AGENTS.md` in the Codex home folder. The
   * repository's instruction files still apply, and the run keeps the
   * person's login. On by default; `false` runs on the person's own setup.
   */
  readonly clean?: boolean;
}

export interface CodexSeatOptions {
  readonly sandbox?: CodexEngineOptions['sandbox'];
  readonly approvalPolicy?: CodexEngineOptions['approvalPolicy'];
  readonly effort?: string;
  readonly clean?: boolean;
}

export interface CodexSeat {
  readonly engine: CodexEngine;
  readonly identity: {
    readonly adapter: 'codex';
    readonly provider: 'openai';
    readonly modelFamily: 'gpt';
    readonly model: string;
    readonly tools: readonly string[];
  };
}

/** Create the Codex seat used by declarative team workflows. */
export function codex(model: string, options: CodexSeatOptions = {}): CodexSeat {
  if (!model.trim()) throw new TypeError('codex model must not be empty');
  return {
    engine: new CodexEngine({
      defaultModel: model,
      sandbox: options.sandbox,
      approvalPolicy: options.approvalPolicy ?? 'never',
      ...(options.effort === undefined ? {} : { effort: options.effort }),
      ...(options.clean === undefined ? {} : { clean: options.clean }),
    }),
    identity: {
      adapter: 'codex',
      provider: 'openai',
      modelFamily: 'gpt',
      model,
      tools: ['Read', 'Edit', 'Bash'],
    },
  };
}

function usageFromJsonl(stdout: unknown): UsageReceipt {
  if (typeof stdout !== 'string') return { kind: 'unknown' };
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const event = JSON.parse(line) as {
        type?: unknown;
        usage?: {
          input_tokens?: unknown;
          cached_input_tokens?: unknown;
          output_tokens?: unknown;
        };
      };
      if (event.type !== 'turn.completed' || !event.usage) continue;
      const inputTokens = tokenCount(event.usage.input_tokens);
      const outputTokens = tokenCount(event.usage.output_tokens);
      const cacheReadInputTokens =
        event.usage.cached_input_tokens === undefined
          ? undefined
          : tokenCount(event.usage.cached_input_tokens);
      if (
        inputTokens === undefined ||
        outputTokens === undefined ||
        (event.usage.cached_input_tokens !== undefined &&
          cacheReadInputTokens === undefined)
      ) {
        return { kind: 'unknown' };
      }
      return reportedUsage({
        inputTokens,
        outputTokens,
        ...(event.usage.cached_input_tokens === undefined
          ? {}
          : { cacheReadInputTokens: cacheReadInputTokens! }),
      });
    } catch {
      /* ignore non-JSON output */
    }
  }
  return { kind: 'unknown' };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function diagnosticCapture(
  stderr: unknown,
  stdout: unknown,
  env: Record<string, string> | undefined,
): string {
  const raw = [stderr, stdout]
    .filter(
      (value): value is string =>
        typeof value === 'string' && value.length > 0,
    )
    .join('\n');
  const scrubbed = scrubCapture(raw, env).trim();
  if (scrubbed.length <= DIAGNOSTIC_MAX) return scrubbed;
  const marker = '\n[diagnostic middle truncated]\n';
  const tail = DIAGNOSTIC_MAX - DIAGNOSTIC_HEAD - marker.length;
  return `${scrubbed.slice(0, DIAGNOSTIC_HEAD)}${marker}${scrubbed.slice(-tail)}`;
}

export function buildCodexArgs(
  req: AgentRequest,
  opts: CodexEngineOptions,
  outFile: string,
): string[] {
  try {
    assertReadAccess(req);
    if (req.workspaceMode === 'none') {
      throw new TypeError('codex cannot disable filesystem access');
    }
    if (req.workspaceMode !== undefined) {
      const sandbox = req.workspaceMode === 'read' ? 'read-only' : 'workspace-write';
      if (opts.sandbox !== undefined && opts.sandbox !== sandbox) {
        throw new TypeError(`codex sandbox ${opts.sandbox} conflicts with workspace mode ${req.workspaceMode}`);
      }
      if (opts.permissionMode === 'bypassPermissions' || opts.cliArgs?.length) {
        throw new TypeError('codex cannot enforce workspace mode with bypassPermissions or extra CLI arguments');
      }
    }
  } catch (cause) {
    throw new EngineError({
      kind: 'invalid-config',
      message: cause instanceof Error ? cause.message : 'invalid Codex workspace configuration',
      cause,
    });
  }
  const model = req.model ?? opts.defaultModel;
  if (req.requireSessionContinuation && !req.sessionHandle) {
    throw new EngineError({ kind: 'invalid-config', message: 'Continuing a session requires its handle.' });
  }
  if (req.sessionHandle != null && !sessionId.test(req.sessionHandle)) {
    throw new EngineError({ kind: 'invalid-config', message: 'sessionHandle must be a CLI session UUID' });
  }
  const args = [
    'exec',
    ...(req.sessionHandle === undefined ? ['--ephemeral'] : []),
    '--skip-git-repo-check',
    '--color',
    'never',
    '--json',
  ];
  if (opts.clean ?? CLEAN_BY_DEFAULT) args.push('--ignore-user-config');

  if (opts.permissionMode === 'bypassPermissions') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else {
    const sandbox = req.workspaceMode === 'read'
      ? 'read-only'
      : req.workspaceMode === 'write'
        ? 'workspace-write'
        : opts.sandbox ?? 'read-only';
    args.push('-s', sandbox);
    if (opts.approvalPolicy) args.push('-c', `approval_policy=${opts.approvalPolicy}`);
  }

  if (req.cwd) args.push('-C', req.cwd);
  if (model) args.push('-m', model);
  const effort = req.effort ?? opts.effort;
  if (effort !== undefined) args.push('-c', `model_reasoning_effort=${effort}`);
  if (opts.cliArgs?.length) args.push(...opts.cliArgs);
  args.push('-o', outFile);
  if (req.sessionHandle) args.push('resume', req.sessionHandle);
  args.push('-');
  return args;
}

function assertCodexConfiguration(req: AgentRequest, opts: CodexEngineOptions): void {
  try {
    const args = buildCodexArgs(req, opts, join(req.cwd ?? process.cwd(), '.obversa-codex-admission-output'));
    const env = attemptEnvironment(req) ?? {};
    const limits = {
      timeoutMs: req.timeoutMs ?? DEFAULT_OWNED_COMMAND_LIMITS.timeoutMs,
      teardownGraceMs: req.timeoutGraceMs ?? DEFAULT_OWNED_COMMAND_LIMITS.teardownGraceMs,
      maxOutputBytes: req.maxOutputBytes ?? DEFAULT_OWNED_COMMAND_LIMITS.maxOutputBytes,
      maxMemoryBytes: req.maxMemoryBytes ?? DEFAULT_OWNED_COMMAND_LIMITS.maxMemoryBytes,
    };
    if (!isAbsolute(req.cwd ?? process.cwd())
      || args.some((arg) => typeof arg !== 'string')
      || Object.values(env).some((value) => typeof value !== 'string')
      || !Number.isSafeInteger(limits.timeoutMs) || limits.timeoutMs < 1
      || !Number.isSafeInteger(limits.teardownGraceMs) || limits.teardownGraceMs < 0
      || limits.timeoutMs + limits.teardownGraceMs > 2_147_483_647
      || !Number.isSafeInteger(limits.maxOutputBytes) || limits.maxOutputBytes < 0
      || !Number.isSafeInteger(limits.maxMemoryBytes) || limits.maxMemoryBytes < 1) {
      throw new Error('invalid Codex command request');
    }
    ownedCommandIdentity({ adapter: 'codex', runId: req.attempt?.runId,
      leafId: req.attempt?.leafId, attemptId: req.attempt?.attemptId });
  } catch {
    throw new EngineError({ kind: 'invalid-config', message: 'invalid Codex command configuration' });
  }
}

const LOAD_SPAWN_CODES = new Set(['EAGAIN', 'EMFILE', 'ENOMEM']);

function codexCommandError(error: unknown, executable?: string): unknown {
  if (!(error instanceof OwnedCommandError)) return error;
  if (error.code === 'INVALID_EXECUTABLE') {
    return new EngineError({ kind: 'missing-cli', message: 'Codex executable is not runnable' });
  }
  if (error.code === 'INVALID_COMMAND') {
    return new EngineError({ kind: 'invalid-config', message: 'invalid Codex command request' });
  }
  if (error.code === 'SPAWN_FAILED') {
    if (LOAD_SPAWN_CODES.has(error.spawnCode ?? '')) {
      return new EngineError({
        kind: 'transient',
        message: `the system refused to start the Codex process (${error.spawnCode})`,
      });
    }
    if (executable !== undefined) {
      try { resolveCommandExecutable(executable); }
      catch { return new EngineError({ kind: 'missing-cli', message: 'Codex executable is not runnable' }); }
    }
    return new EngineError({ kind: 'unknown', message: 'Codex command could not start' });
  }
  return error;
}


/**
 * `api` when the Codex process gets `CODEX_API_KEY`, which `codex exec`
 * runs on. `unknown` when it gets only `OPENAI_API_KEY`, since its own login
 * may be the one it uses. `subscription` otherwise: the person's own login.
 */
function codexBilling(env: Readonly<Record<string, string | undefined>>): Billing {
  if ((env.CODEX_API_KEY ?? '') !== '') return 'api';
  if ((env.OPENAI_API_KEY ?? '') !== '') return 'unknown';
  return 'subscription';
}
export class CodexEngine implements Engine {
  readonly name = 'codex';
  /** The CLI refuses an input over 1,048,576 characters. */
  readonly inputLimit = { characters: 1_048_576 } as const;
  private executable: string | undefined;
  private version: Promise<string> | undefined;
  constructor(private readonly opts: CodexEngineOptions = {}) {}

  private commandExecutable(expected?: EngineSelectionRecord): string {
    const configured = this.opts.cliBinary ?? 'codex';
    if (configured.length === 0 || (!isAbsolute(configured) && basename(configured) !== configured)) {
      throw new EngineError({ kind: 'invalid-config', message: 'Codex command must be absolute or a bare name' });
    }
    if (expected && (expected.executable === null
      || (isAbsolute(configured) && configured !== expected.executable)
      || (this.executable !== undefined && this.executable !== expected.executable))) {
      throw new EngineError({ kind: 'invalid-config', message: 'Codex executable selection changed' });
    }
    try {
      this.executable ??= resolveCommandExecutable(expected?.executable ?? configured);
      return resolveCommandExecutable(this.executable);
    } catch (error) { throw codexCommandError(error, this.executable); }
  }

  private async observeVersion(req: AgentRequest, executable: string, signal: AbortSignal): Promise<string> {
    try {
      const result = await runOwnedCommand({
        executable, args: ['--version'], stdin: '',
        cwd: req.cwd ?? process.cwd(), env: attemptEnvironment(req) ?? {},
        ...ownedCommandIdentity({ adapter: 'codex', runId: req.attempt?.runId,
          leafId: req.attempt?.leafId, attemptId: req.attempt?.attemptId }),
        ...DEFAULT_OWNED_COMMAND_LIMITS,
        timeoutMs: Math.min(req.timeoutMs ?? 5_000, 5_000),
        teardownGraceMs: Math.min(req.timeoutGraceMs ?? 1_000, 1_000),
        maxOutputBytes: Math.min(req.maxOutputBytes ?? 4_096, 4_096),
        maxMemoryBytes: req.maxMemoryBytes ?? DEFAULT_OWNED_COMMAND_LIMITS.maxMemoryBytes,
      }, signal);
      if (result.aborted || signal.aborted) {
        throw new EngineError({ kind: 'aborted', message: 'Codex version observation aborted' });
      }
      if (result.timedOut) {
        throw new EngineError({ kind: 'timeout', message: 'Codex version observation timed out' });
      }
      if (result.exitCode !== 0) {
        throw new EngineError({ kind: 'unknown', message: 'Codex version command failed' });
      }
      const matched = /^codex-cli (\d+\.\d+\.\d+)$/.exec(new TextDecoder().decode(result.stdout).trim());
      if (!matched) {
        throw new EngineError({ kind: 'invalid-config', message: 'Codex version output is not recognized' });
      }
      return matched[1]!;
    } catch (error) {
      const mapped = codexCommandError(error, executable);
      if (mapped instanceof EngineError) throw mapped;
      throw new EngineError({ kind: 'unknown', message: 'Codex version observation failed', cause: error });
    }
  }

  async admit(
    request: Omit<AgentRequest, 'prompt'>,
    signal: AbortSignal,
    expectedSelection?: EngineSelectionRecord,
  ): Promise<EngineSelectionRecord> {
    if (request.tools?.length === 0)
      throw new EngineError({
        kind: 'invalid-config',
        message: 'codex cannot honor tools: []; choose an engine that supports disabling tools',
      });
    if (signal.aborted) throw new EngineError({ kind: 'aborted', message: 'Codex admission aborted' });
    const req: AgentRequest = { ...request, prompt: '' };
    assertCodexConfiguration(req, this.opts);
    let expected: EngineSelectionRecord | undefined;
    let proposed: EngineSelectionRecord;
    try {
      expected = expectedSelection === undefined ? undefined : engineSelection(expectedSelection);
      proposed = engineSelection({ adapter: 'codex', provider: 'openai',
        model: req.model ?? this.opts.defaultModel ?? 'codex', capabilities: req.tools ?? [],
        effort: req.effort ?? this.opts.effort });
    } catch {
      throw new EngineError({ kind: 'invalid-config', message: 'invalid Codex selection' });
    }
    const executable = this.commandExecutable(expected);
    let observation = this.version;
    if (observation === undefined) {
      observation = this.observeVersion(req, executable, signal);
      this.version = observation;
    }
    let adapterVersion: string;
    try { adapterVersion = await observation; }
    catch (error) {
      if (this.version === observation) this.version = undefined;
      throw error;
    }
    if (signal.aborted) throw new EngineError({ kind: 'aborted', message: 'Codex admission aborted' });
    const selected = engineSelection({ ...proposed, executable, adapterVersion });
    if (expected && !isDeepStrictEqual(selected, expected)) {
      throw new EngineError({ kind: 'invalid-config', message: 'Codex selection changed' });
    }
    return selected;
  }

  async run(
    req: AgentRequest,
    onEvent: EngineEventSink,
    signal: AbortSignal,
  ): Promise<AgentResult> {
    if (req.tools?.length === 0)
      throw new EngineError({
        kind: 'invalid-config',
        message: 'codex cannot honor tools: []; choose an engine that supports disabling tools',
      });
    if (signal.aborted)
      throw new EngineError({
        kind: 'aborted',
        message: 'codex run aborted',
      });
    const { prompt: _prompt, ...admissionRequest } = req;
    const requested = await this.admit(admissionRequest, signal);
    const executable = requested.executable!;
    const model = req.model ?? this.opts.defaultModel;
    const dir = mkdtempSync(join(tmpdir(), 'lines-codex-'));
    const outFile = join(dir, 'last.txt');
    const args = buildCodexArgs(req, this.opts, outFile);
    const env = attemptEnvironment(req);
    const prompt = req.system ? `${req.system}\n\n---\n\n${req.prompt}` : req.prompt;
    // The child gets this process's environment with the request's laid over it.
    const billing = codexBilling({ ...process.env, ...env });
    const owner = ownedCommandIdentity({
      adapter: 'codex',
      runId: req.attempt?.runId,
      leafId: req.attempt?.leafId,
      attemptId: req.attempt?.attemptId,
    });

    try {
      const sub = await runOwnedCommand(
        {
          executable,
          args,
          cwd: req.cwd ?? process.cwd(),
          env: env ?? {},
          stdin: prompt,
          ...owner,
          ...DEFAULT_OWNED_COMMAND_LIMITS,
          timeoutMs: req.timeoutMs ?? DEFAULT_OWNED_COMMAND_LIMITS.timeoutMs,
          teardownGraceMs:
            req.timeoutGraceMs ?? DEFAULT_OWNED_COMMAND_LIMITS.teardownGraceMs,
          maxOutputBytes:
            req.maxOutputBytes ?? DEFAULT_OWNED_COMMAND_LIMITS.maxOutputBytes,
          maxMemoryBytes:
            req.maxMemoryBytes ?? DEFAULT_OWNED_COMMAND_LIMITS.maxMemoryBytes,
        },
        signal,
      ).catch((error: unknown) => {
        // A call that never ran to an exit still counts once, under its model and billing.
        onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: model ?? 'codex', billing });
        throw codexCommandError(error, executable);
      });
      let text = '';
      try {
        text = readFileSync(outFile, 'utf8').trim();
      } catch {
        /* no final message written */
      }
      const stdout = new TextDecoder().decode(sub.stdout);
      const stderr = new TextDecoder().decode(sub.stderr);
      // `cached_input_tokens` is a subset of Codex `input_tokens`, so the
      // terminal total is already normalized for the run budget.
      const usage = usageFromJsonl(stdout);
      const aborted = sub.aborted || signal.aborted;
      const timedOut = sub.timedOut;
      const failed = aborted || timedOut || sub.exitCode !== 0;
      // An empty stdout and this CLI startup diagnostic prove that no turn began.
      if (!req.requireSessionContinuation && req.sessionHandle && failed && !aborted && !timedOut && !text && !stdout.trim() &&
          stderr.trim() === 'Error: thread/resume: thread/resume failed: no rollout found for thread id ' + req.sessionHandle + ' (code -32600)') {
        const fresh = await this.run({ ...req, sessionHandle: null }, onEvent, signal);
        return { ...fresh, sessionFallback: 'missing' };
      }
      // A call that ends with no answer still spent the tokens it reported.
      if (failed && !text) onEvent({ type: 'usage', usage, model: model ?? 'codex', billing });
      if (aborted && !text)
        throw new EngineError({ kind: 'aborted', message: 'codex run aborted' });
      const diagnostic = diagnosticCapture(stderr, stdout, env);
      let transportFailure: AgentResult['transportFailure'];
      if (failed && !text)
        throw new EngineError({
          kind: timedOut
            ? 'timeout'
            : classifyEngineFailure(new Error(diagnostic)),
          // The combined streams are scrubbed in full before the middle cut,
          // so provider diagnostics survive without exposing a split secret.
          message: `codex exited ${sub.exitCode ?? '?'}${
            diagnostic ? `: ${diagnostic}` : ''
          }`,
        });
      if (failed) {
        transportFailure = {
          kind: aborted ? 'aborted' : timedOut ? 'timeout' : 'unknown',
          message: `codex completed but exited ${sub.exitCode ?? '?'} during teardown${
            diagnostic ? `: ${diagnostic}` : ''
          }`,
          exitCode: sub.exitCode ?? null,
        };
      }

      if (text) onEvent({ type: 'text', delta: text });
      onEvent({ type: 'usage', usage, model: model ?? 'codex', billing });
      let handle: string | undefined;
      if (req.sessionHandle !== undefined) {
        for (const line of stdout.split('\n')) {
          try {
            const event = JSON.parse(line);
            if (event.type === 'thread.started' && typeof event.thread_id === 'string' && sessionId.test(event.thread_id)) {
              handle = event.thread_id;
              break;
            }
          } catch { /* CLI output may include plain-text diagnostics. */ }
        }
      }
      return assistantResult({
        sessionHandle: handle,
        text,
        usage,
        billing,
        requested,
        stopReason: 'end_turn',
        ...(transportFailure ? { transportFailure } : {}),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
