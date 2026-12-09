#!/usr/bin/env node

import { CONSUMER_EXAMPLES, MASTRA_EXAMPLES } from './consumer-examples.mjs';
import assert from 'node:assert/strict';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { packWorkspacePackages } from './check-packages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const expectedGraphReport = {
  conformance: true,
  cases: 6,
  state: 'done',
  decision: 'complete',
  planDigest: 'sha256:0b17551b9f4274dca832c040922d71251f9bf52bbd5e9462c6ed781506cd367b',
  dispatches: {
    min: { kind: 'known', value: 2 },
    max: { kind: 'known', value: 2 },
  },
  maxConcurrency: { kind: 'known', value: 1 },
  maxFanOut: { kind: 'known', value: 1 },
};

const expectedDescribedTeamReport = {
  plan: `dag "described-team" (3 nodes)
  - brief
      desc: Turn the request into a short delivery brief.
      gate: The brief names the user, outcome, and constraints.
      fn "brief"
  - build (needs brief)
      desc: Build the smallest useful change from the brief.
      gate: The change meets the brief and its checks pass.
      fn "build"
  - review (needs build)
      desc: Check the change before it reaches the user.
      gate: The change is safe to release and easy to explain.
      fn "review"`,
  status: 'pass',
};

const expectedSearchMarkdownReport = {
  hits: [{
    path: '/memories/warranty.md',
    startLine: 3,
    endLine: 3,
  }],
  grounded: ['/memories/warranty.md'],
  brief: 'The battery warranty lasts eight years.',
  job: 'pass',
  briefReachedJob: true,
};

const expectedPipelineReport = {
  executor: 'complete',
  output: {
    nodes: {
      draft: { article: 'ready' },
      review: { approved: true },
      publish: { published: true },
    },
  },
  dispatches: 3,
  order: ['draft', 'review', 'publish'],
  planDigest: 'sha256:ebbf122994643028c5222a0afaf8d7a99a257716e00f0e255b15f315e4b862ed',
  bounds: {
    dispatches: {
      min: { kind: 'known', value: 3 },
      max: { kind: 'known', value: 3 },
    },
    maxConcurrency: { kind: 'known', value: 1 },
    maxFanOut: { kind: 'known', value: 1 },
  },
};

const expectedReviewLoopReport = {
  decision: {
    kind: 'complete',
    output: {
      iterations: 1,
      restarts: 0,
      seats: {
        'claude-review': 'accepted',
        'codex-review': 'accepted',
      },
      findings: [],
    },
  },
  events: 10,
  planDigest: 'sha256:499b4c4187dfb574d3a22653145a0b3289c7c6ed25eb106eb981ae86f4136aa1',
  bounds: {
    dispatches: {
      min: { kind: 'known', value: 4 },
      max: { kind: 'known', value: 11 },
    },
    maxConcurrency: { kind: 'known', value: 2 },
    maxFanOut: { kind: 'known', value: 2 },
  },
};

const expectedCallbackGateReport = {
  requestId: 'release-approval#1#3a32b8f32a48c2b1ddc28ecec2c3035d4619311acf96364200e8c25efe94cd05',
  digest: '3a32b8f32a48c2b1ddc28ecec2c3035d4619311acf96364200e8c25efe94cd05',
  sameQuestionId: true,
  changedQuestionId: true,
  blockedKind: 'claimed',
  released: true,
  submitted: true,
  events: [
    'callback-requested',
    'callback-claimed',
    'callback-released',
    'callback-claimed',
    'callback-submitted',
  ],
  replayedPending: 0,
};

const expectedProofBoundApprovalReport = {
  proof: {
    digest: 'sha256:db5b2a0eb5743b52617a78335dbc003a9a10619dc6cab05f6099f81c9b7fb329',
    byteLength: 133,
    recordsShareDigest: true,
  },
  callback: {
    responseSurvivedReopen: true,
    changedRequest: true,
  },
  acceptedResult: {
    unchanged: 'accepted',
    changedAnchor: 'wait',
  },
  approval: {
    unchanged: 'allow',
    changedOutput: 'wait',
  },
};

const expectedProofCacheReport = {
  sourceReads: { config: 2, policy: 1 },
  proofRuns: 1,
  sharedPacket: true,
  reused: 'accepted',
  changedSource: 'wait',
  unaffectedPacket: true,
  changedReviewer: 'wait',
  effectfulRefused: true,
};

const expectedTurnTakingReport = {
  conformance: true,
  cases: 6,
  state: 'done',
  decision: 'complete',
  executor: 'complete',
  executorOutput: { rounds: 3 },
  executorDispatches: 6,
  primaryCalls: 1,
  fallbackCalls: 3,
  planDigest: 'sha256:e8e9ba7fd2e6e9c454a2cb61684b4d8ef809cc9ebed8c5245f2e47daa9f9dbb4',
  criticLane: 'mock-primary',
  fallbackResolves: 'mock-fallback',
  writerLane: null,
  dispatches: {
    min: { kind: 'known', value: 6 },
    max: { kind: 'known', value: 6 },
  },
  maxConcurrency: { kind: 'known', value: 1 },
  maxFanOut: { kind: 'known', value: 1 },
};

const expectedStorageReport = {
  storedArtifactBytes: 65_591,
  eventPayloadBytes: 194,
  reopenedState: {
    eventCount: 1,
    artifactBytes: 65_591,
    lastArtifactDigest: 'sha256:45ccde9ad00cd4b72ab6c8aced15a85c3199c7ceab300942bf678ae1fa3d40cc',
  },
  conformance: {
    events: 10,
    artifacts: 15,
  },
};

const expectedAttemptReport = {
  grok: {
    requested: {
      adapter: 'grok-cli',
      adapterVersion: '1.0.44',
      provider: 'xai',
      modelFamily: 'grok-4',
      model: 'grok-4-example',
      capabilities: [],
    },
    effective: {
      adapter: 'grok-cli',
      adapterVersion: '1.0.44',
      provider: 'xai',
      modelFamily: 'grok-4',
      model: 'grok-4-example',
      capabilities: [],
    },
    final: { answer: 42 },
    usage: 'reported',
  },
  opencode: {
    requested: {
      adapter: 'opencode-cli',
      adapterVersion: '1.18.23',
      provider: 'opencode',
      modelFamily: 'big',
      model: 'opencode/big-pickle',
      capabilities: [],
    },
    effective: {
      adapter: 'opencode-cli',
      adapterVersion: '1.18.23',
      provider: 'opencode',
      modelFamily: 'big',
      model: 'opencode/big-pickle',
      capabilities: [],
    },
    final: { answer: 42 },
    usage: 'unknown',
  },
  temporaryDirectoryRemoved: true,
};

const expectedPreflightExecutorReport = {
  pause: { phase: 'paused', code: 'PREFLIGHT_PAUSED', dispatches: 0 },
  resume: {
    usedReturnedToken: true, phase: 'admitted', result: 'complete',
    output: { nodes: { check: { checked: 'offline' } } },
  },
  calls: ['static', 'live:not-ready', 'static', 'live:ready', 'ordinary'],
  temporaryDirectoryRemoved: true,
};
const expectedPreflightRunnerReport = {
  ...expectedPreflightExecutorReport,
  resume: { ...expectedPreflightExecutorReport.resume, phase: 'completed' },
  controlOutsideCapturedWorkspace: true,
};

function withoutExecutablePath(selection, filename) {
  assert.equal(typeof selection.executable, 'string');
  assert.equal(isAbsolute(selection.executable), true);
  assert.equal(basename(selection.executable), filename);
  const { executable: _, ...rest } = selection;
  return rest;
}

function checkedAttemptReport(report) {
  assert.equal(
    report.grok.requested.executable,
    report.grok.effective.executable,
  );
  assert.equal(
    report.opencode.requested.executable,
    report.opencode.effective.executable,
  );
  return {
    ...report,
    grok: {
      ...report.grok,
      requested: withoutExecutablePath(
        report.grok.requested,
        'grok-fixture.mjs',
      ),
      effective: withoutExecutablePath(
        report.grok.effective,
        'grok-fixture.mjs',
      ),
    },
    opencode: {
      ...report.opencode,
      requested: withoutExecutablePath(
        report.opencode.requested,
        'opencode-fixture.mjs',
      ),
      effective: withoutExecutablePath(
        report.opencode.effective,
        'opencode-fixture.mjs',
      ),
    },
  };
}

export function checkedAttemptOutput(output, report) {
  const display = JSON.parse(output);
  for (const [name, filename] of [['grok', 'grok-fixture.mjs'], ['opencode', 'opencode-fixture.mjs']]) {
    for (const selection of ['requested', 'effective']) {
      assert.equal(display[name][selection].executable, filename);
      display[name][selection].executable = report[name][selection].executable;
    }
  }
  // Display paths are relative; the exported selections must still be absolute.
  assert.deepEqual(display, report);
  return checkedAttemptReport(report);
}

export function checkedPackedRuntimeVersion(packedVersion, sourceVersion) {
  assert.equal(
    packedVersion,
    sourceVersion,
    `packed @obversa/runtime version ${packedVersion} does not match source manifest version ${sourceVersion}`,
  );
}

/**
 * The whole-file block on a page: a `ts` fence whose title is
 * `examples/<file>` with anything after it except "(excerpt)". A fence that
 * names the same file and ends "(excerpt)" is a cut of the file, not the
 * file, and never satisfies this check.
 */
export function sourceFromPublicDoc(document, file) {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    '^[ \\t]*```ts examples/' + escaped + '([^\\n]*)\\n([\\s\\S]*?)\\n[ \\t]*```', 'gm');
  for (const match of document.matchAll(pattern)) {
    if (match[1].includes('(excerpt)')) continue;
    return `${match[2]}\n`;
  }
  throw new Error(`The public page has no whole-file block titled examples/${file}`);
}

export function checkedTeamConversationPage(document, source, output) {
  assert.equal(sourceFromPublicDoc(document, 'team-conversation.ts'), source,
    'The team conversation page must match its complete runnable source.');
  const blocks = [...document.matchAll(
    /^[ \t]*```ts examples\/team-conversation\.ts \(excerpt\)[^\n]*\n([\s\S]*?)\n[ \t]*```/gm)];
  assert.equal(blocks.length, 3, 'The team conversation page must have three short TypeScript blocks.');
  for (const [index, name] of ['imports', 'definition', 'posts'].entries()) {
    const region = new RegExp(`^[ \\t]*// #region ${name}\\n([\\s\\S]*?)\\n[ \\t]*// #endregion ${name}$`, 'm').exec(source);
    assert.ok(region, `The ${name} source region must have both markers.`);
    assert.equal(blocks[index][1], region[1], `The ${name} short block must match its source region.`);
  }
  const match = /^[ \t]*```json Output\r?\n([\s\S]*?)```/m.exec(document);
  assert.ok(match, 'The team conversation page must include its printed report.');
  assert.deepEqual(JSON.parse(output), JSON.parse(match[1]),
    'The team conversation page must match its printed report.');
}

const consumerSource = `
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import {
  MEMORY_ROOT,
  type MemoryResult,
} from '@obversa/api';
import { runMemoryConformance } from '@obversa/api/testing';
import { createSimpleMemory } from '@obversa/memory-simple';
import { openGitMemory } from '@obversa/memory-git';
import { webhookNotifier, type WebhookMessage } from '@obversa/notify-webhook';
import { MockEngine } from '@obversa/core/testing';
import { AgentSdkEngine } from '@obversa/engine-claude-agent-sdk';
import { AnthropicApiEngine } from '@obversa/engine-anthropic-api';
import { ClaudeCliEngine } from '@obversa/engine-claude-cli';
import { CodexEngine } from '@obversa/engine-codex-cli';
import type { runSurface, startSurface } from '@obversa/surface';
import type { createSurfaceClient } from '@obversa/surface/client';
import type { reviewDiff } from '@obversa/surface-diff';
import type { listTrackedFiles } from '@obversa/surface-diff/testing';

// Compile-time surface checks: these imports fail the consumer build if
// either package ships no type declarations, and the assertions fail it if
// the public callables lose their callable shape.
type SurfaceCallable = typeof runSurface extends (...args: never[]) => unknown ? true : never;
type SurfaceStartCallable = typeof startSurface extends (...args: never[]) => unknown ? true : never;
type ClientCallable = typeof createSurfaceClient extends (...args: never[]) => unknown ? true : never;
type ReviewCallable = typeof reviewDiff extends (...args: never[]) => unknown ? true : never;
type TrackedCallable = typeof listTrackedFiles extends (...args: never[]) => unknown ? true : never;
const _f16TypeSurfaces: [SurfaceCallable, SurfaceStartCallable, ClientCallable, ReviewCallable, TrackedCallable] = [true, true, true, true, true];
type RunChildCallable = typeof runChild extends (...args: never[]) => unknown ? true : never;
const _f22ProcessSurface: RunChildCallable = true;
import { GrokCliEngine } from '@obversa/engine-grok-cli';
import { JevApiEngine } from '@obversa/engine-jev-api';
import { OpenAIDecisionsEngine } from '@obversa/engine-openai-decisions';
import { OpenCodeCliEngine } from '@obversa/engine-opencode-cli';
import { runChild } from '@obversa/core';
import {
  GraphValidationError,
  JsonValueError,
  agentJob,
  run,
  validateGraphDescription,
} from '@obversa/runtime';
import { readRunHistory } from '@obversa/runtime';
import { commandEnvironment } from '@obversa/runtime/env/command';
import runtimePackage from '@obversa/runtime/package.json' with { type: 'json' };
import { featureDelivery, readTicketOutcomeDates, thresholdPanel, writerReviewerPair } from '@obversa/builtin-workflows';
import {
  knowledgeBase,
  pickFromSources,
  rules,
  type MemoryCandidate,
} from '@obversa/rdc';

const packedTeamBuilders = [featureDelivery, thresholdPanel, writerReviewerPair];
assert.equal(packedTeamBuilders.length, 3);

// The packed notifier turns a run event into one message and posts it for
// real. The address comes from the operating system, so no endpoint is
// written down here.
const packedMessages: WebhookMessage[] = [];
const packedReceiver = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
  request.on('end', () => {
    packedMessages.push(JSON.parse(body) as WebhookMessage);
    response.writeHead(200).end();
  });
});
await new Promise<void>((resolve) => { packedReceiver.listen(0, '127.0.0.1', resolve); });
const packedNotifier = webhookNotifier({
  url: 'http://127.0.0.1:' + (packedReceiver.address() as AddressInfo).port + '/',
});
packedNotifier.onEvent({ kind: 'dag:start', ts: 1, path: ['packed'] });
await packedNotifier.done();
await new Promise<void>((resolve) => { packedReceiver.close(() => { resolve(); }); });
assert.deepEqual(packedMessages.map((message) => message.text), ['Run started: packed.']);

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false;
type Expect<Value extends true> = Value;
type PublicValidatorTakesOneArgument = Expect<Equal<
  Parameters<typeof validateGraphDescription>,
  [value: unknown]
>>;

const publicValidatorTakesOneArgument: PublicValidatorTakesOneArgument = true;

assert.equal(MEMORY_ROOT, '/memories');
assert.equal(runtimePackage.name, '@obversa/runtime');
assert.equal(typeof readRunHistory, 'function');
assert.equal(typeof readTicketOutcomeDates, 'function');
assert.equal(commandEnvironment({
  deploy: () => ({ cmd: 'true' }),
  destroy: () => ({ cmd: 'true' }),
}).name, 'command');

const parsedGraphDescription: unknown = JSON.parse(JSON.stringify({
  schemaVersion: 1,
  graph: {
    id: 'packed-description',
    definitionVersion: 1,
    kind: 'empty',
    typeVersion: 1,
    definitionDigest: 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
  },
  inputContract: {
    type: 'object',
    properties: { title: { type: 'string' } },
  },
  outputContract: { type: 'object' },
  phases: [{ id: 'work', name: 'Work', nodeIds: [] }],
  nodes: [],
  edges: [],
  policies: {
    retry: null,
    stop: null,
    concurrency: null,
    write: null,
    budget: null,
    action: null,
  },
  executionLanes: [],
  requestedPermissions: [],
  bounds: {
    dispatches: {
      min: { kind: 'known', value: 0 },
      max: { kind: 'known', value: 0 },
    },
    maxConcurrency: { kind: 'known', value: 0 },
    maxFanOut: { kind: 'known', value: 0 },
  },
  requirements: { memory: 'unused' },
}));
const validatedGraphDescription = validateGraphDescription(parsedGraphDescription);
const inputContract = validatedGraphDescription.inputContract as {
  readonly type: string;
  readonly properties: {
    readonly title: { readonly type: string };
  };
};
assert.equal(validatedGraphDescription.graph.id, 'packed-description');
assert.deepEqual(validatedGraphDescription.bounds.dispatches, {
  min: { kind: 'known', value: 0 },
  max: { kind: 'known', value: 0 },
});
assert.equal(inputContract.properties.title.type, 'string');
assert.equal(Object.isFrozen(validatedGraphDescription), true);
assert.equal(Object.isFrozen(validatedGraphDescription.graph), true);
assert.equal(Object.isFrozen(inputContract), true);
assert.equal(Object.isFrozen(inputContract.properties), true);
assert.equal(Object.isFrozen(inputContract.properties.title), true);
assert.equal(publicValidatorTakesOneArgument, true);

const malformedGraphDescription: unknown = JSON.parse('{}');
assert.throws(
  () => validateGraphDescription(malformedGraphDescription),
  (error: unknown) => error instanceof GraphValidationError,
);

const simple = createSimpleMemory({ scope: 'packed-consumer' });
const created: MemoryResult = await simple.execute({
  command: 'create',
  path: '/memories/simple.md',
  text: 'simple adapter',
});
assert.equal(created.ok, true);

const conformance = await runMemoryConformance(createSimpleMemory);
assert.equal(conformance.ok, true);
assert.equal(conformance.cases, 17);

const repositoryPath = process.env.CONSUMER_GIT_REPOSITORY;
assert.ok(repositoryPath);
const gitMemory = await openGitMemory({ repositoryPath, scope: 'packed-consumer' });
const gitCreated = await gitMemory.execute({
  command: 'create',
  path: '/memories/git.md',
  text: 'git adapter',
});
assert.equal(gitCreated.ok, true);
const gitViewed = await gitMemory.execute({ command: 'view', path: '/memories/git.md' });
assert.ok(gitViewed.ok && gitViewed.command === 'view' && gitViewed.value.kind === 'file');
assert.equal(gitViewed.value.text, 'git adapter');

const engine = new MockEngine(() => 'ready');
const engines = {
  offline: engine,
  'agent-sdk': new AgentSdkEngine({ defaultModel: 'claude-test', permissionMode: 'auto' }),
  'anthropic-api': new AnthropicApiEngine({ defaultModel: 'claude-test', apiKey: 'test-key' }),
  'claude-cli': new ClaudeCliEngine({ defaultModel: 'claude-test', cliBinary: '/usr/bin/false', permissionMode: 'auto' }),
  codex: new CodexEngine({ defaultModel: 'gpt-test', cliBinary: '/usr/bin/false', permissionMode: 'plan' }),
  'grok-cli': new GrokCliEngine({ executable: '/usr/bin/false', version: '1.0.44', identity: { provider: 'xai', modelFamily: 'grok-4' }, permissionMode: 'dontAsk' }),
  'jev-api': new JevApiEngine({ endpoint: 'http://127.0.0.1:9', apiKey: 'test-key' }),
  'openai-decisions': new OpenAIDecisionsEngine({ endpoint: 'http://127.0.0.1:9', apiKey: 'test-key' }),
  'opencode-cli': new OpenCodeCliEngine({ executable: '/usr/bin/false', version: '1.18.23', identity: { provider: 'opencode', modelFamily: null } }),
};
assert.deepEqual(Object.values(engines).map(({ name }) => name).sort(), [
  'agent-sdk',
  'anthropic-api',
  'claude-cli',
  'codex',
  'grok-cli',
  'jev-api',
  'mock',
  'openai-decisions',
  'opencode-cli',
]);
await assert.rejects(
  run(
    agentJob({ label: 'invalid-params', engine: 'offline', prompt: 'Never runs.' }),
    {
      engine: 'offline',
      engines,
      params: null as never,
    },
  ),
  (error: unknown) => error instanceof JsonValueError,
);
const result = await run(
  agentJob({ label: 'packed-consumer', engine: 'offline', prompt: 'Return ready.' }),
  {
    engine: 'offline',
    engines,
    memory: simple,
  },
);
assert.equal(result.outcome.status, 'pass');

// The packed RDC package: a knowledge base and a rules folder are read,
// and pick asks the scripted decision function which candidates the task
// needs. The 'applies: always' rule is selected without a question.
const rdcRoot = join(process.cwd(), 'rdc-fixtures');
await mkdir(join(rdcRoot, 'kb'), { recursive: true });
await mkdir(join(rdcRoot, 'rules'), { recursive: true });
await writeFile(
  join(rdcRoot, 'kb', 'note.md'),
  '## Packed note\\nThe packed round trip supplies the evidence.\\n',
);
await writeFile(
  join(rdcRoot, 'rules', 'always.md'),
  '---\\napplies: always\\n---\\n# Always\\nEvery task follows it.\\n',
);
const pickedMemory = await pickFromSources(
  [knowledgeBase(join(rdcRoot, 'kb')), rules(join(rdcRoot, 'rules'))],
  { task: 'the packed round trip' },
  {
    task: 'the packed round trip',
    decide: async (batch) => Object.fromEntries(batch.questions.map((question) => [
      question.key,
      { status: 'answered' as const, probability: 0.9 },
    ])),
  },
);
const pickedCandidates: readonly MemoryCandidate[] = pickedMemory.selected;
assert.equal(pickedCandidates.length, 2);
assert.equal(pickedCandidates.some((candidate) => candidate.applies === 'always'), true);
assert.equal(pickedMemory.record.rulesCoverage, 'complete');

console.log(JSON.stringify({
  runtime: result.outcome.status,
  memoryCases: conformance.cases,
  simple: created.ok,
  git: gitViewed.ok,
  rdc: { selected: pickedCandidates.length, rulesCoverage: pickedMemory.record.rulesCoverage },
}));
`;

const tsconfig = {
  compilerOptions: {
    target: 'ES2022',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    lib: ['ES2023', 'DOM'],
    strict: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    resolveJsonModule: true,
    skipLibCheck: false,
    allowJs: true,
    checkJs: true,
    outDir: 'dist',
    types: ['node'],
  },
  include: ['consumer.ts', ...CONSUMER_EXAMPLES.filter((example) => !MASTRA_EXAMPLES.includes(example))],
};

/**
 * Read every file this proof needs, and report every one that is missing.
 *
 * The proof used to read them one at a time and stop at the first failure,
 * so a rename that moved five files cost five runs to find, each about a
 * minute: fix one, run, learn the next. That happened twice in one day.
 * This walks every path first, collects what is not there, and names all of
 * it at once, so a rename costs one run whatever it touched.
 */
async function readAllOrReportEveryMissingFile(paths) {
  const contents = new Map();
  const missing = [];
  await Promise.all(
    [...new Set(paths)].map(async (path) => {
      try {
        contents.set(path, await readFile(path, 'utf8'));
      } catch (error) {
        if ((error && error.code) === 'ENOENT') missing.push(path);
        else throw error;
      }
    }),
  );
  if (missing.length) {
    const list = missing.sort().map((path) => `  ${path.slice(root.length + 1)}`).join('\n');
    throw new Error(
      `${missing.length} file(s) this proof reads are not there:\n${list}\n` +
        'Every one is listed so a rename costs one run rather than one run each.',
    );
  }
  return contents;
}

async function main() {
  // Preflight. The tsconfig above names every example the throwaway project
  // compiles, and each one is a file in examples/ with the same name. Check
  // that invariant before anything else runs: it is the one a rename breaks,
  // and checking it here names every casualty at once instead of one per run.
  await readAllOrReportEveryMissingFile(
    tsconfig.include
      .filter((name) => name !== 'consumer.ts')
      .map((name) => join(root, 'examples', name)),
  );

  const exampleSource = await readFile(
    join(root, 'examples', 'offline-review.ts'),
    'utf8',
  );
  const featureExampleSource = await readFile(
    join(root, 'examples', 'feature-delivery.ts'),
    'utf8',
  );
  const featureProofPath = join(root, 'examples', 'feature-delivery.proof.ts');
  const featureProofSource = await readFile(featureProofPath, 'utf8');
  const forgeExamplePath = join(root, 'examples', 'forge-helper.ts');
  const forgeExampleSource = await readFile(forgeExamplePath, 'utf8');
  const graphExamplePath = join(root, 'examples', 'custom-graph.ts');
  const graphExampleSource = await readFile(graphExamplePath, 'utf8');
  const pipelineExamplePath = join(root, 'examples', 'pipeline.ts');
  const teamConversationPath = join(root, 'examples', 'team-conversation.ts');
  const teamConversationSource = await readFile(teamConversationPath, 'utf8');
  const teamConversationDocument = await readFile(
    join(root, 'docs', 'public', 'patterns', 'team-conversation.mdx'), 'utf8',
  );
  const reviewLoopExamplePath = join(root, 'examples', 'review-loop.ts');
  const callbackGateExamplePath = join(root, 'examples', 'callback-gate.ts');
  const callbackGateExampleSource = await readFile(callbackGateExamplePath, 'utf8');
  const proofBoundApprovalExamplePath = join(root, 'examples', 'proof-bound-approval.ts');
  const proofBoundApprovalExampleSource = await readFile(
    proofBoundApprovalExamplePath,
    'utf8',
  );
  const storageExamplePath = join(root, 'examples', 'durable-storage.ts');
  const proofCacheExamplePath = join(root, 'examples', 'proof-cache.ts');
  const storageExampleSource = await readFile(storageExamplePath, 'utf8');
  const attemptExamplePath = join(root, 'examples', 'safe-node-attempt.ts');
  const attemptExampleSource = await readFile(attemptExamplePath, 'utf8');
  const turnTakingExamplePath = join(root, 'examples', 'turn-taking.ts');
  const workspaceExamplePath = join(root, 'examples', 'workspace.ts');
  const featureTeamExamplePath = join(root, 'examples', 'feature-team.ts');
  const tournamentExamplePath = join(root, 'examples', 'tournament.ts');
  const runnerExamplePath = join(root, 'examples', 'supervised-run.ts');
  const runnerHostPath = join(root, 'examples', 'supervised-host.mjs');
  const preflightExecutorPath = join(root, 'examples', 'preflight-executor.ts');
  const preflightRunnerPath = join(root, 'examples', 'preflight-supervised-run.ts');
  const preflightHostPath = join(root, 'examples', 'preflight-host.mjs');
  const safeChangeExamplePath = join(root, 'examples', 'safe-change.ts');
  const safeChangeRecipePath = join(root, 'examples', 'safe-change-recipe.ts');
  const safeChangeFileAdapterPath = join(root, 'examples', 'safe-change-file-adapter.ts');
  const describedTeamExamplePath = join(root, 'examples', 'described-team.ts');
  const runChildExamplePath = join(root, 'examples', 'run-child.ts');
  const searchMarkdownExamplePath = join(root, 'examples', 'memory-markdown.ts');
  const searchMarkdownExampleSource = await readFile(searchMarkdownExamplePath, 'utf8');
  const turnTakingExampleSource = await readFile(turnTakingExamplePath, 'utf8');
  const safeChangeExampleSource = await readFile(safeChangeExamplePath, 'utf8');
  const graphDocument = await readFile(
    join(root, 'docs', 'public', 'graphs', 'contract.mdx'),
    'utf8',
  );
  const forgeDocument = await readFile(
    join(root, 'docs', 'public', 'workflows', 'forge-helper.mdx'),
    'utf8',
  );
  const storageDocument = await readFile(
    join(root, 'docs', 'public', 'recording', 'events-and-artifacts.mdx'),
    'utf8',
  );
  const attemptDocument = await readFile(
    join(root, 'docs', 'public', 'recording', 'node-attempts.mdx'),
    'utf8',
  );
  const callbackGateDocument = await readFile(
    join(root, 'docs', 'public', 'reviewing', 'callback-gates.mdx'),
    'utf8',
  );
  const reviewLoopDocument = await readFile(
    join(root, 'docs', 'public', 'reviewing', 'review-loop.mdx'),
    'utf8',
  );
  const proofAcceptanceDocument = await readFile(
    join(root, 'docs', 'public', 'reviewing', 'proof-acceptance.mdx'),
    'utf8',
  );
  const safeChangeDocument = await readFile(
    join(root, 'docs', 'public', 'patterns', 'safe-change.mdx'),
    'utf8',
  );
  const processDocument = await readFile(
    join(root, 'docs', 'public', 'packages', 'core.mdx'),
    'utf8',
  );
  const searchMarkdownDocument = await readFile(
    join(root, 'docs', 'public', 'packages', 'memory-markdown.mdx'),
    'utf8',
  );
  const runChildExampleSource = await readFile(runChildExamplePath, 'utf8');
  if (sourceFromPublicDoc(graphDocument, 'custom-graph.ts') !== graphExampleSource) {
    throw new Error('The outside graph contract page does not match its runnable source');
  }
  if (sourceFromPublicDoc(storageDocument, 'durable-storage.ts') !== storageExampleSource) {
    throw new Error('The storage page does not match its runnable source');
  }
  if (sourceFromPublicDoc(attemptDocument, 'safe-node-attempt.ts') !== attemptExampleSource) {
    throw new Error('The node-attempt page does not match its runnable source');
  }
  if (sourceFromPublicDoc(callbackGateDocument, 'callback-gate.ts') !== callbackGateExampleSource) {
    throw new Error('The callback-gate page does not match its runnable source');
  }
  if (sourceFromPublicDoc(proofAcceptanceDocument, 'proof-bound-approval.ts') !== proofBoundApprovalExampleSource) {
    throw new Error('The proof-acceptance page does not match its runnable source');
  }
  if (sourceFromPublicDoc(safeChangeDocument, 'safe-change.ts') !== safeChangeExampleSource) {
    throw new Error('The safe-change page does not match its runnable source');
  }
  if (sourceFromPublicDoc(forgeDocument, 'forge-helper.ts') !== forgeExampleSource) {
    throw new Error('The forge helper page does not match its runnable source');
  }
  if (sourceFromPublicDoc(searchMarkdownDocument, 'memory-markdown.ts') !== searchMarkdownExampleSource) {
    throw new Error('The Markdown search package page does not match its runnable source');
  }
  if (sourceFromPublicDoc(processDocument, 'run-child.ts') !== runChildExampleSource) {
    throw new Error('The core page does not match its runnable source');
  }
  if (!/```text Output\nready\n```/.test(processDocument)) {
    throw new Error('The core page does not record the runnable output');
  }

  const sourceRuntimeVersion = JSON.parse(
    await readFile(join(root, 'packages', 'runtime', 'package.json'), 'utf8'),
  ).version;
  const directory = await mkdtemp(join(tmpdir(), 'obversa-consumer-'));
  const archivesDirectory = join(directory, 'archives');
  const consumerDirectory = join(directory, 'consumer');
  const gitRepository = join(directory, 'memory-repository');

  function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
      cwd: options.cwd ?? root,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: options.timeout,
      killSignal: options.timeout === undefined ? undefined : 'SIGKILL',
      env: { ...process.env, ...options.env, GROK_HOME: join(directory, 'grok-home') },
    });
    if (result.status !== 0) {
      const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      throw new Error(`${command} ${args.join(' ')} failed${detail ? `:\n${detail}` : ''}`);
    }
    return result.stdout;
  }

  try {
    await mkdir(archivesDirectory);
    await mkdir(consumerDirectory);
    const archives = await packWorkspacePackages(archivesDirectory);
    const dependencies = Object.fromEntries(
      [...archives.entries()].map(([name, tarball]) => [name, `file:${tarball}`]),
    );
    const manifest = {
      name: 'obversa-packed-consumer-proof',
      private: true,
      type: 'module',
      // The Mastra engine takes Mastra as a peer, and the OpenAI Agents engine
      // takes the OpenAI Agents SDK, which takes zod: a project installs each.
      dependencies: { ...dependencies, '@mastra/core': '1.74.0', '@openai/agents': '0.18.0', zod: '4.4.3' },
      devDependencies: {
        '@types/node': '22.12.0',
        tsx: '4.22.4',
      },
      pnpm: {
        overrides: dependencies,
      },
    };

    await writeFile(join(consumerDirectory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeFile(join(consumerDirectory, 'tsconfig.json'), `${JSON.stringify(tsconfig, null, 2)}\n`);
    await writeFile(join(consumerDirectory, 'consumer.ts'), consumerSource.trimStart());
    await writeFile(join(consumerDirectory, 'safe-change.ts'), safeChangeExampleSource);
    await copyFile(safeChangeRecipePath, join(consumerDirectory, 'safe-change-recipe.ts'));
    await copyFile(safeChangeFileAdapterPath, join(consumerDirectory, 'safe-change-file-adapter.ts'));
    await writeFile(
      join(consumerDirectory, 'offline-review.ts'),
      exampleSource,
    );
    await writeFile(
      join(consumerDirectory, 'feature-delivery.ts'),
      featureExampleSource,
    );
    await copyFile(featureProofPath, join(consumerDirectory, 'feature-delivery.proof.ts'));
    await copyFile(forgeExamplePath, join(consumerDirectory, 'forge-helper.ts'));
    await copyFile(graphExamplePath, join(consumerDirectory, 'custom-graph.ts'));
    await copyFile(pipelineExamplePath, join(consumerDirectory, 'pipeline.ts'));
    await copyFile(teamConversationPath, join(consumerDirectory, 'team-conversation.ts'));
    await copyFile(reviewLoopExamplePath, join(consumerDirectory, 'review-loop.ts'));
    await copyFile(callbackGateExamplePath, join(consumerDirectory, 'callback-gate.ts'));
    await copyFile(
      proofBoundApprovalExamplePath,
      join(consumerDirectory, 'proof-bound-approval.ts'),
    );
    await copyFile(storageExamplePath, join(consumerDirectory, 'durable-storage.ts'));
    await copyFile(join(root, 'examples', 'browser-verification.ts'), join(consumerDirectory, 'browser-verification.ts'));
    await copyFile(join(root, 'examples', 'obligation-proof.proof.ts'), join(consumerDirectory, 'obligation-proof.proof.ts'));
    await copyFile(proofCacheExamplePath, join(consumerDirectory, 'proof-cache.ts'));
    await copyFile(attemptExamplePath, join(consumerDirectory, 'safe-node-attempt.ts'));
    await copyFile(turnTakingExamplePath, join(consumerDirectory, 'turn-taking.ts'));
    await copyFile(workspaceExamplePath, join(consumerDirectory, 'workspace.ts'));
    await copyFile(featureTeamExamplePath, join(consumerDirectory, 'feature-team.ts'));
    await copyFile(join(root, 'examples', 'builtin-workflows.ts'), join(consumerDirectory, 'builtin-workflows.ts'));
    await copyFile(join(root, 'examples', 'surface-diff.ts'), join(consumerDirectory, 'surface-diff.ts'));
    await copyFile(join(root, 'examples', 'memory.ts'), join(consumerDirectory, 'memory.ts'));
    await copyFile(join(root, 'examples', 'memory-git.ts'), join(consumerDirectory, 'memory-git.ts'));
    await copyFile(join(root, 'examples', 'memory-simple.ts'), join(consumerDirectory, 'memory-simple.ts'));
    await copyFile(join(root, 'examples', 'reasoning-record.ts'), join(consumerDirectory, 'reasoning-record.ts'));
    await copyFile(join(root, 'examples', 'engine-anthropic-api-binding.ts'), join(consumerDirectory, 'engine-anthropic-api-binding.ts'));
    await copyFile(join(root, 'examples', 'engine-jev-api-binding.ts'), join(consumerDirectory, 'engine-jev-api-binding.ts'));
    await copyFile(join(root, 'examples', 'engine-openai-decisions-binding.ts'), join(consumerDirectory, 'engine-openai-decisions-binding.ts'));
    await copyFile(join(root, 'examples', 'engine-claude-agent-sdk-binding.ts'), join(consumerDirectory, 'engine-claude-agent-sdk-binding.ts'));
    await copyFile(join(root, 'examples', 'engine-devin-cli-seat.ts'), join(consumerDirectory, 'engine-devin-cli-seat.ts'));
    await copyFile(searchMarkdownExamplePath, join(consumerDirectory, 'memory-markdown.ts'));
    await cp(
      join(root, 'examples', 'memory-markdown-corpus'),
      join(consumerDirectory, 'memory-markdown-corpus'),
      { recursive: true },
    );

    await copyFile(join(root, 'examples', 'write-and-review.ts'), join(consumerDirectory, 'write-and-review.ts'));
    await copyFile(join(root, 'examples', 'one-agent-job.ts'), join(consumerDirectory, 'one-agent-job.ts'));
    await copyFile(join(root, 'examples', 'seat-candidates.ts'), join(consumerDirectory, 'seat-candidates.ts'));
    await copyFile(join(root, 'examples', 'command-kickback.ts'), join(consumerDirectory, 'command-kickback.ts'));
    await copyFile(join(root, 'examples', 'notify-webhook.ts'), join(consumerDirectory, 'notify-webhook.ts'));
    await copyFile(join(root, 'examples', 'approval.ts'), join(consumerDirectory, 'approval.ts'));
    await copyFile(join(root, 'examples', 'monitor.ts'), join(consumerDirectory, 'monitor.ts'));
    await copyFile(tournamentExamplePath, join(consumerDirectory, 'tournament.ts'));
    await copyFile(join(root, 'examples', 'decision-stops-the-loop.ts'), join(consumerDirectory, 'decision-stops-the-loop.ts'));
    await copyFile(join(root, 'examples', 'decision-stops-the-loop.proof.ts'), join(consumerDirectory, 'decision-stops-the-loop.proof.ts'));
    await copyFile(join(root, 'examples', 'goal-check.ts'), join(consumerDirectory, 'goal-check.ts'));
    await copyFile(join(root, 'examples', 'climb-a-workflow.ts'), join(consumerDirectory, 'climb-a-workflow.ts'));
    await copyFile(join(root, 'examples', 'engine-mastra.ts'), join(consumerDirectory, 'engine-mastra.ts'));
    await copyFile(join(root, 'examples', 'engine-mastra.proof.ts'), join(consumerDirectory, 'engine-mastra.proof.ts'));
    await copyFile(join(root, 'examples', 'engine-openai-agents.ts'), join(consumerDirectory, 'engine-openai-agents.ts'));
    await copyFile(join(root, 'examples', 'engine-openai-agents.proof.ts'), join(consumerDirectory, 'engine-openai-agents.proof.ts'));
    await copyFile(join(root, 'examples', 'human-feedback.ts'), join(consumerDirectory, 'human-feedback.ts'));
    await copyFile(join(root, 'examples', 'human-feedback.proof.ts'), join(consumerDirectory, 'human-feedback.proof.ts'));
    await cp(join(root, 'examples', 'human-feedback'), join(consumerDirectory, 'human-feedback'), { recursive: true });
    await copyFile(join(root, 'examples', 'improve-a-workflow.ts'), join(consumerDirectory, 'improve-a-workflow.ts'));
    await cp(join(root, 'examples', 'improve-a-workflow'), join(consumerDirectory, 'improve-a-workflow'), { recursive: true });
    await copyFile(describedTeamExamplePath, join(consumerDirectory, 'described-team.ts'));
    await copyFile(runnerExamplePath, join(consumerDirectory, 'supervised-run.ts'));
    await copyFile(runnerHostPath, join(consumerDirectory, 'supervised-host.mjs'));
    await copyFile(preflightExecutorPath, join(consumerDirectory, 'preflight-executor.ts'));
    await copyFile(preflightRunnerPath, join(consumerDirectory, 'preflight-supervised-run.ts'));
    await copyFile(preflightHostPath, join(consumerDirectory, 'preflight-host.mjs'));
    await copyFile(runChildExamplePath, join(consumerDirectory, 'run-child.ts'));
    await mkdir(join(consumerDirectory, 'teams'), { recursive: true });
    await copyFile(join(root, 'examples', 'teams', 'writer-reviewer-pair.ts'), join(consumerDirectory, 'teams', 'writer-reviewer-pair.ts'));
    await mkdir(join(consumerDirectory, 'scripts'), { recursive: true });
    await copyFile(join(root, 'scripts', 'stand-in-cli.mjs'), join(consumerDirectory, 'scripts', 'stand-in-cli.mjs'));
    await copyFile(join(root, 'examples', 'teams', 'writer-reviewer-pair.proof.ts'), join(consumerDirectory, 'teams', 'writer-reviewer-pair.proof.ts'));
    await copyFile(join(root, 'examples', 'teams', 'threshold-panel.ts'), join(consumerDirectory, 'teams', 'threshold-panel.ts'));
    await copyFile(join(root, 'examples', 'teams', 'threshold-panel.proof.ts'), join(consumerDirectory, 'teams', 'threshold-panel.proof.ts'));
    await copyFile(join(root, 'examples', 'teams', 'review-battery.ts'), join(consumerDirectory, 'teams', 'review-battery.ts'));
    await copyFile(join(root, 'examples', 'teams', 'review-battery.proof.ts'), join(consumerDirectory, 'teams', 'review-battery.proof.ts'));
    await copyFile(join(root, 'examples', 'teams', 'feature-delivery.ts'), join(consumerDirectory, 'teams', 'feature-delivery.ts'));
    await copyFile(join(root, 'examples', 'teams', 'feature-delivery.proof.ts'), join(consumerDirectory, 'teams', 'feature-delivery.proof.ts'));
    await copyFile(join(root, 'examples', 'teams', 'feature-team-backlog.ts'), join(consumerDirectory, 'teams', 'feature-team-backlog.ts'));
    // The use-case examples travel as a tree: each example sits beside its
    // proof, its brief and its sample inputs, and the proofs read those files
    // by their own location.
    await cp(join(root, 'examples', 'use-cases'), join(consumerDirectory, 'use-cases'), { recursive: true });
    // markets travels inside the use-cases tree: the proof reads its fixtures
    // (briefs, sessions, observations, evidence, policy.json) beside its source.

    run('pnpm', ['install', '--prefer-offline', '--ignore-scripts'], {
      cwd: consumerDirectory,
      env: { CI: 'true', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
    });

    run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(import.meta.url);
      for (const from of [require, createRequire(import.meta.resolve('@obversa/builtin-workflows'))]) {
        assert.throws(() => from.resolve('playwright-core'), { code: 'MODULE_NOT_FOUND' });
      }
      const workflows = await import('@obversa/builtin-workflows');
      assert.equal(typeof workflows.browserVerificationFor, 'function');
    `], { cwd: consumerDirectory });

    for (const name of archives.keys()) {
      const installed = JSON.parse(
        await readFile(join(consumerDirectory, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'),
      );
      if (JSON.stringify(installed).includes('workspace:')) {
        throw new Error(`${name} retained a workspace dependency after installation`);
      }
      if (name === '@obversa/runtime') {
        checkedPackedRuntimeVersion(installed.version, sourceRuntimeVersion);
      }
    }


    // The include silently skips a file that was never copied, so the proof
    // would compile fewer files than the header claims. Name every file the
    // list promises and refuse before tsc runs if one is missing.
    for (const example of CONSUMER_EXAMPLES) {
      try {
        await access(join(consumerDirectory, example));
      } catch {
        throw new Error(`the consumer proof lists ${example} but never copies it into the clean consumer`);
      }
    }

    const tsc7 = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    run(process.execPath, [tsc7, '-p', 'tsconfig.json'], { cwd: consumerDirectory });
    const tsc6 = join(root, 'node_modules', '@typescript', 'typescript6', 'bin', 'tsc6');
    run(process.execPath, [tsc6, '-p', 'tsconfig.json'], { cwd: consumerDirectory });
    await writeFile(join(consumerDirectory, 'tsconfig.mastra.json'), `${JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: { skipLibCheck: true },
      include: MASTRA_EXAMPLES,
    }, null, 2)}\n`);
    run(process.execPath, [tsc7, '-p', 'tsconfig.mastra.json'], { cwd: consumerDirectory });
    run(process.execPath, [tsc6, '-p', 'tsconfig.mastra.json'], { cwd: consumerDirectory });
    await copyFile(runnerHostPath, join(consumerDirectory, 'dist', 'supervised-host.mjs'));
    await copyFile(preflightHostPath, join(consumerDirectory, 'dist', 'preflight-host.mjs'));
    await cp(join(consumerDirectory, 'human-feedback', 'assets'), join(consumerDirectory, 'dist', 'human-feedback', 'assets'), { recursive: true });
    await cp(
      join(consumerDirectory, 'memory-markdown-corpus'),
      join(consumerDirectory, 'dist', 'memory-markdown-corpus'),
      { recursive: true },
    );

    const starterRepo = join(consumerDirectory, 'starter-repository');
    await mkdir(starterRepo);
    run('git', ['init', '-q', '-b', 'main'], { cwd: starterRepo });
    run('git', ['config', 'user.name', 'Fixture'], { cwd: starterRepo });
    run('git', ['config', 'user.email', 'fixture@example.org'], { cwd: starterRepo });
    run('git', ['-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Fixture base'], { cwd: starterRepo });
    const starter = join(starterRepo, 'ticket starter');
    await cp(join(consumerDirectory, 'node_modules/@obversa/builtin-workflows/assets/ticket'), starter, { recursive: true });
    const chart = run(process.execPath, ['--import', 'tsx', join(starter, 'run.ts'), 'diagram'], { cwd: starterRepo });
    assert.match(chart, /flowchart TD/);
    for (const [choice, target] of [['done', 'checkpoint'], ['repair', 'build'], ['stalled', 'repair_pause']]) assert.ok(chart.includes('stop_rule -->|' + choice + '| ' + target));
    await writeFile(join(starter, 'project-diagram.ts'), [
      "import { projectMain } from '@obversa/builtin-workflows';",
      "import { settings } from './obversa.config.js';",
      "import workflow from './project.workflow.js';",
      "process.exitCode = await projectMain(new URL('./project.workflow.ts', import.meta.url), workflow, settings, ['diagram']);",
    ].join('\n'));
    const projectChart = run(process.execPath, ['--import', 'tsx', join(starter, 'project-diagram.ts')], { cwd: starterRepo });
    assert.ok(projectChart.includes('agree_plan -->|agreed changes| apply_plan'));
    await writeFile(join(starter, 'validate.ts'), [
      "import { validateProject } from '@obversa/builtin-workflows';",
      "import { settings } from './obversa.config.js';",
      "import workflow from './workflow.js';",
      "await validateProject(new URL('./workflow.ts', import.meta.url), settings, workflow);",
    ].join('\n'));
    for (const entry of ['validate.ts', 'run.ts']) {
      const attempt = spawnSync(process.execPath, ['--import', 'tsx', join(starter, entry)], {
        cwd: consumerDirectory, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, OBVERSA_GITHUB_REPO: '', GITHUB_TOKEN: '', LINEAR_API_KEY: '', OBVERSA_LINEAR_DELIVERED_STATE_ID: '', TYPESAFE_API_KEY: '' },
      });
      assert.ifError(attempt.error);
      assert.equal(attempt.status, 1, entry + ' must stop before starting a sample project');
      const message = attempt.stdout + attempt.stderr;
      for (const label of ['acceptance.cjs', 'PROJECT-ID', 'REQUIRED-CHECK-NAME', 'App ID', 'OBVERSA_GITHUB_REPO', 'GITHUB_TOKEN', 'LINEAR_API_KEY', 'OBVERSA_LINEAR_DELIVERED_STATE_ID', 'TYPESAFE_API_KEY']) {
        assert.ok(message.includes(label), entry + ' omitted ' + label + ': ' + message);
      }
    }

    // Fill in the starter exactly as a consumer would. Keep its real connection module.
    const workflowPath = join(starter, 'workflow.ts');
    await writeFile(workflowPath, (await readFile(workflowPath, 'utf8')).replace('PROJECT-ID', 'fixture-project'));
    const configPath = join(starter, 'obversa.config.ts');
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('REQUIRED-CHECK-NAME', 'ci').replace('appId: 0', 'appId: 123'));
    await writeFile(join(starter, 'acceptance.cjs'), "require('node:assert/strict').ok(require('node:fs').existsSync('package.json'));");
    const bin = join(directory, 'starter-tools');
    await mkdir(bin);
    for (const [name, invocation] of [['claude', 'auth status'], ['codex', 'login status']]) {
      await writeFile(join(bin, name), '#!/bin/sh\n[ "$*" = "' + invocation + '" ]\n', { mode: 0o755 });
    }
    await writeFile(join(bin, 'curate'), '#!/bin/sh\n[ "$1" = "--sources" ] && [ -f "$2" ] && [ "$3" = "--check" ]\n', { mode: 0o755 });
    const offline = join(directory, 'linear-empty.mjs');
    await writeFile(offline, [
      "import assert from 'node:assert/strict';",
      "globalThis.fetch = async (url, init) => {",
      "  assert.equal(String(url), 'https://api.linear.app/graphql');",
      "  assert.equal(init.headers.Authorization, 'fixture-linear');",
      "  assert.equal(JSON.parse(init.body).variables.project, 'fixture-project');",
      "  console.log('Polled the configured Linear project');",
      "  return Response.json({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } });",
      "};",
    ].join('\n'));
    const startup = run(process.execPath, ['--import', offline, '--import', 'tsx', join(starter, 'run.ts')], {
      cwd: starterRepo, timeout: 30_000,
      env: { PATH: bin + ':' + process.env.PATH, LINEAR_API_KEY: 'fixture-linear', GITHUB_TOKEN: 'fixture-github',
        OBVERSA_GITHUB_REPO: 'fixture/project', OBVERSA_LINEAR_DELIVERED_STATE_ID: 'fixture-done', TYPESAFE_API_KEY: 'fixture-curate' },
    });
    assert.ok(startup.includes('Polled the configured Linear project'), startup);

    run('git', ['init', '--quiet', gitRepository]);
    const output = run(process.execPath, ['dist/consumer.js'], {
      cwd: consumerDirectory,
      env: { CONSUMER_GIT_REPOSITORY: gitRepository },
    }).trim();
    const report = JSON.parse(output.split(/\r?\n/).at(-1));
    assert.deepEqual(JSON.parse(run(process.execPath, ['dist/human-feedback.proof.js'], { cwd: consumerDirectory })), {
      status: 'pass', drafts: 3, feedbackRounds: 2, explicitApproval: true,
    });
    assert.deepEqual(JSON.parse(run(process.execPath, ['dist/engine-mastra.proof.js'], { cwd: consumerDirectory })), {
      status: 'pass', writerRuns: 2, readerRuns: 2, kickbacks: 1,
      decisionReasons: ['the decision acts on 2 of 2 findings', 'the decision chose holds'], stop: 'the decision chose holds', mode: 'compiled-from-dist',
    });
    assert.deepEqual(JSON.parse(run(process.execPath, ['dist/engine-openai-agents.proof.js'], { cwd: consumerDirectory })), {
      status: 'pass', writerRuns: 2, readerRuns: 2, kickbacks: 1,
      decisionReasons: ['the decision acts on 2 of 2 findings', 'the decision chose holds'], stop: 'the decision chose holds', mode: 'compiled-from-dist',
    });
    const productionLine = JSON.parse(
      run(process.execPath, ['dist/offline-review.js'], { cwd: consumerDirectory }),
    );
    const directProductionLine = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'offline-review.ts'], { cwd: consumerDirectory }),
    );
    const compiledDescribedTeam = JSON.parse(
      run(process.execPath, ['dist/described-team.js'], { cwd: consumerDirectory }),
    );
    const directDescribedTeam = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'described-team.ts'], { cwd: consumerDirectory }),
    );
    const forgeHelper = JSON.parse(
      run(process.execPath, ['dist/forge-helper.js'], { cwd: consumerDirectory }),
    );
    const directForgeHelper = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'forge-helper.ts'], { cwd: consumerDirectory }),
    );
    const compiledRunChild = run(process.execPath, ['dist/run-child.js'], {
      cwd: consumerDirectory,
    }).trim();
    const directRunChild = run('pnpm', ['exec', 'tsx', 'run-child.ts'], {
      cwd: consumerDirectory,
    }).trim();
    assert.deepEqual(JSON.parse(run(process.execPath, ['dist/obligation-proof.proof.js'], { cwd: consumerDirectory })), { status: 'pass', executedCases: 1 });
    const compiledTeamPair = JSON.parse(
      run(process.execPath, ['dist/teams/writer-reviewer-pair.proof.js'], { cwd: consumerDirectory }),
    );
    const directTeamPair = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'teams/writer-reviewer-pair.proof.ts'], { cwd: consumerDirectory }),
    );
    const compiledTeamPanel = JSON.parse(
      run(process.execPath, ['dist/teams/threshold-panel.proof.js'], { cwd: consumerDirectory }),
    );
    const directTeamPanel = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'teams/threshold-panel.proof.ts'], { cwd: consumerDirectory }),
    );
    const compiledTeamFeature = JSON.parse(
      run(process.execPath, ['dist/teams/feature-delivery.proof.js'], { cwd: consumerDirectory }),
    );
    const directTeamFeature = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'teams/feature-delivery.proof.ts'], { cwd: consumerDirectory }),
    );
    const compiledTournament = JSON.parse(
      run(process.execPath, ['dist/tournament.js'], { cwd: consumerDirectory }),
    );
    const directTournament = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'tournament.ts'], { cwd: consumerDirectory }),
    );
    assert.equal(compiledRunChild, 'ready');
    assert.equal(directRunChild, 'ready');
    // The two runs must agree on everything except how they ran: the compiled
    // proof runs the compiled example from dist, the direct proof runs the
    // example source through tsx with the consumer's own tsconfig. Each side's
    // mode is asserted on its own below.
    const withoutMode = ({ mode, ...report }) => report;
    assert.deepEqual(withoutMode(compiledTeamPair), withoutMode(directTeamPair));
    assert.deepEqual(withoutMode(compiledTeamPanel), withoutMode(directTeamPanel));
    assert.deepEqual(withoutMode(compiledTeamFeature), withoutMode(directTeamFeature));
    assert.equal(compiledTeamPair.status, 'pass');
    assert.equal(compiledTeamPair.testCommandsRun, 2);
    assert.equal(compiledTeamPair.reviewerKickbacks, 1);
    assert.deepEqual(compiledTeamPair.modelFamilies, ['claude', 'gpt']);
    assert.equal(compiledTeamPanel.status, 'pass');
    assert.equal(compiledTeamPanel.testCommandsRun, 2);
    assert.equal(compiledTeamPanel.threshold, '1 of 2');
    assert.deepEqual(compiledTeamPanel.reviewerCalls, [1, 1]);
    assert.equal(compiledTeamFeature.status, 'pass');
    assert.equal(compiledTeamFeature.builds, 4);
    assert.equal(compiledTeamFeature.checkBacks, 1);
    assert.equal(compiledTeamFeature.reviewBacks, 2);
    assert.deepEqual(compiledTeamFeature.goalChecks, ['unmet', 'met', 'met']);
    assert.deepEqual(compiledTeamFeature.synthesis, ['kept', 'disputed']);
    assert.deepEqual(compiledTeamFeature.decision, ['act', 'hold']);
    assert.deepEqual(compiledTeamFeature.backlog, ['001-triple.md pass', '002-double.md pass']);
    // The compiled mode is the one that proves the package: a repo-mode green
    // must never stand in for it.
    assert.equal(compiledTeamPair.mode, 'compiled-from-dist');
    assert.equal(compiledTeamPanel.mode, 'compiled-from-dist');
    assert.equal(compiledTeamFeature.mode, 'compiled-from-dist');
    // The direct run proves the source proof works outside the repository: no
    // repo tsconfig exists here, so tsx must have read the consumer's own.
    assert.equal(directTeamPair.mode, 'consumer-tsx');
    assert.equal(directTeamPanel.mode, 'consumer-tsx');
    assert.equal(directTeamFeature.mode, 'consumer-tsx');
    assert.deepEqual(compiledTournament, directTournament);
    assert.equal(compiledTournament.status, 'pass');
    assert.equal(compiledTournament.candidates, 3);
    assert.equal(compiledTournament.winnerLanded, true);
    assert.deepEqual(compiledTournament.candidateBranches, []);
    assert.equal(compiledTournament.temporaryDirectoryRemoved, true);
    // The proof is a host: it runs the example as a child with stand-in
    // engines and reads what a person can see, so a mutation goes into the
    // stand-in script, and a run that must not ship ends with the child
    // printing a failed outcome and the proof refusing it on stderr. The
    // person's no-vote cannot be given from outside the process until F42
    // lands; until then the control is a panel that never accepts.
    const featureDenySource = featureProofSource
      .replace(
        "{ writes: { 'reviews/correctness-second.json': '{\"status\":\"pass\"}\\n' }, reply: pass('correctness accepted the repaired files') }",
        "{ writes: { 'reviews/correctness-second.json': '{\"status\":\"revise\"}\\n' }, reply: revise('correctness still finds one missing criterion', 'the source still does not stop when the caller aborts') }",
      )
      .replace(
        "{ writes: { 'reviews/tests-second.json': '{\"status\":\"pass\"}\\n' }, reply: pass('tests accepted the repaired files') }",
        "{ writes: { 'reviews/tests-second.json': '{\"status\":\"revise\"}\\n' }, reply: revise('tests still find one missing criterion', 'the tests still do not cover an aborted caller') }",
      );
    assert.notEqual(featureDenySource, featureProofSource, 'The never-accepts mutation must change the proof source.');
    await writeFile(
      join(consumerDirectory, 'feature-delivery.deny.ts'),
      featureDenySource,
    );
    const denyRun = spawnSync('pnpm', ['exec', 'tsx', 'feature-delivery.deny.ts'], {
      cwd: consumerDirectory,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(denyRun.status, 1, denyRun.stdout + denyRun.stderr);
    assert.match(denyRun.stderr, /"status": "fail"/, 'a panel that never accepts must not reach the person gate');

    const featureRedSource = featureProofSource.replace(
      "{ writes: { 'src/retry.js': REPAIRED_SOURCE, 'test/retry.test.js': REPAIRED_TESTS }, reply: pass('repaired the abort criterion') }",
      "{ writes: { 'src/retry.js': DRAFT_SOURCE, 'test/retry.test.js': REPAIRED_TESTS }, reply: pass('repaired the abort criterion') }",
    );
    assert.notEqual(featureRedSource, featureProofSource, 'The repair mutation must change the proof source.');
    await writeFile(
      join(consumerDirectory, 'feature-delivery.red.ts'),
      featureRedSource,
    );
    const redRun = spawnSync('pnpm', ['exec', 'tsx', 'feature-delivery.red.ts'], {
      cwd: consumerDirectory,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
      killSignal: 'SIGKILL',
    });
    assert.equal(redRun.status, 1, redRun.stdout + redRun.stderr);
    assert.match(redRun.stderr, /"status": "fail"/, `an unrepaired line must not pass\n${(redRun.stdout + redRun.stderr).slice(-8000)}`);

    const compiledGraph = JSON.parse(
      run(process.execPath, ['dist/custom-graph.js'], { cwd: consumerDirectory }),
    );
    const compiledSearchMarkdown = JSON.parse(
      run(process.execPath, ['dist/memory-markdown.js'], { cwd: consumerDirectory }),
    );
    const directSearchMarkdown = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'memory-markdown.ts'], { cwd: consumerDirectory }),
    );
    const directGraph = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'custom-graph.ts'], { cwd: consumerDirectory }),
    );
    const compiledPipeline = JSON.parse(
      run(process.execPath, ['dist/pipeline.js'], { cwd: consumerDirectory }),
    );
    const directPipeline = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'pipeline.ts'], { cwd: consumerDirectory }),
    );
    const compiledTeamConversation = run(process.execPath, ['dist/team-conversation.js'], { cwd: consumerDirectory, timeout: 30_000 });
    const directTeamConversation = run(process.execPath, ['--import', 'tsx', 'team-conversation.ts'], { cwd: consumerDirectory, timeout: 30_000 });
    checkedTeamConversationPage(teamConversationDocument, teamConversationSource, compiledTeamConversation);
    checkedTeamConversationPage(teamConversationDocument, teamConversationSource, directTeamConversation);
    const compiledReviewLoop = JSON.parse(
      run(process.execPath, ['dist/review-loop.js'], { cwd: consumerDirectory }),
    );
    const directReviewLoop = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'review-loop.ts'], { cwd: consumerDirectory }),
    );
    const compiledCallbackGate = JSON.parse(
      run(process.execPath, ['dist/callback-gate.js'], { cwd: consumerDirectory }),
    );
    const directCallbackGate = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'callback-gate.ts'], { cwd: consumerDirectory }),
    );
    const compiledProofBoundApproval = JSON.parse(
      run(process.execPath, ['dist/proof-bound-approval.js'], { cwd: consumerDirectory }),
    );
    const directProofBoundApproval = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'proof-bound-approval.ts'], { cwd: consumerDirectory }),
    );
    const compiledStorage = JSON.parse(
      run(process.execPath, ['dist/durable-storage.js'], { cwd: consumerDirectory }),
    );
    const compiledProofCache = JSON.parse(
      run(process.execPath, ['dist/proof-cache.js'], { cwd: consumerDirectory }),
    );
    const directProofCache = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'proof-cache.ts'], { cwd: consumerDirectory }),
    );
    const compiledSafeChange = JSON.parse(
      run(process.execPath, ['dist/safe-change.js'], { cwd: consumerDirectory }),
    );
    const directSafeChange = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'safe-change.ts'], { cwd: consumerDirectory }),
    );
    const directStorage = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'durable-storage.ts'], { cwd: consumerDirectory }),
    );
    const compiledAttemptOutput = run(process.execPath, ['--input-type=module', '--eval',
      "const { writeFileSync } = await import('node:fs'); const { attemptReport } = await import('./dist/safe-node-attempt.js'); writeFileSync('compiled-attempt-report.json', JSON.stringify(attemptReport));",
    ], { cwd: consumerDirectory });
    const compiledAttempt = checkedAttemptOutput(
      compiledAttemptOutput,
      JSON.parse(await readFile(join(consumerDirectory, 'compiled-attempt-report.json'), 'utf8')),
    );
    const directAttemptOutput = run('pnpm', ['exec', 'tsx', '--input-type=module', '--eval',
      "const { writeFileSync } = await import('node:fs'); const { attemptReport } = await import('./safe-node-attempt.ts'); writeFileSync('direct-attempt-report.json', JSON.stringify(attemptReport));",
    ], { cwd: consumerDirectory });
    const directAttempt = checkedAttemptOutput(
      directAttemptOutput,
      JSON.parse(await readFile(join(consumerDirectory, 'direct-attempt-report.json'), 'utf8')),
    );
    const compiledTurnTaking = JSON.parse(
      run(process.execPath, ['dist/turn-taking.js'], { cwd: consumerDirectory }),
    );
    const directTurnTaking = JSON.parse(
      run('pnpm', ['exec', 'tsx', 'turn-taking.ts'], { cwd: consumerDirectory }),
    );
    const compiledWorkspace = JSON.parse(run(process.execPath, ['dist/workspace.js'], { cwd: consumerDirectory }));
    const directWorkspace = JSON.parse(run('pnpm', ['exec', 'tsx', 'workspace.ts'], { cwd: consumerDirectory }));
    for (const command of [
      [process.execPath, ['dist/supervised-run.js']],
      ['pnpm', ['exec', 'tsx', 'supervised-run.ts']],
    ]) {
      const runner = JSON.parse(run(command[0], command[1], { cwd: consumerDirectory }));
      assert.deepEqual(runner, {
        phase: 'completed',
        cleanupCapability: process.platform === 'linux' ? 'inherited-owner' : 'observed-processes',
        results: [
          { nodeId: 'draft', position: 'dag/draft/1', result: { node: 'draft', message: 'An offline supervised run.' } },
          { nodeId: 'review', position: 'dag/review/1', result: { node: 'review', message: 'An offline supervised run.' } },
        ],
        temporaryDirectoryRemoved: true,
      });
    }
    const compiledPreflightExecutor = JSON.parse(run(process.execPath,
      ['dist/preflight-executor.js'], { cwd: consumerDirectory, timeout: 60_000 }));
    const directPreflightExecutor = JSON.parse(run('pnpm',
      ['exec', 'tsx', 'preflight-executor.ts'], { cwd: consumerDirectory, timeout: 60_000 }));
    const compiledPreflightRunner = JSON.parse(run(process.execPath,
      ['dist/preflight-supervised-run.js'], { cwd: consumerDirectory, timeout: 60_000 }));
    const directPreflightRunner = JSON.parse(run('pnpm',
      ['exec', 'tsx', 'preflight-supervised-run.ts'], { cwd: consumerDirectory, timeout: 60_000 }));
    assert.deepEqual(compiledPreflightExecutor, expectedPreflightExecutorReport);
    assert.deepEqual(directPreflightExecutor, expectedPreflightExecutorReport);
    assert.deepEqual(compiledPreflightRunner, expectedPreflightRunnerReport);
    assert.deepEqual(directPreflightRunner, expectedPreflightRunnerReport);
    assert.deepEqual(compiledTurnTaking, expectedTurnTakingReport);
    assert.deepEqual(directTurnTaking, expectedTurnTakingReport);
    for (const report of [compiledWorkspace, directWorkspace]) {
      assert.deepEqual(Object.keys(report).sort(), ['anchor', 'branch', 'revision']);
      assert.match(report.revision, /^[0-9a-f]{40}$/);
      assert.match(report.anchor, /^[0-9a-f]{64}$/);
      assert.equal(report.branch, 'refs/heads/obversa/example-child');
    }
    assert.deepEqual(compiledGraph, expectedGraphReport);
    assert.deepEqual(directGraph, expectedGraphReport);
    assert.deepEqual(compiledSearchMarkdown, expectedSearchMarkdownReport);
    assert.deepEqual(directSearchMarkdown, expectedSearchMarkdownReport);
    assert.deepEqual(compiledDescribedTeam, expectedDescribedTeamReport);
    assert.deepEqual(directDescribedTeam, expectedDescribedTeamReport);
    assert.deepEqual(compiledPipeline, expectedPipelineReport);
    assert.deepEqual(directPipeline, expectedPipelineReport);
    assert.deepEqual(compiledReviewLoop, expectedReviewLoopReport);
    assert.deepEqual(directReviewLoop, expectedReviewLoopReport);
    const reviewLoopReport = reviewLoopDocument.match(/```json Output\r?\n([\s\S]*?)```/);
    assert.ok(reviewLoopReport, 'The review-loop page must include its JSON report');
    assert.deepEqual(
      JSON.parse(reviewLoopReport[1]),
      compiledReviewLoop,
      'The review-loop page does not match its runnable output',
    );
    assert.deepEqual(compiledCallbackGate, expectedCallbackGateReport);
    assert.deepEqual(directCallbackGate, expectedCallbackGateReport);
    assert.deepEqual(compiledProofBoundApproval, expectedProofBoundApprovalReport);
    assert.deepEqual(directProofBoundApproval, expectedProofBoundApprovalReport);
    assert.deepEqual(compiledProofCache, expectedProofCacheReport);
    assert.deepEqual(directProofCache, expectedProofCacheReport);
    const safeChangePageReport = safeChangeDocument
      .match(/```json Output\r?\n([\s\S]*?)```/);
    assert.ok(safeChangePageReport, 'The safe-change page must include its JSON report');
    assert.deepEqual(compiledSafeChange, JSON.parse(safeChangePageReport[1]));
    assert.deepEqual(directSafeChange, compiledSafeChange);
    const proofCacheReport = proofAcceptanceDocument.split('## Share evidence')[1]
      ?.match(/```json Output\r?\n([\s\S]*?)```/);
    assert.ok(proofCacheReport, 'The proof page must include its cache report');
    assert.deepEqual(JSON.parse(proofCacheReport[1]), compiledProofCache);
    const forgePageReport = forgeDocument
      .match(/## Run it[\s\S]*?```json Output\r?\n([\s\S]*?)```/);
    assert.ok(forgePageReport, 'The forge helper page must include its JSON report');
    assert.deepEqual(forgeHelper, JSON.parse(forgePageReport[1]));
    assert.deepEqual(directForgeHelper, forgeHelper);
    assert.deepEqual(forgeHelper.verdicts, {
      unmergeable: 'RESULT: FAIL because the branch cannot merge',
      staleChecks: 'RESULT: FAIL because the checks are from an earlier revision',
      missingWorkflow: 'RESULT: FAIL because the expected workflow never ran on the head revision',
      failedCheck: 'RESULT: FAIL because the tests check finished as failure',
    });
    assert.equal(forgeHelper.ship.verdict, 'RESULT: PASS');
    assert.equal(forgeHelper.ship.onePullRequest, true);
    assert.equal(forgeHelper.ship.merged, true);
    assert.equal(forgeHelper.ship.branchDeleted, true);
    assert.deepEqual(compiledStorage, expectedStorageReport);
    assert.deepEqual(directStorage, expectedStorageReport);
    assert.deepEqual(compiledAttempt, expectedAttemptReport);
    assert.deepEqual(directAttempt, expectedAttemptReport);
    if (
      report.runtime !== 'pass' ||
      report.memoryCases !== 17 ||
      report.simple !== true ||
      report.git !== true ||
      report.rdc?.selected !== 2 ||
      report.rdc?.rulesCoverage !== 'complete' ||
      productionLine.status !== 'pass' ||
      productionLine.attempts !== 2 ||
      productionLine.summary !== 'config is complete' ||
      directProductionLine.status !== 'pass' ||
      directProductionLine.attempts !== 2 ||
      directProductionLine.summary !== 'config is complete'
    ) {
      throw new Error(
        `Packed consumer returned an invalid report: ${JSON.stringify({ report, productionLine, directProductionLine, compiledTeamPair, compiledTeamPanel, compiledTeamFeature })}`,
      );
    }

    if (run('git', ['status', '--porcelain'], { cwd: gitRepository }).trim()) {
      throw new Error('The Git memory adapter changed the consumer worktree or index');
    }
    const refs = run('git', ['for-each-ref', '--format=%(refname)', 'refs/obversa/memory/v1'], {
      cwd: gitRepository,
    })
      .split(/\r?\n/)
      .filter(Boolean);
    if (refs.length !== 1) throw new Error(`Git memory created ${refs.length} private refs instead of one`);

    console.log(
      'Clean offline consumer passed with TypeScript 7 and 6, offline-review.ts, described-team.ts, safe-change.ts, the compiled feature-delivery.ts real-engine example, the three packed team examples, forge-helper.ts, the outside graph, the pipeline executor example, the review loop, the callback gate, proof-bound approval, the turn-taking executor example, durable storage, safe node attempts, the supervised runner, both preflight examples, 17 memory cases, both memory adapters, and an RDC pick over packed Markdown sources.',
    );

    if (process.env.OBVERSA_PACKED_BROWSER === '1') {
      run('pnpm', ['add', '--offline', '--ignore-scripts', '--save-dev', '--save-exact', 'playwright-core@1.56.1'], { cwd: consumerDirectory });
      const report = JSON.parse(run(process.execPath, ['dist/browser-verification.js'], {
        cwd: consumerDirectory, env: { OBVERSA_BROWSER_REQUIRED: '1' },
      }));
      assert.equal(report.status, 'verified');
      console.log('The packed browser example verified the changed screen in Chromium.');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
