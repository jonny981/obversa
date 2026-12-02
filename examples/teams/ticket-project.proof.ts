import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectHost } from './ticket-project-host.js';

await demonstrateProject();

async function demonstrateProject() {
  const root = await mkdtemp(join(tmpdir(), 'obversa-ticket-project-'));
  try {
    const pkg = dirname(createRequire(import.meta.url).resolve('@obversa/builtin-workflows/package.json'));
    const workflow = join(root, "operator's workflow");
    await cp(join(pkg, 'assets/ticket'), workflow, { recursive: true });
    const declaration = join(workflow, 'workflow.ts');
    await writeFile(declaration, (await readFile(declaration, 'utf8'))
      .replace('PROJECT-ID', '11111111-1111-4111-8111-111111111111'));
    await writeFile(join(workflow, 'acceptance.cjs'), [
      'const assert = require("node:assert/strict");',
      'const content = require("node:fs").readFileSync("output.ts", "utf8");',
      'assert.match(content, /^export const output: string = "(one|two)";$/m);',
    ].join('\n'));
    await writeFile(join(root, 'package.json'), '{"type":"module"}');
    await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'dir');

    const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    const seed = join(root, 'seed');
    await mkdir(seed);
    git('init', '-q', '--initial-branch=main', seed);
    await writeFile(join(seed, 'package.json'), JSON.stringify({
      scripts: { typecheck: 'tsc --noEmit --skipLibCheck --target es2022 output.ts', test: 'node --test output.test.cjs' },
    }));
    await writeFile(join(seed, 'output.test.cjs'), [
      'const assert = require("node:assert/strict");',
      'const fs = require("node:fs");',
      'assert.match(fs.readFileSync("output.ts", "utf8"), /export const output: string = "(one|two)"/);',
    ].join('\n'));
    git('-C', seed, 'add', '.');
    git('-C', seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Test project');
    const repo = join(root, 'intake.git');
    git('clone', '-q', '--bare', seed, repo);
    git('-C', repo, 'config', 'user.name', 'Test');
    git('-C', repo, 'config', 'user.email', 'test@example.invalid');
    git('-C', repo, 'config', 'commit.gpgsign', 'false');
    const base = git('-C', repo, 'rev-parse', 'main');
    const host = projectHost(repo, 'main', resolve(workflow, 'records'), resolve(workflow, 'worktrees'),
      { workerTimeoutMs: 30_000, tokenBudget: 100_000 });

    // Configure the copied starter exactly as a user would for their tracker, Curate and PR host.
    const bindingUrl = new URL('./ticket-project-bindings.proof.ts', import.meta.url).href;
    await writeFile(join(workflow, 'proof-bindings.ts'), 'export { default } from ' + JSON.stringify(bindingUrl) + ';\n');
    const configFile = join(workflow, 'obversa.config.ts');
    const config = await readFile(configFile, 'utf8');
    assert.ok(config.includes('bindings: githubLinearBindings(deployment)'));
    assert.ok(config.includes('REQUIRED-CHECK-NAME'));
    await writeFile(configFile, config.replace('REQUIRED-CHECK-NAME', 'test-and-typecheck'));
    const setup = spawnSync(process.execPath, ['--import', 'tsx', join(workflow, 'run.ts')], { encoding: 'utf8' });
    assert.equal(setup.status, 1);
    const setupOutput = setup.stdout + setup.stderr;
    assert.match(setupOutput, /replace the sample GitHub App ID 0/);
    assert.doesNotMatch(setupOutput, /replace REQUIRED-CHECK-NAME/);
    await writeFile(configFile, "import bindings from './proof-bindings.js';\n" + config.replace('bindings: githubLinearBindings(deployment)', 'bindings'));
    const start = (expected: number, trackerOffline = false) => {
      const proc = spawnSync(process.execPath, ['--import', 'tsx', join(workflow, 'run.ts')], {
        encoding: 'utf8', env: { ...process.env, OBVERSA_TICKET_PROOF_ROOT: root,
          OBVERSA_TICKET_PROOF_TRACKER_OFFLINE: trackerOffline ? '1' : '' },
      });
      assert.equal(proc.status, expected, proc.stdout + proc.stderr);
      if (trackerOffline) assert.match(proc.stdout + proc.stderr, /tracker offline/);
      return proc.stdout;
    };
    const answer = async (ticket: string, output: string) => {
      const { callbacks } = await host.inbox(ticket);
      const [pending] = await callbacks.listPending();
      assert.ok(pending?.input && typeof pending.input === 'object' && 'commit' in pending.input);
      const approved = pending.input.commit;
      assert.ok(typeof approved === 'string' && pending.decisionText.includes(approved));
      assert.ok(output.split('\n').some(line => line.includes('To discuss this issue') && line.includes(pending.requestId)));
      const claim = await callbacks.claim(pending.requestId, 'offline outcome proof');
      assert.ok(claim.ok);
      assert.ok((await callbacks.submit(pending.requestId, claim.claimToken, 'offline outcome proof', pending.digest, { decision: 'approve' })).ok);
      return approved;
    };
    const first = start(75);
    assert.equal(git('-C', repo, 'rev-parse', 'main'), base);
    const approvedOne = await answer('one', first);
    assert.equal(git('-C', repo, 'rev-parse', 'main'), base);
    start(1, true);
    assert.equal(git('-C', repo, 'rev-parse', 'main'), approvedOne);
    assert.equal(git('-C', repo, 'rev-list', '--count', base + '..main'), '1');
    const second = start(75);
    const approvedTwo = await answer('two', second);
    start(0);
    assert.equal(git('-C', repo, 'rev-parse', 'main'), approvedTwo);
    const calls = (await readFile(join(root, 'calls.txt'), 'utf8')).trimEnd().split('\n');
    assert.deepEqual(calls.filter(s => s.startsWith('build')), ['build one', 'build two']);
    assert.deepEqual(calls.filter(s => s.startsWith('memory')), ['memory Write output for one', 'memory Write output for two']);
    assert.deepEqual(calls.filter(s => s.startsWith('review')), Array(2).fill(['review Spec', 'review Standards', 'review Simplify']).flat());
    assert.deepEqual(calls.filter(s => s.startsWith('delivered')), ['delivered one', 'delivered one', 'delivered two']);
    assert.match(git('-C', repo, 'show', 'main:output.ts'), /"two"/);
    assert.equal(git('-C', repo, 'rev-list', '--count', base + '..main'), '2');
    const { recordTo } = await host.inbox('one');
    assert.ok((await readFile(recordTo, 'utf8')).includes('acceptance.cjs'));
    console.log(JSON.stringify({ status: 'pass', tickets: 2, builds: 2, independentReviews: 6, startupSampleAppIdRejected: true, ticketRunProcesses: 4 }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
