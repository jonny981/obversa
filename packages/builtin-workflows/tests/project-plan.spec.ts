import { expect, it } from 'vitest';
import { agreedChanges, readPlanProposals } from '../src/project-plan.js';

const why = { reason: 'The importer now supplies dates.', evidence: 'import.ts sets date.' };
const revise = {
  kind: 'revise',
  id: 'B',
  title: 'Validate dates',
  brief: 'Reject invalid dates.',
  ...why,
} as const;
const drop = { kind: 'drop', id: 'C', ...why } as const;
const add = { kind: 'new', title: 'Document dates', brief: 'Explain date validation.', ...why } as const;

it('requires a known remaining issue and a single evidenced proposal per issue', () => {
  expect(readPlanProposals(JSON.stringify({ proposals: [revise, drop, add] }), ['B', 'C'])).toEqual([
    revise,
    drop,
    add,
  ]);
  expect(readPlanProposals('{"proposals":[]}', ['B', 'C'])).toEqual([]);
  for (const proposals of [
    [revise],
    [{ ...revise, id: 'landed' }],
    [drop, drop],
    [{ ...add, evidence: ' ' }],
    [{ ...add, id: 'C' }],
  ]) {
    expect(() => readPlanProposals(JSON.stringify({ proposals }), ['B', 'C'])).toThrow();
  }
});
it('applies only agreed or edited wording and requires a decision on every proposal', () => {
  expect(
    agreedChanges([revise, drop, add], {
      '1': { decision: 'edit', title: 'Validate UTC dates', brief: 'Accept valid UTC dates.' },
      '2': { decision: 'reject' },
      '3': { decision: 'agree' },
    })
  ).toEqual([
    { index: 0, change: { ...revise, title: 'Validate UTC dates', brief: 'Accept valid UTC dates.' } },
    { index: 2, change: add },
  ]);
  expect(() => agreedChanges([drop], {})).toThrow();
});

import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCallbackClient, type TeamSeat } from '@obversa/runtime';
import { runProjectPlan } from '../src/project-plan.js';
import { readPrompt } from '../src/workflow-files.js';

it.each(['edit', 'retry', 'keep'] as const)(
  'recovers a project plan through the normal pipeline (%s)',
  async (mode) => {
    const cwd = await mkdtemp(join(tmpdir(), 'project-plan-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      git('init', '-q');
      await writeFile(join(cwd, 'import.ts'), 'old handling\n');
      git('add', 'import.ts');
      const base = git('write-tree');
      await writeFile(join(cwd, 'import.ts'), 'delivered handling\n');
      git('add', 'import.ts');
      const tree = git('write-tree');
      await writeFile(join(cwd, 'import.ts'), 'unreviewed scratch change\n');
      const callbacks = createCallbackClient();
      let calls = 0;
      const written: unknown[] = [];
      const keys: string[] = [];
      let retry = true;
      const selection = {
        adapter: 'fixture',
        provider: 'fixture',
        modelFamily: 'fixture',
        model: 'review',
        tools: ['read_file', 'write_file'],
        adapterVersion: '1',
        executable: null,
        capabilities: [],
      };
      const seat: TeamSeat = {
        identity: selection,
        engine: {
          name: 'fixture',
          async run(request) {
            expect(request.tools).toEqual(['read_file']);
            expect(request.prompt).toContain('A delivered');
            expect(request.prompt).toContain('-old handling');
            expect(request.prompt).toContain('+delivered handling');
            expect(request.prompt).not.toContain('unreviewed scratch change');
            calls++;
            return {
              requested: selection,
              effective: selection,
              usage: { kind: 'unknown' },
              parts: [
                {
                  kind: 'assistant',
                  final: true,
                  text: JSON.stringify({
                    proposals: mode === 'keep' ? [{ kind: 'keep', id: 'B', ...why }] : [revise, add],
                  }),
                },
              ],
            };
          },
        },
      };
      const issue = {
        id: 'B',
        identifier: 'APP-42',
        title: 'Dates',
        brief: 'before',
        state: 'ready',
        priority: 1,
        blockedBy: [],
        relations: [],
      };
      const input = {
        seat,
        gate: 'agree-plan',
        snapshot: { goal: 'Dates', description: 'Dates', issues: [issue] },
        delivered: {
          id: 'A',
          title: 'First',
          outcome: 'A delivered',
          decisions: [],
          files: ['import.ts'],
          candidate: { base, tree },
        },
        planPrompt: readPrompt(import.meta.url, '../assets/ticket/prompts/review-plan.md'),
        agreePrompt: readPrompt(import.meta.url, '../assets/ticket/prompts/agree-plan.md'),
        apply: async (change: unknown, key: string) => {
          keys.push(key);
          if (mode === 'retry' && (change as { kind: string }).kind === 'new' && retry) {
            retry = false;
            throw Error('tracker unavailable');
          }
          written.push({ change, key });
        },
      };
      const options = { cwd, callbacks, recordTo: join(cwd, 'record.jsonl') };
      const first = await runProjectPlan(input, options);
      if (mode === 'keep') {
        expect(first.status).toBe('pass');
        expect(await callbacks.listPending()).toEqual([]);
        expect(written).toEqual([]);
        return;
      }
      expect(first.status, JSON.stringify(first)).toBe('paused');
      expect(first.data).toMatchObject({ gateId: 'agree-plan' });
      expect((await runProjectPlan(input, options)).status).toBe('paused');
      expect(written).toEqual([]);
      const [request] = await callbacks.listPending();
      expect(request!.decisionText).toContain('APP-42');
      expect(request!.decisionText).toContain('Dates');
      expect(request!.decisionText).toContain('before');
      expect(request!.decisionText).toContain('Reject invalid dates.');
      expect(request!.decisionText).toContain(why.evidence);
      const claim = await callbacks.claim(request!.requestId, 'owner');
      if (!claim.ok) throw Error('Expected owner request');
      expect(
        (
          await callbacks.submit(request!.requestId, claim.claimToken, 'owner', request!.digest, {
            '1': { decision: 'edit', title: 'UTC', brief: 'Store UTC dates.' },
            '2': { decision: mode === 'retry' ? 'agree' : 'reject' },
          })
        ).ok
      ).toBe(true);
      if (mode === 'retry') {
        const interrupted = await runProjectPlan(input, options);
        expect(interrupted.status).toBe('paused');
        expect(interrupted.summary).toContain('tracker unavailable');
      }
      const final = await runProjectPlan(input, options);
      expect(final?.status, JSON.stringify(final)).toBe('pass');
      expect((await runProjectPlan(input, options))?.status).toBe('pass');
      expect(written).toEqual([
        {
          change: { ...revise, title: 'UTC', brief: 'Store UTC dates.' },
          key: expect.stringMatching(/^sha256:/),
        },
        ...(mode === 'retry' ? [{ change: add, key: expect.stringMatching(/^sha256:/) }] : []),
      ]);
      if (mode === 'retry') {
        expect(keys).toHaveLength(3);
        expect(keys[2]).toBe(keys[1]);
      }
      expect(calls).toBe(1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
);
