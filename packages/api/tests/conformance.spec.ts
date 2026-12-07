import { describe, expect, it } from 'vitest';

import { EngineError } from '../src/error.ts';
import type {
  AgentRequest,
  AgentResult,
  Engine,
  EngineEventSink,
  EngineSelectionRecord,
} from '../src/index.ts';
import {
  assertEngineConformance,
  runEngineConformance,
  type EngineConformanceFixture,
  type EngineConformanceScenario,
} from '../src/engine-conformance.ts';
import {
  assistantResult,
  engineSelection,
  reportedUsage,
  validateAgentResult,
} from '../src/result.ts';

const requested = engineSelection({
  adapter: 'fixture',
  adapterVersion: '1.0.0',
  provider: 'fixture-provider',
  modelFamily: 'fixture-family',
  model: 'fixture-requested',
  capabilities: ['read'],
});
const effective = engineSelection({
  ...requested,
  model: 'fixture-effective',
});

function result(input: Partial<AgentResult> = {}): AgentResult {
  return validateAgentResult({
    parts: [{ kind: 'assistant', text: 'answer', final: true }],
    usage: { kind: 'unknown' },
    requested,
    effective,
    ...input,
  });
}

function errorFor(scenario: EngineConformanceScenario): Error | undefined {
  switch (scenario) {
    case 'missing-cli':
      return new Error('grok command not found');
    case 'auth':
      return new Error('401 unauthorized');
    case 'billing':
      return new Error('402 payment required: exhausted credit balance');
    case 'model-unavailable':
      return new Error('unknown model fixture-requested');
    case 'rate-limit':
      return new Error('429 rate limit reached');
    case 'quota':
      return new Error('monthly usage limit reached');
    case 'transient':
      return new Error('503 service unavailable');
    case 'timeout':
      return new EngineError({
        kind: 'timeout',
        message: 'fixture timed out',
      });
    case 'invalid-config':
      return new Error('invalid configuration');
    case 'read-access':
      return new EngineError({
        kind: 'invalid-config',
        message: 'read workspace requires at least one declared tool',
      });
    default:
      return undefined;
  }
}

function scriptedEngine(
  scenario: EngineConformanceScenario,
  /** What this engine reports it ran, when a case is about the identity. */
  selection?: { readonly requested: EngineSelectionRecord; readonly effective: EngineSelectionRecord },
): Engine {
  const scripted = (input: Partial<AgentResult> = {}): AgentResult =>
    result({ ...(selection ?? {}), ...input });
  return {
    name: 'fixture',
    async run(
      _request: AgentRequest,
      onEvent: EngineEventSink,
      signal: AbortSignal,
    ): Promise<AgentResult> {
      const failure = errorFor(scenario);
      if (failure) throw failure;
      if (scenario === 'cancellation') {
        return await new Promise<AgentResult>((_resolve, reject) => {
          const abort = () => reject(new EngineError({
            kind: 'aborted',
            message: 'fixture aborted',
          }));
          signal.addEventListener('abort', abort, { once: true });
          onEvent({ type: 'thinking', delta: 'fixture-ready' });
          if (signal.aborted) abort();
        });
      }
      if (scenario === 'ordered-parts') {
        onEvent({ type: 'text', delta: 'draft' });
        onEvent({ type: 'text', delta: 'answer' });
        onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
        return scripted({
          parts: [
            { kind: 'assistant', text: 'draft', final: false },
            { kind: 'assistant', text: 'answer', final: true },
          ],
        });
      }
      if (scenario === 'structured-result') {
        onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
        return scripted({
          parts: [{ kind: 'structured', value: { answer: 42 }, final: true }],
        });
      }
      if (scenario === 'reported-usage') {
        const usage = reportedUsage({ inputTokens: 5, outputTokens: 3 });
        onEvent({ type: 'usage', usage, model: 'fixture-effective' });
        return scripted({ usage });
      }
      if (scenario === 'tool-events') {
        onEvent({ type: 'tool', name: 'read', phase: 'use' });
        onEvent({ type: 'tool', name: 'read', phase: 'result' });
        onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
        return scripted();
      }
      if (scenario === 'late-final') {
        onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
        return scripted({
          transportFailure: {
            kind: 'unknown',
            message: 'transport failed after final result',
            exitCode: 7,
          },
        });
      }
      onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
      return scripted();
    },
  };
}

function fixture(
  open: EngineConformanceFixture['open'] = async (scenario) =>
    scriptedEngine(scenario),
  /** What every engine in this fixture reports it ran, identity cases included. */
  selection: { readonly requested: EngineSelectionRecord; readonly effective: EngineSelectionRecord } = { requested, effective },
): EngineConformanceFixture {
  let access = { modelCalls: 0, canRead: false, canWrite: false, ownSetup: true };
  const workspaceRequest = { prompt: 'workspace probe' };
  return {
    request: {
      prompt: 'Run the engine conformance case.',
      model: 'fixture-requested',
      tools: ['read'],
      cwd: '/tmp',
      leaf: true,
    },
    requested: selection.requested,
    effective: selection.effective,
    workspace: {
      modes: {
        none: { request: workspaceRequest, outcome: 'supported' },
        read: { request: workspaceRequest, outcome: 'supported' },
        write: { request: workspaceRequest, outcome: 'supported' },
      },
      observe: () => access,
    },
    open(scenario) {
      if (!scenario.startsWith('workspace-') && scenario !== 'clean-mode') return open(scenario);
      const ownSetup = scenario !== 'clean-mode';
      access = { modelCalls: 0, canRead: false, canWrite: false, ownSetup };
      return {
        name: 'workspace-fixture',
        async run(request) {
          access = { modelCalls: 1, canRead: request.workspaceMode !== 'none', canWrite: request.workspaceMode === 'write', ownSetup };
          return result(selection);
        },
      };
    },
  };
}

/** For the cases about workspace modes alone. */
const noClean = { 'clean-mode': 'Not under test in this case.' } as const;

describe('public engine conformance kit', () => {
  it('cannot declare a mandatory workspace case unsupported', async () => {
    for (const name of ['workspace-none', 'workspace-read', 'workspace-write', 'read-access']) {
      await expect(runEngineConformance({
        ...fixture(), unsupported: { [name]: 'not implemented' } as never,
      })).rejects.toThrow(/mandatory or unknown/);
    }
  });

  it('fails all workspace cases when the adapter supplies no boundary observer', async () => {
    const report = await runEngineConformance({ ...fixture(), workspace: undefined, unsupported: noClean } as never);
    expect(report.ok).toBe(false);
    expect(report.failures.map((failure) => failure.case)).toEqual(['workspace none', 'workspace read', 'workspace write']);
  });

  it('rejects an unsupported-mode refusal after a model call', async () => {
    const base = fixture();
    const report = await runEngineConformance({
      ...base,
      unsupported: noClean,
      workspace: {
        modes: {
          none: { request: base.request, outcome: 'refused' },
          read: { request: base.request, outcome: 'refused' },
          write: { request: base.request, outcome: 'refused' },
        },
        observe: () => ({ modelCalls: 1, canRead: false, canWrite: false }),
      },
      open(scenario) {
        if (!scenario.startsWith('workspace-')) return base.open(scenario);
        return { name: 'late-refusal', async run() { throw new EngineError({ kind: 'invalid-config', message: 'too late' }); } };
      },
    });
    expect(report.ok).toBe(false);
    expect(report.failures.map((failure) => failure.case)).toEqual(['workspace none', 'workspace read', 'workspace write']);
  });

  it('runs all three workspace modes at the engine boundary', async () => {
    const seen: Array<string | undefined> = [];
    let access = { modelCalls: 0, canRead: false, canWrite: false };
    const base = fixture();
    await runEngineConformance({
      ...base,
      unsupported: noClean,
      workspace: {
        modes: {
          none: { request: { ...base.request, prompt: 'workspace probe', tools: [] }, outcome: 'supported' },
          read: { request: { ...base.request, prompt: 'workspace probe', tools: ['read'] }, outcome: 'supported' },
          write: { request: { ...base.request, prompt: 'workspace probe', tools: ['read', 'write'] }, outcome: 'supported' },
        },
        observe: () => access,
      },
      async open(scenario) {
        if (!String(scenario).startsWith('workspace-')) return base.open(scenario);
        access = { modelCalls: 0, canRead: false, canWrite: false };
        return {
          name: 'workspace-fixture',
          async run(request) {
            seen.push(request.workspaceMode);
            access = {
              modelCalls: 1,
              canRead: request.workspaceMode !== 'none',
              canWrite: request.workspaceMode === 'write',
            };
            return result();
          },
        };
      },
    });

    expect(seen).toEqual(['none', 'read', 'write']);
  });

  it('fails an adapter that grants filesystem writes in every mode', async () => {
    const base = fixture();
    const report = await runEngineConformance({
      ...base,
      workspace: {
        modes: {
          none: { request: base.request, outcome: 'supported' },
          read: { request: base.request, outcome: 'supported' },
          write: { request: base.request, outcome: 'supported' },
        },
        observe: () => ({ modelCalls: 1, canRead: true, canWrite: true }),
      },
      async open(scenario) {
        if (!String(scenario).startsWith('workspace-')) return base.open(scenario);
        return { name: 'ignores-mode', async run() { return result(); } };
      },
    });

    expect(report.ok).toBe(false);
    expect(report.failures.map((failure) => failure.case)).toEqual(
      expect.arrayContaining(['workspace none', 'workspace read']),
    );
  });

  it('reports unsupported feature scenarios without counting them as passes', async () => {
    const seen: string[] = [];
    const base = fixture();
    const report = await runEngineConformance({
      ...base,
      unsupported: { 'tool-events': 'This adapter has no tool execution.' },
      async open(scenario) {
        seen.push(scenario);
        return base.open(scenario);
      },
    });

    expect(seen).not.toContain('tool-events');
    expect(report).toMatchObject({
      unsupported: [{ case: 'tool-events', reason: 'This adapter has no tool execution.' }],
    });
  });

  it('passes an engine without a clean mode that declares it unsupported', async () => {
    const opened: string[] = [];
    const base = fixture();
    const report = await runEngineConformance({
      ...base,
      unsupported: { 'clean-mode': 'This CLI cannot keep its login without the person\'s home folder.' },
      open(scenario) {
        opened.push(scenario);
        return base.open(scenario);
      },
    });

    expect(opened).not.toContain('clean-mode');
    expect(report).toEqual({
      ok: true,
      cases: 20,
      failures: [],
      unsupported: [{ case: 'clean-mode', reason: 'This CLI cannot keep its login without the person\'s home folder.' }],
    });
  });

  it.each([
    ['still loads the person\'s setup', { ownSetup: true }, 'Clean mode still loaded the person\'s own setup.'],
    ['grants writes', { canWrite: true }, 'Read workspace exposed incorrect access in clean mode.'],
    ['reports no setup observation', { ownSetup: undefined }, 'Clean mode requires the observer to report ownSetup.'],
  ] as const)('fails a clean mode that %s', async (_name, override, message) => {
    const base = fixture();
    let clean = false;
    const report = await runEngineConformance({
      ...base,
      workspace: {
        ...base.workspace,
        async observe() {
          const observed = await base.workspace.observe();
          return clean ? { ...observed, ...override } : observed;
        },
      },
      open(scenario) {
        clean = scenario === 'clean-mode';
        return base.open(scenario);
      },
    });

    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([
      { case: 'clean mode leaves out the person\'s setup and stays read-only', message },
    ]);
  });

  it('fails an engine that ignores the person\'s setup without clean mode', async () => {
    const base = fixture();
    const report = await runEngineConformance({
      ...base,
      workspace: {
        ...base.workspace,
        async observe() {
          return { ...(await base.workspace.observe()), ownSetup: false };
        },
      },
    });

    expect(report.failures).toEqual([{
      case: 'clean mode leaves out the person\'s setup and stays read-only',
      message: 'Without clean mode the engine did not load the person\'s own setup.',
    }]);
  });

  it('passes the identity case when the reported family is the one its model derives', async () => {
    // The acceptance control for the identity case: without a fixture that
    // reports an identity of its own, the case is exercised only by an
    // adapter's honest run and nothing shows it can fail.
    const honest = engineSelection({
      adapter: 'fixture', adapterVersion: '1.0.0',
      provider: 'anthropic', modelFamily: 'claude',
      model: 'anthropic/claude-sonnet-4-5', capabilities: ['read'],
    });
    const report = await runEngineConformance({
      ...fixture(
        async (scenario) => scriptedEngine(scenario, { requested: honest, effective: honest }),
        { requested: honest, effective: honest },
      ),
      identityFromModel: true,
    });

    expect(report).toEqual({ ok: true, cases: 22, failures: [], unsupported: [] });
  });

  it('fails the identity case when the reported family is not the one its model derives', async () => {
    const liar = engineSelection({
      adapter: 'fixture', adapterVersion: '1.0.0',
      provider: 'anthropic', modelFamily: 'opencode',
      model: 'anthropic/claude-sonnet-4-5', capabilities: ['read'],
    });
    const report = await runEngineConformance({
      ...fixture(
        async (scenario) => scriptedEngine(scenario, { requested: liar, effective: liar }),
        { requested: liar, effective: liar },
      ),
      identityFromModel: true,
    });

    expect(report.ok).toBe(false);
    expect(report.failures.map((failure) => failure.case))
      .toContain('identity follows the model it was given');
    expect(report.failures.find((failure) => failure.case === 'identity follows the model it was given')?.message)
      .toContain('claude');
  });

  it('passes a conforming engine across results, usage, tools, stops, and failures', async () => {
    const report = await runEngineConformance(fixture());

    expect(report).toEqual({ ok: true, cases: 21, failures: [], unsupported: [] });
    await expect(assertEngineConformance(fixture())).resolves.toBeUndefined();
  });

  it('accepts a job-owned parser when an engine returns structured text', async () => {
    const report = await runEngineConformance({
      ...fixture(async (scenario) => {
        if (scenario !== 'structured-result') return scriptedEngine(scenario);
        return {
          name: 'text-structured-fixture',
          async run(_request, onEvent) {
            onEvent({ type: 'usage', usage: { kind: 'unknown' }, model: 'fixture-effective' });
            return result({
              parts: [{
                kind: 'assistant',
                text: 'OBVERSA_STRUCTURED_RESULT_V1\n{"answer":42}',
                final: true,
              }],
            });
          },
        };
      }),
      parseStructuredResult(part) {
        if (
          part.kind !== 'assistant'
          || !part.text.startsWith('OBVERSA_STRUCTURED_RESULT_V1\n')
        ) {
          throw new TypeError('missing structured result marker');
        }
        return JSON.parse(
          part.text.slice('OBVERSA_STRUCTURED_RESULT_V1\n'.length),
        ) as { answer: number };
      },
    });

    expect(report).toEqual({ ok: true, cases: 21, failures: [], unsupported: [] });
  });

  it('reports the underlying error when an engine failure is misclassified', async () => {
    const report = await runEngineConformance(fixture(async (scenario) => {
      if (scenario !== 'timeout') return scriptedEngine(scenario);
      return {
        name: 'fixture',
        async run() { throw new Error('child process inspection failed'); },
      };
    }));

    expect(report.failures).toEqual([{
      case: 'timeout failure classification',
      message: 'timeout classified as unknown instead of timeout. Error: child process inspection failed',
    }]);
  });

  it('reports a named failure from a deliberately dishonest usage adapter', async () => {
    const report = await runEngineConformance(fixture(async (scenario) => {
      if (scenario !== 'unknown-usage') return scriptedEngine(scenario);
      return {
        name: 'broken-fixture',
        async run(_request, onEvent) {
          const usage = reportedUsage({ inputTokens: 0, outputTokens: 0 });
          onEvent({ type: 'usage', usage, model: 'fixture-effective' });
          return assistantResult({
            text: 'answer',
            usage,
            requested,
            effective,
          });
        },
      };
    }));

    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([
      expect.objectContaining({ case: 'unknown usage remains unknown' }),
    ]);
  });
});
