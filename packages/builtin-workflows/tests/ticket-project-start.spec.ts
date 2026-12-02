import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runProject, checkProjectSetup, type ProjectConfig } from '../src/ticket-project.js';
import { startProject, type ProjectBindings, type ProjectSettings } from '../src/ticket-project-start.js';
import { observedDecisions } from '../assets/ticket/optional-decisions.js';
import workflow from '../assets/ticket/workflow.ts';

vi.mock('../src/ticket-project.js', () => ({ runProject: vi.fn(), checkProjectSetup: vi.fn() }));

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'ticket-project-start-')); });
afterEach(async () => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const settings: ProjectSettings = {
  engines: {
    claude: { adapter: 'author', model: 'writer' },
    codex: { adapter: 'reader', model: 'reviewer' },
    decider: { adapter: 'decision', model: 'decision-model' },
  },
  workerTimeoutMs: 10, tokenBudget: 50, records: './records', worktrees: './worktrees',
};
const declaration = { ...workflow, body: { ...workflow.body, nodes: Object.fromEntries(
  Object.entries(workflow.body.nodes).filter(([, node]) => !('kind' in node && String(node.kind) === 'decision')),
) } } as typeof workflow;

it('calls the configured bindings, resolves directories and enforces the tighter hard limits', async () => {
  const bindings = vi.fn((resolved: ProjectSettings) => ({
    tracker: {}, curate: {},
    engines: {
      author: (model: string) => ({ product: model, records: resolved.records, worktrees: resolved.worktrees }),
      reader: (model: string) => ({ product: model }),
      decision: () => { throw new Error('Unused decision engine requested credentials'); },
    },
    host: {
      async open(id: string) {
        const stop = new AbortController();
        if (id === 'stopped') stop.abort('host stopped');
        return { signal: stop.signal, budget: { limit: 25, soft: true, headroom: 3 } };
      },
    },
  }) as unknown as ProjectBindings);
  let project!: ProjectConfig;
  vi.mocked(runProject).mockImplementation(async (_, config) => { project = config; });
  const workflow = join(directory, 'workflow.ts');
  await startProject(workflow, { ...settings, bindings, projectRules: 'Work in the linked checkout', openItems: 'Revisit limits' }, declaration);
  expect(vi.mocked(runProject).mock.calls[0]?.[2]).toBe(declaration);
  expect(project.projectRules).toBe('Work in the linked checkout');
  expect(project.openItems).toBe('Revisit limits');
  expect(Object.keys(project.engines).sort()).toEqual(['claude', 'codex']);
  expect(project.engines.claude).toEqual({ product: 'writer', records: join(directory, 'records'), worktrees: join(directory, 'worktrees') });
  expect((await project.host.open('stopped', 'main')).signal?.reason).toBe('host stopped');
  const options = await project.host.open('running', 'main');
  expect(options.budget).toEqual({ limit: 25, headroom: 3, soft: false });
  await vi.waitFor(() => expect(options.signal?.aborted).toBe(true));
});

it('requires a bindings function, valid worker limits and a local workflow', async () => {
  const workflow = join(directory, 'workflow.ts');
  await expect(startProject(workflow, { ...settings, tokenBudget: 0 }, declaration)).rejects.toThrow(/tokenBudget/);
  await expect(startProject(workflow, settings, declaration)).rejects.toThrow(/Set bindings in obversa.config.ts/);
  await expect(startProject('https://example.invalid/workflow', settings, declaration)).rejects.toThrow(/local/);
  expect(runProject).not.toHaveBeenCalled();
});


it('names a missing prompt slot before opening credentialed bindings on a fresh start', async () => {
  const real = await vi.importActual<typeof import('../src/ticket-project.js')>('../src/ticket-project.js');
  vi.mocked(checkProjectSetup).mockImplementation(real.checkProjectSetup);
  const { default: workflow } = await import('../assets/ticket/workflow.ts');
  await cp(new URL('../assets/ticket/', import.meta.url), directory, { recursive: true });
  const bindings = vi.fn(() => { throw new Error('Set the tracker credentials'); });
  const engines = {
    claude: { adapter: 'writer', model: 'writer' }, codex: { adapter: 'reader', model: 'reader' },
    jev: { adapter: 'decision', model: 'jev-1.14.0' },
  };
  await expect(startProject(join(directory, 'workflow.ts'), { ...settings, engines, bindings }, workflow))
    .rejects.toThrow(/implement\.md:\d+.*projectRules/);
  expect(bindings).not.toHaveBeenCalled();
});

it('lists the copied examples and missing service settings before starting a ticket', async () => {
  const real = await vi.importActual<typeof import('../src/ticket-project.js')>('../src/ticket-project.js');
  vi.mocked(checkProjectSetup).mockImplementation(real.checkProjectSetup);
  await cp(new URL('../assets/ticket/', import.meta.url), directory, { recursive: true });
  vi.stubEnv('OBVERSA_LINEAR_DELIVERED_STATE_ID', '');
  const { settings: shipped } = await import('../assets/ticket/obversa.config.ts');
  const message = await startProject(join(directory, 'workflow.ts'), shipped, workflow).catch((error: Error) => error.message);
  for (const fragment of ['PROJECT-ID', 'REQUIRED-CHECK-NAME', 'acceptance.cjs', 'OBVERSA_LINEAR_DELIVERED_STATE_ID']) {
    expect(message).toContain(fragment);
  }
  expect(runProject).not.toHaveBeenCalled();
});

it('binds the shared model declared by all three ticket decisions only once', async () => {
  const choose = vi.fn(() => ({ identity: { model: 'jev-1.14.0' } }));
  const bindings = () => ({ engines: { author: vi.fn(), reader: vi.fn(), decision: choose }, host: {} }) as unknown as ProjectBindings;
  await startProject(join(directory, 'workflow.ts'), { ...settings, bindings,
    engines: { ...settings.engines, jev: { adapter: 'decision', model: 'jev-1.14.0' } },
  }, { ...workflow, body: { ...workflow.body, nodes: { ...workflow.body.nodes, ...observedDecisions } } });
  expect(choose).toHaveBeenCalledExactlyOnceWith('jev-1.14.0');
  expect(vi.mocked(runProject).mock.calls[0]?.[1]).toMatchObject({
    decisionBudget: 50, decisionTimeoutMs: 10, engines: { jev: { identity: { model: 'jev-1.14.0' } } },
  });
});

it('opens a verifier engine declared under its own alias', async () => {
  const slots = declaration.body.nodes;
  const build = slots.build;
  if (!build || !('review' in build)) throw new Error('Expected a build loop in the copied workflow');
  const checked = { ...declaration, body: { ...declaration.body, nodes: { ...slots,
    build: { ...build, review: { ...build.review, verify: { ...build.review.reviewers[0]!.review, engine: 'decider' } } },
  } } };
  const verify = vi.fn(() => ({ identity: { modelFamily: 'independent' } }));
  const bindings = () => ({ engines: { author: vi.fn(), reader: vi.fn(), decision: verify }, host: {} }) as unknown as ProjectBindings;
  await startProject(join(directory, 'workflow.ts'), { ...settings, bindings }, checked);
  expect(verify).toHaveBeenCalledExactlyOnceWith('decision-model');
  expect(vi.mocked(runProject).mock.calls[0]?.[1].engines.decider).toEqual({ identity: { modelFamily: 'independent' } });
});

it('binds a separate synthesis engine and skips unused aliases', async () => {
  const slots = declaration.body.nodes;
  const build = slots.build;
  if (!build || !('review' in build)) throw new Error('Expected the build loop');
  const synthesise = { ...build.review.reviewers[0]!.review, engine: 'combine' };
  const checked = { ...declaration, body: { ...declaration.body, nodes: { ...slots,
    build: { ...build, review: { ...build.review, synthesise } },
  } } };
  const combine = vi.fn(() => ({ identity: { modelFamily: 'synthesis' } }));
  const old = vi.fn(() => { throw new Error('Unused decision engine needs credentials'); });
  const bindings = () => ({ engines: { author: vi.fn(), reader: vi.fn(), synthesis: combine, decision: old }, host: {} }) as unknown as ProjectBindings;
  await startProject(join(directory, 'workflow.ts'), { ...settings,
    engines: { ...settings.engines, combine: { adapter: 'synthesis', model: 'synthesis-model' } }, bindings,
  }, checked);
  expect(combine).toHaveBeenCalledExactlyOnceWith('synthesis-model');
  expect(old).not.toHaveBeenCalled();
});

it('renders the verified stop rule without opening bindings', async () => {
  const { projectMain } = await import('../src/ticket-project-start.js');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const bindings = vi.fn(() => { throw new Error('Diagram must run offline'); });
    expect(await projectMain(new URL('file://' + join(directory, 'workflow.ts')), workflow, { ...settings, bindings }, ['diagram'])).toBe(0);
    expect(bindings).not.toHaveBeenCalled();
    const chart = log.mock.calls[0]?.[0] as string;
    expect(chart).toContain('stop_rule -->|done| checkpoint');
    expect(chart).toContain('stop_rule -->|repair| build');
    expect(chart).toContain('review["Panel (spec, standards, simplify) → synthesise → verify"]');
    expect(chart).toContain('stop_rule -->|stalled| repair_pause');
    expect(chart).toContain('checks["pnpm typecheck<br/>pnpm test<br/>node --eval ./acceptance.cjs"]');
    expect(chart).not.toContain('below bar');
  } finally { log.mockRestore(); }
});
