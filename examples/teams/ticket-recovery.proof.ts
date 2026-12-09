import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EngineError } from '@obversa/api';
import type { ProjectBindings, ProjectSettings } from '@obversa/builtin-workflows';
import { projectHost } from './ticket-project-host.js';
import { proofDecisionSeat, proofSeat, verificationReply } from './ticket-proof-seat.js';

const ticket = { id: 'DEMO-1', brief: 'Write a program that returns 42.' };
const file = fileURLToPath(import.meta.url);

export default function bind(settings: ProjectSettings): ProjectBindings {
  const root = process.env.OBVERSA_RECOVERY_ROOT!;
  const mode = process.env.OBVERSA_RECOVERY_MODE;
  const record = (event: string) => appendFile(join(root, 'calls.txt'), event + '\n');
  const delivered = join(root, 'delivered');
  const host = projectHost(join(root, 'intake.git'), 'main', settings.records, settings.worktrees, settings);
  return {
    engines: {
      'jev-api': model => proofDecisionSeat(model),
      'claude-cli': model => proofSeat(model, async (request, call) => {
        if (request.workspaceMode === 'read') {
          assert.doesNotMatch(request.prompt, /Output written/);
          if (request.prompt.startsWith('# Combine one review')) {
            return JSON.stringify({ items: [{
              sources: ['F1'], check: 'quality', title: 'Use a descriptive name for the result.',
              path: 'output.cjs', startLine: 1, endLine: 1, issue: 'Use a descriptive name for the result.',
              evidence: 'The literal is repeated without a name.', fix: 'Name the expected program output.', contradicts: [],
            }] });
          }
          return verificationReply('send_back', 'output.cjs:1-1', 'The fixture exports a bare value.');
        }
        await record('build');
        const value = mode === 'edit-check' ? 43 : 42;
        await writeFile(join(request.cwd!, 'output.cjs'), 'module.exports = ' + value + '; // round ' + call + '\n');
        if (mode === 'builder-failed') throw new EngineError({ kind: 'transient', message: 'Offline fixture builder disconnected after writing' });
        if (mode === 'edit-check') {
          await writeFile(join(request.cwd!, 'output.test.cjs'), 'require("node:assert/strict").equal(require("./output.cjs"), 43);\n');
        }
        return 'Output written';
      }),
      'codex-cli': model => proofSeat(model, async (request) => {
        const role = /^# (Spec|Standards|Simplify) review/m.exec(request.prompt)?.[1];
        assert.ok(role);
        assert.match(request.prompt, /Builder report[\s\S]*Output written/);
        await record('review ' + role);
        if (role === 'Standards' && mode === 'limited') {
          throw new EngineError({ kind: 'rate-limit', message: 'Offline fixture reported HTTP 429' });
        }
        const shouldRevise = mode === 'revise' || (mode === 'revise-once' && request.prompt.includes('module.exports = 42; // round 1'));
        const findings = role === 'Standards' && shouldRevise ? [{
          check: 'quality', path: 'output.cjs', startLine: 1, endLine: 1,
          issue: 'Use a descriptive name for the result.',
          evidence: 'The literal is repeated without a name.',
          fix: 'Name the expected program output.',
        }] : [];
        return JSON.stringify({ findings, highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the valid output.'] });
      }),
    },
    tracker: {
      ready: () => existsSync(delivered) ? [] : [ticket],
      async markDelivered(id) { assert.equal(id, ticket.id); await writeFile(delivered, id); await record('delivered'); },
    },
    curate: { async recall() { return { rules: 'Preserve the tests.', log: '' }; } },
    host: {
      ...host,
      target: {
        ...host.target,
        landingRetrySafe: process.env.OBVERSA_RECOVERY_UNMARKED ? undefined : host.target.landingRetrySafe,
        async land(candidate, ctx) {
          await record('land');
          if (mode === 'kill-before') process.kill(process.pid, 'SIGKILL');
          const outcome = await host.target.land(candidate, ctx);
          if (mode === 'kill-after') {
            assert.equal(outcome.status, 'pass');
            process.kill(process.pid, 'SIGKILL');
          }
          return outcome;
        },
      },
    },
  };
}

export async function fixture<T>(test: (h: Awaited<ReturnType<typeof prepare>>) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), 'ticket-recovery-'));
  try { return await test(await prepare(root)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function prepare(root: string) {
  const repo = join(root, 'intake.git');
  const seed = join(root, 'seed');
  const workflow = join(root, 'workflow');
  const pkg = dirname(createRequire(import.meta.url).resolve('@obversa/builtin-workflows/package.json'));
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main', seed);
  await writeFile(join(seed, 'package.json'), JSON.stringify({
    scripts: { typecheck: 'node --check output.cjs', test: 'node --test output.test.cjs' },
  }));
  await writeFile(join(seed, 'output.test.cjs'), 'require("node:assert/strict").equal(require("./output.cjs"), 42);\n');
  git('-C', seed, 'add', '.');
  git('-C', seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Start');
  git('clone', '-q', '--bare', seed, repo);
  git('-C', repo, 'config', 'user.name', 'Test');
  git('-C', repo, 'config', 'user.email', 'test@example.invalid');
  git('-C', repo, 'config', 'commit.gpgsign', 'false');
  const head = () => git('-C', repo, 'rev-parse', 'main');
  const base = head();

  await cp(join(pkg, 'assets/ticket'), workflow, { recursive: true });
  const declaration = join(workflow, 'workflow.ts');
  await writeFile(declaration, (await readFile(declaration, 'utf8'))
    .replace('PROJECT-ID', '11111111-1111-4111-8111-111111111111'));
  await writeFile(join(workflow, 'acceptance.cjs'),
    'require("node:assert/strict").equal(require("./output.cjs"), 42, "The fixture exports 42.");\n');
  await writeFile(join(root, 'calls.txt'), '');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir');
  const settingsPath = join(workflow, 'obversa.config.ts');
  const settings = await readFile(settingsPath, 'utf8');
  assert.ok(settings.includes('bindings: githubLinearBindings(deployment)'));
  await writeFile(join(workflow, 'proof-bindings.ts'), 'export { default } from ' + JSON.stringify(import.meta.url) + ';\n');
  await writeFile(settingsPath, "import bindings from './proof-bindings.js';\n" + settings.replace('bindings: githubLinearBindings(deployment)', 'bindings'));
  const host = projectHost(repo, 'main', join(workflow, 'records'), join(workflow, 'worktrees'), { workerTimeoutMs: 30_000, tokenBudget: 100_000 });
  const inbox = () => host.inbox(ticket.id);
  const calls = async () => (await readFile(join(root, 'calls.txt'), 'utf8')).trim().split('\n').filter(Boolean);
  const events = async () => (await readFile((await inbox()).recordTo, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const start = (mode = '', unmarked = false, args: readonly string[] = []) => {
    const child = spawnSync(process.execPath, ['--import', 'tsx', join(workflow, 'run.ts'), ...args], {
      // Seven fixtures run at once; on a two-core machine one run can take over a minute.
      encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, OBVERSA_RECOVERY_ROOT: root, OBVERSA_RECOVERY_MODE: mode, OBVERSA_RECOVERY_UNMARKED: unmarked ? '1' : '' },
    });
    // A child that never exits is reported with what it printed, so the cause can be read from the failure.
    if (child.error) throw new Error(child.error.message + '\nmode: ' + (mode || 'resume') + '\nstdout: ' + (child.stdout ?? '').slice(-3000) + '\nstderr: ' + (child.stderr ?? '').slice(-3000), { cause: child.error });
    return { status: child.status, signal: child.signal, output: (child.stdout + child.stderr).trim() };
  };
  const approved = async () => {
    const { callbacks } = await inbox();
    const [request] = await callbacks.listPending();
    assert.ok(request?.input && typeof request.input === 'object' && 'commit' in request.input);
    const commit = request.input.commit;
    assert.ok(typeof commit === 'string' && request.decisionText.includes(commit));
    const claim = await callbacks.claim(request.requestId, 'proof operator');
    assert.ok(claim.ok);
    assert.ok((await callbacks.submit(request.requestId, claim.claimToken, 'proof operator', request.digest, { decision: 'approve' })).ok);
    return commit;
  };
  return {
    workflow, repo, base, head, inbox, calls, events, start, approved,
    landed: () => git('-C', repo, 'rev-list', '--count', base + '..main'),
    delivered: () => existsSync(join(root, 'delivered')),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  const outcomes = await Promise.allSettled([
    fixture(async h => {
      const file = join(h.workflow, 'workflow.ts');
      const source = await readFile(file, 'utf8');
      await writeFile(file, source.replace("name: 'build',", "name: 'build', max: 1,"));
      const stopped = h.start('revise');
      const calls = await h.calls();
      const limits = (await h.events()).filter(event => event.kind === 'dag:kickback' && event.accepted === false);
      assert.equal(limits.length, 1);
      assert.match(limits[0].note, /exhausted|limit/i);
      console.log(JSON.stringify({ scenario: 'build limit', stopped: stopped.output, note: limits[0].note }));
      assert.equal(stopped.status, 1);
      assert.equal(calls.filter(c => c === 'build').length, 1);
      assert.match(stopped.output, /(?:limit|budget|ran out).*(?:1|rounds)|(?:1|rounds).*(?:exhausted|limit)/i);
      assert.equal(h.head(), h.base);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 0);
      const resumed = h.start('revise');
      assert.equal(resumed.status, 1, resumed.output);
      assert.equal((await h.calls()).filter(call => call === 'build').length, 1);
      assert.equal(h.head(), h.base);
    }),
    fixture(async h => {
      const failed = h.start('builder-failed');
      assert.equal(failed.status, 1, failed.output);
      assert.match(JSON.stringify(await h.events()), /builder disconnected/);
      assert.equal(h.head(), h.base);
      assert.deepEqual(await h.calls(), ['build']);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 0);
      const resumed = h.start();
      const calls = await h.calls();
      console.log(JSON.stringify({ scenario: 'builder failure', failed: failed.status, resumed: resumed.status, calls }));
      assert.equal(resumed.status, 75, resumed.output);
      assert.equal(h.head(), h.base);
      assert.deepEqual(calls, ['build', 'build', 'review Spec', 'review Standards', 'review Simplify']);
      assert.equal(h.delivered(), false);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 1);
    }),
    fixture(async h => {
      const limited = h.start('limited');
      assert.equal(limited.status, 1, limited.output);
      assert.match(JSON.stringify(await h.events()), /HTTP 429/);
      assert.match(limited.output, /DEMO-1.*build 1.*Standards.*429/);
      assert.match(limited.output, /Restart retries Standards and reuses Spec/);
      assert.equal(h.head(), h.base);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 0);
      const resumed = h.start();
      const calls = await h.calls();
      console.log(JSON.stringify({ scenario: 'reviewer HTTP 429', limited: limited.status, resumed: resumed.status, calls }));
      assert.equal(resumed.status, 75, resumed.output);
      assert.equal(h.head(), h.base);
      assert.deepEqual(calls, ['build', 'review Spec', 'review Standards', 'review Standards', 'review Simplify']);
      assert.match(resumed.output, /Spec · reused/);
      assert.doesNotMatch(resumed.output, /Spec · started/);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 1);
    }),
    fixture(async h => {
      // Exercise the check shipped in the 36-line workflow, without editing its declaration.
      const result = h.start('edit-check');
      assert.equal(h.head(), h.base);
      assert.equal(h.delivered(), false);
      const { callbacks, runId } = await h.inbox();
      const pending = await callbacks.listPending();
      assert.deepEqual(pending.map(request => request.gateId), ['continue ticket repairs'], result.output);
      assert.equal(result.status, 75, result.output);
      const changed = spawnSync(process.execPath, ['--test', 'output.test.cjs'], {
        cwd: join(h.workflow, 'worktrees', runId), encoding: 'utf8',
      });
      assert.equal(changed.status, 0, changed.stderr);
      assert.match(pending[0]!.decisionText, /The same check failed after two repairs/);
      assert.ok((await h.events()).some(event => event.kind === 'condition:result' &&
        event.label === './acceptance.cjs' && event.result.met === false));
      const operatorCheck = await readFile(join(h.workflow, 'acceptance.cjs'), 'utf8');
      const checked = spawnSync(process.execPath, ['--eval', operatorCheck], {
        cwd: join(h.workflow, 'worktrees', runId), encoding: 'utf8',
      });
      assert.equal(checked.status, 1);
      assert.match(checked.stderr, /The fixture exports 42/);
      console.log(JSON.stringify({ acceptance: 'The edited test passed for 43. The operator check required 42 and stopped approval.' }));
    }),
    ...(['kill-before', 'kill-after'] as const).map(mode => fixture(async h => {
      const requests = new Set<string>();
      for (let attempt = 0; attempt < 3; attempt++) {
        const wait = h.start();
        assert.equal(wait.status, 75, wait.output);
        const [pending, extra] = await (await h.inbox()).callbacks.listPending();
        assert.ok(pending);
        assert.equal(extra, undefined);
        assert.match(pending.decisionText, /Milestone commit: [0-9a-f]{40}/);
        assert.match(pending.decisionText, /Findings held for your decision:/);
        const diffUrl = /Reviewed diff: (file:\/\/[^\s]+)/.exec(pending.decisionText)?.[1];
        assert.ok(diffUrl, wait.output);
        assert.match(await readFile(new URL(diffUrl), 'utf8'), /module.exports = 42/);
        assert.equal(h.head(), h.base);
        requests.add(pending.requestId + ':' + pending.digest);
      }
      assert.equal(requests.size, 1);
      assert.deepEqual(await h.calls(), ['build', 'review Spec', 'review Standards', 'review Simplify']);
      const approved = await h.approved();
      const killed = h.start(mode);
      assert.equal(killed.signal, 'SIGKILL', killed.output);
      assert.equal(h.head(), mode === 'kill-before' ? h.base : approved);
      assert.equal(h.delivered(), false);
      const recovered = h.start();
      console.log(JSON.stringify({ scenario: mode, unattendedPauses: 3, recovered: recovered.status, summary: recovered.output }));
      assert.equal(recovered.status, 0, recovered.output);
      assert.equal(h.head(), approved);
      assert.equal(h.landed(), '1');
      assert.equal(h.delivered(), true);
      assert.equal((await (await h.inbox()).callbacks.listPending()).length, 0);
      assert.equal(h.start().status, 0);
      assert.equal(h.head(), approved);
      assert.deepEqual(await h.calls(), ['build', 'review Spec', 'review Standards', 'review Simplify', 'land', 'land', 'delivered']);
    })),
    fixture(async h => {
      const reviewed = h.start('revise-once', true);
      assert.equal(reviewed.status, 75, reviewed.output);
      assert.equal((await h.calls()).filter(call => call === 'build').length, 2);
      await h.approved();
      assert.equal(h.start('kill-before', true).signal, 'SIGKILL');
      const waiting = h.start('', true);
      assert.equal(waiting.status, 75, waiting.output);
      assert.match(waiting.output, /Did stage "land" finish/);
      const unanswered = h.start('', true);
      assert.equal(unanswered.status, 75, unanswered.output);
      assert.match(unanswered.output, /Did stage "land" finish/);
      assert.doesNotMatch(unanswered.output, / · (started|reused|paused)$/m);
      const [pending, extra] = await (await h.inbox()).callbacks.listPending();
      assert.match(pending?.decisionText ?? '', /Did stage "land" finish/);
      assert.equal(extra, undefined);
      assert.equal(h.head(), h.base);
      assert.equal(h.delivered(), false);
      assert.deepEqual((await h.calls()).filter(call => call === 'land'), ['land']);
      console.log(JSON.stringify({ scenario: 'unmarked landing', recovered: waiting.status, waitingFor: 'reconciliation' }));
    }),
  ]);
  for (const outcome of outcomes) if (outcome.status === 'rejected') console.error(outcome.reason);
  if (outcomes.some(outcome => outcome.status === 'rejected')) process.exitCode = 1;
}
