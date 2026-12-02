import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ProjectBindings, ProjectSettings } from '@obversa/builtin-workflows';
import { projectHost } from './ticket-project-host.js';
import { proofDecisionSeat, proofSeat, verificationReply } from './ticket-proof-seat.js';
import { fixture } from './ticket-recovery.proof.js';

const tickets = [
  { id: 'DEMO-A', brief: 'Write alpha.cjs with the value 42.', path: 'alpha.cjs' },
  { id: 'DEMO-B', brief: 'Write bravo.cjs with the value 7.', path: 'bravo.cjs' },
  { id: 'DEMO-C', brief: 'Write charlie.cjs with the value 42.', path: 'charlie.cjs', blockedBy: ['DEMO-A'],
    blockers: [{ id: 'DEMO-A', state: 'started' }, { id: 'EXTERNAL', state: 'completed' }] },
];
const largeDiff = '// ' + 'context kept in the reviewer diff\n// '.repeat(1_050) + '\n';

export default function bind(settings: ProjectSettings): ProjectBindings {
  const root = process.env.OBVERSA_RECOVERY_ROOT;
  assert.ok(root);
  const record = (line: string) => appendFile(join(root, 'calls.txt'), line + '\n');
  const delivered = (id: string) => join(root, 'delivered-' + id);
  const host = projectHost(join(root, 'intake.git'), 'main', settings.records, settings.worktrees, settings);
  return {
    engines: {
      'jev-api': model => proofDecisionSeat(model, async (state, fields) => {
        if (fields.includes('readiness')) {
          assert.ok(state.ticket && state.blockers && state.deliveries);
          const { id } = state.ticket as { id: string };
          if (id === 'DEMO-C') {
            const blockers = state.blockers as { id: string; state: string }[];
            assert.deepEqual(blockers.map(({ id, state }) => [id, state]), [['DEMO-A', 'started'], ['EXTERNAL', 'completed']]);
          }
          await record('observed readiness ' + id);
        } else if (fields.includes('nextStep')) {
          assert.equal(state.readiness, 'start');
          assert.ok(state.review && state.checks);
          await record('observed review route');
        } else if (fields.includes('improving')) {
          assert.equal(typeof state.hasContradictions, 'boolean');
          assert.ok(state.history && state.review && state.budget);
          await record('observed repair progress');
        }
      }),
      'claude-cli': model => proofSeat(model, async request => {
        if (request.workspaceMode === 'read') {
          assert.doesNotMatch(request.prompt, /Builder report|Commit message for the checked tree|Wrote the requested export|Preserve the expected fixture result|Description of a different tree/i);
          if (request.prompt.startsWith('# Combine one review')) {
            const packet = /```json\n([\s\S]+?)\n```/u.exec(request.prompt)?.[1];
            assert.ok(packet);
            const findings = JSON.parse(packet);
            const alpha = request.prompt.includes(tickets[0]!.brief);
            await record('combined findings for ' + (alpha ? 'DEMO-A' : 'DEMO-B'));
            assert.deepEqual(findings.map(({ id }: { id: string }) => id), alpha ? ['F1', 'F2'] : ['F1', 'F2', 'F3']);
            const items = findings.slice(0, 2).map(({ id, ...finding }: { id: string; issue: string }, i: number) => ({
              ...finding, title: finding.issue, sources: !alpha && i === 1 ? [id, 'F3'] : [id],
              contradicts: alpha ? [i === 0 ? 'F2' : 'F1'] : [],
            }));
            return JSON.stringify({ items });
          }
          assert.match(request.prompt, /^# Check one item of a combined review/);
          const item = /## The item\s+([\s\S]+?)\n## The change/u.exec(request.prompt)?.[1];
          assert.ok(item);
          const itemPacket = /```json\n([\s\S]+?)\n```/u.exec(item)?.[1];
          assert.ok(itemPacket);
          const { title } = JSON.parse(itemPacket);
          const otherItems = /## The rest of this review\s+([\s\S]+?)\n## The item/u.exec(request.prompt)?.[1];
          assert.ok(otherItems);
          if (item.includes('Name the exported result.')) assert.match(otherItems, /Add a manual example to the fixture/);
          if (title === 'The fixture exports the wrong value.') {
            await record('refuted DEMO-A finding');
            return verificationReply('refuted', 'alpha.cjs:2-2', 'The checked module already exports 42.');
          }
          if (title === 'Keep 42 as the export.') {
            await record('noted DEMO-A finding');
            return verificationReply('note_for_later', 'alpha.cjs:2-2', 'Extra guidance for maintainers belongs in a separate ticket.');
          }
          if (title === 'Add a manual example to the fixture.') {
            await record('noted DEMO-B finding');
            return verificationReply('note_for_later', 'bravo.cjs:1-1', 'A manual example belongs in a separate ticket.');
          }
          assert.match(item, /Name the exported result/);
          await record('sent back merged DEMO-B item');
          const line = largeDiff.split('\n').length;
          return verificationReply('send_back', 'bravo.cjs:' + line + '-' + line, 'The module exports an unnamed literal.');
        }
        const ticket = tickets.find(item => request.prompt.includes(item.brief));
        assert.ok(ticket);
        if (request.prompt.includes('Name the result value.')) {
          assert.doesNotMatch(request.prompt, /Add a manual example to the fixture/);
        }
        await record('build ' + ticket.id);
        const content = ticket.id === 'DEMO-B'
          ? largeDiff + (request.prompt.includes('Name the result value.') ? 'const value = 7; module.exports = value;\n' : 'module.exports = 7;\n')
          : '// Export the requested value.\nmodule.exports = 42;\n';
        await writeFile(join(request.cwd!, ticket.path), content);
        const git = (...args: string[]) => execFileSync('git', args, { cwd: request.cwd, encoding: 'utf8' }).trim();
        const parent = git('rev-parse', 'HEAD');
        const oldTree = git('rev-parse', 'HEAD^{tree}');
        const unrelated = git('commit-tree', oldTree, '-p', parent, '-m', 'Description of a different tree');
        git('add', '--', ticket.path);
        const tree = git('write-tree');
        const candidate = git('commit-tree', tree, '-p', parent, '-m', 'Describe ' + ticket.id,
          '-m', 'Preserve the expected fixture result for ' + ticket.id + '.');
        return 'Wrote the requested export for ' + ticket.id + '. Commits: ' + unrelated + ' ' + candidate;
      }),
      'codex-cli': model => proofSeat(model, async request => {
        const standards = request.prompt.startsWith('# Standards review');
        const ticket = tickets.find(item => request.prompt.includes(item.brief));
        assert.ok(ticket);
        assert.match(request.prompt, /Builder report/);
        assert.match(request.prompt, /Commit message for the checked tree/);
        assert.ok(request.prompt.includes('Wrote the requested export for ' + ticket.id));
        assert.ok(request.prompt.includes('Preserve the expected fixture result for ' + ticket.id));
        assert.doesNotMatch(request.prompt, /Description of a different tree/);
        if (request.prompt.includes(tickets[0]!.brief)) {
          if (request.prompt.startsWith('# Spec review')) {
            return JSON.stringify({ findings: [{ check: 'brief', path: 'alpha.cjs', startLine: 2, endLine: 2,
              requirement: tickets[0]!.brief, issue: 'The fixture exports the wrong value.',
              evidence: 'It supposedly differs from the brief.', fix: 'Replace the export with the requested value.' }] });
          }
          if (standards) {
            return JSON.stringify({ findings: [{ check: 'quality', path: 'alpha.cjs', startLine: 2, endLine: 2,
              issue: 'Keep 42 as the export.', evidence: 'Changing the value would break existing callers.',
              fix: 'Keep the value and document that it is stable.' }] });
          }
        }
        if (standards && request.prompt.includes(tickets[1]!.brief)) {
          assert.ok(Buffer.byteLength(request.prompt) > 32_000);
          await record('reviewed large DEMO-B diff');
          if (request.prompt.includes('+module.exports = 7;')) {
            const line = largeDiff.split('\n').length;
            const first = { check: 'quality', path: 'bravo.cjs', startLine: line, endLine: line,
              issue: 'Name the exported result.', evidence: 'The module exports a bare literal.', fix: 'Name the result value.' };
            return JSON.stringify({ findings: [{ ...first, startLine: 1, endLine: 1,
              issue: 'Add a manual example to the fixture.', evidence: 'The comment names no invocation.',
              fix: 'Document one invocation.' }, first, { ...first, issue: 'The result literal needs a name.' }] });
          }
        }
        return JSON.stringify({ findings: [], highConfidenceLines: 0, wins: [], defer: [], keep: ['Keep the required value.'] });
      }),
    },
    curate: { async recall() { return { rules: 'Keep each ticket in its own module.', log: '' }; } },
    tracker: {
      ready: () => tickets.filter(ticket => !existsSync(delivered(ticket.id))),
      async markDelivered(id) { await writeFile(delivered(id), id); await record('delivered ' + id); },
    },
    host: {
      ...host,
      async open(id) { await record('open ' + id); return host.open(id); },
    },
  };
}

function withObservedDecisions(source: string) {
  return "import { observedDecisions } from './optional-decisions.js';\n" + source
    .replace("  stop: { done: 'checkpoint', repair: 'repeat', stalled: 'session' },\n", '')
    .replace('  nodes: {', '  nodes: { ...observedDecisions,');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await fixture(async h => {
    await writeFile(join(h.workflow, 'proof-bindings.ts'), 'export { default } from ' + JSON.stringify(import.meta.url) + ';\n');
    const workflow = join(h.workflow, 'workflow.ts');
    const source = await readFile(workflow, 'utf8');
    const seedChecks = "commandSucceeds('pnpm', ['typecheck']), commandSucceeds('pnpm', ['test']),\n    ";
    assert.ok(source.includes(seedChecks));
    await writeFile(workflow, withObservedDecisions(source.replace(seedChecks, '')));
    // This check lives in the operator directory and is run from each worktree.
    await writeFile(join(h.workflow, 'acceptance.cjs'), [
      'const assert = require("node:assert/strict");',
      'const { existsSync } = require("node:fs");',
      'const modules = [["alpha.cjs", 42], ["bravo.cjs", 7], ["charlie.cjs", 42]];',
      'const available = modules.filter(([file]) => existsSync(file));',
      'assert.ok(available.length > 0);',
      'for (const [file, value] of available) assert.equal(require("./" + file), value);',
    ].join('\n'));
    const inbox = (id: string) => projectHost(h.repo, 'main', join(h.workflow, 'records'), join(h.workflow, 'worktrees'),
      { workerTimeoutMs: 30_000, tokenBudget: 100_000 }).inbox(id);

    const diagram = h.start('', false, ['diagram']);
    assert.equal(diagram.status, 0, diagram.output);
    assert.match(diagram.output, /^flowchart TD/);
    for (const label of ['observe', 'ticket eligibility', 'verified findings', 'repair stop rule']) {
      assert.ok(diagram.output.includes(label), diagram.output);
    }
    assert.match(diagram.output, /-->|-->/);
    const first = h.start();
    assert.equal(first.status, 75, first.output);
    assert.match(first.output, /Waiting for outcome review of DEMO-A/);
    assert.match(first.output, /Waiting for outcome review of DEMO-B/);
    assert.equal(h.head(), h.base);
    const a = await inbox('DEMO-A');
    const b = await inbox('DEMO-B');
    const routing = (await readFile(b.recordTo, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
      .find(event => event.kind === 'dag:node' && event.node === 'route-findings' && event.outcome?.data?.synthesis?.items?.length);
    assert.deepEqual(routing?.outcome.data.synthesis.items.map((item: { sources: string[] }) => item.sources),
      [['F1'], ['F2', 'F3']]);
    assert.deepEqual(routing?.outcome.data.verifications.map((check: { verdict: string; sources: string[] }) =>
      [check.verdict, check.sources]), [['note_for_later', ['F1']], ['send_back', ['F2', 'F3']]]);
    const alphaRouting = (await readFile(a.recordTo, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line))
      .find(event => event.kind === 'dag:node' && event.node === 'synthesise' && event.outcome?.data?.items?.length);
    assert.deepEqual(alphaRouting?.outcome.data.sources.map(({ id, reviewer }: { id: string; reviewer: string }) =>
      [id, reviewer]), [['F1', 'spec'], ['F2', 'standards']]);
    const [unanswered] = await a.callbacks.listPending();
    assert.ok(unanswered && unanswered.decisionText.includes('DEMO-A'));
    assert.match(unanswered.decisionText, /What the builder delivered[\s\S]*Wrote the requested export for DEMO-A/);
    assert.match(unanswered.decisionText, /Commit message for the checked tree/);
    assert.match(unanswered.decisionText, /Preserve the expected fixture result for DEMO-A/);
    assert.doesNotMatch(unanswered.decisionText, /Description of a different tree/);
    assert.match(unanswered.decisionText, /Notes are for a later ticket and do not block this landing/);
    assert.match(unanswered.decisionText, /Rejected findings need no action unless you disagree/);
    assert.match(unanswered.decisionText, /session host records your instructions/);
    assert.match(unanswered.decisionText, /Contradictions between reviewers[\s\S]*The fixture exports the wrong value[\s\S]*Keep 42 as the export/);
    const noteHeading = 'Notes for another ticket';
    const refutedHeading = 'Rejected by the verifier';
    const [beforeRefutations, refutations] = unanswered.decisionText.split(refutedHeading);
    const notes = beforeRefutations?.split(noteHeading)[1];
    assert.ok(notes && refutations, unanswered.decisionText);
    assert.match(notes, /Extra guidance for maintainers belongs in a separate ticket/);
    assert.match(notes, /alpha\.cjs:2/);
    assert.doesNotMatch(notes, /The checked module already exports 42/);
    assert.match(refutations, /The checked module already exports 42/);
    assert.match(refutations, /alpha\.cjs:2/);
    assert.doesNotMatch(refutations, /Extra guidance for maintainers belongs in a separate ticket/);
    const [pending] = await b.callbacks.listPending();
    assert.ok(pending?.input && typeof pending.input === 'object' && 'commit' in pending.input);
    assert.match(pending.decisionText, /Notes for another ticket[\s\S]*A manual example belongs in a separate ticket/);
    const approved = pending.input.commit;
    assert.equal(typeof approved, 'string');
    const confirmed = await b.callbacks.claim(pending.requestId, 'offline outcome proof');
    assert.ok(confirmed.ok);
    assert.ok((await b.callbacks.submit(pending.requestId, confirmed.claimToken, 'offline outcome proof', pending.digest, { decision: 'approve' })).ok);
    assert.equal(h.head(), h.base);

    const resumed = h.start();
    assert.equal(resumed.status, 75, resumed.output);
    assert.match(resumed.output, /Waiting for outcome review of DEMO-A/);
    assert.equal(h.head(), approved);
    assert.equal(h.landed(), '1');
    const paths = execFileSync('git', ['-C', h.repo, 'ls-tree', '--name-only', 'main'], { encoding: 'utf8' });
    assert.match(paths, /^bravo\.cjs$/m);
    assert.doesNotMatch(paths, /^(?:alpha|charlie)\.cjs$/m);
    assert.deepEqual(await b.callbacks.listPending(), []);
    assert.deepEqual((await a.callbacks.listPending()).map(item => [item.digest, item.decisionText]),
      [[unanswered.digest, unanswered.decisionText]]);
    assert.equal((await readdir(join(h.workflow, 'worktrees'))).length, 2);
    assert.deepEqual(await h.calls(), [
      'observed readiness DEMO-A', 'open DEMO-A', 'build DEMO-A', 'combined findings for DEMO-A',
      'refuted DEMO-A finding', 'noted DEMO-A finding', 'observed review route',
      'observed readiness DEMO-B', 'open DEMO-B', 'build DEMO-B', 'reviewed large DEMO-B diff', 'combined findings for DEMO-B',
      'noted DEMO-B finding', 'sent back merged DEMO-B item', 'observed review route', 'observed repair progress',
      'build DEMO-B', 'reviewed large DEMO-B diff', 'observed review route', 'observed readiness DEMO-C',
      'open DEMO-A', 'open DEMO-B', 'delivered DEMO-B', 'observed readiness DEMO-C',
    ]);
    assert.ok(resumed.output.split('\n').some(line => line.includes('To discuss this issue') && line.includes(unanswered.requestId)));
    const stop = await a.callbacks.claim(unanswered.requestId, 'offline outcome proof');
    assert.ok(stop.ok);
    assert.ok((await a.callbacks.submit(unanswered.requestId, stop.claimToken, 'offline outcome proof', unanswered.digest, { decision: 'stop' })).ok);
    const declined = h.start();
    assert.equal(declined.status, 1, declined.output);
    assert.match(declined.output, /Stopped outcome review of DEMO-A/i);
    assert.equal(h.head(), approved);
    assert.equal(h.landed(), '1');
    const diffBytes = execFileSync('git', ['-C', h.repo, 'diff', h.base, 'main']).length;
    assert.ok(diffBytes > 32_000);
    console.log(JSON.stringify({ status: 'pass', rejectedAfterRestart: 'DEMO-A', landed: 'DEMO-B', unopened: 'DEMO-C', diffBytes }));
  });

  await fixture(async h => {
    await writeFile(join(h.workflow, 'proof-bindings.ts'), 'export { default } from ' + JSON.stringify(import.meta.url) + ';\n');
    const file = join(h.workflow, 'workflow.ts');
    await writeFile(file, withObservedDecisions(await readFile(file, 'utf8')));
    const ready = join(h.workflow, 'questions', 'ready.ts');
    const question = await readFile(ready, 'utf8');
    const observing = "mode: 'observe', bar: null";
    assert.ok(question.includes(observing));
    await writeFile(ready, question.replace(observing, "mode: 'enforce', bar: 1"));

    const first = h.start();
    assert.equal(first.status, 75, first.output);
    assert.match(first.output, /readiness accepts "start" or "wait"/);
    const inbox = await projectHost(h.repo, 'main', join(h.workflow, 'records'), join(h.workflow, 'worktrees'),
      { workerTimeoutMs: 30_000, tokenBudget: 100_000 }).inbox('DEMO-A');
    const [request] = await inbox.callbacks.listPending();
    assert.ok(request);
    assert.ok(first.output.split('\n').some(line =>
      line.startsWith('To answer, run ') && line.includes(" answer 'DEMO-A' ") && line.includes(request.requestId)), first.output);
    assert.equal(h.head(), h.base);
    assert.ok((await h.calls()).every(call => call.startsWith('observed readiness ')));

    const invalid = h.start('', false, ['answer', 'DEMO-A', request.requestId, '{"readiness":true}']);
    assert.equal(invalid.status, 1, invalid.output);
    assert.deepEqual((await inbox.callbacks.listPending()).map(pending => pending.requestId), [request.requestId]);
    const answer = h.start('', false, ['answer', 'DEMO-A', request.requestId, '{"readiness":"wait"}']);
    assert.equal(answer.status, 0, answer.output);
    assert.match(answer.output, /Recorded decision answer for DEMO-A/);

    const calls = await h.calls();
    const restarted = h.start();
    assert.equal(restarted.status, 75, restarted.output);
    assert.match(restarted.output, /DEMO-A deferred by ticket readiness/);
    assert.deepEqual(await h.calls(), calls);
    assert.deepEqual(await inbox.callbacks.listPending(), []);
    assert.equal(h.head(), h.base);
    console.log(JSON.stringify({ status: 'pass', typedAnswer: 'wait', ticket: 'DEMO-A', unopened: true }));
  });

}
