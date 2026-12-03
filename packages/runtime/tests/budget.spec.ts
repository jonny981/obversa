import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { agentJob, loop, run } from '../src/api.ts';
import type { Engine } from '../src/api.ts';
import { Budget } from '../src/core/budget.ts';
import { assertBudget, tokenBudgetSnapshot } from '../src/workflow-support.ts';
import { fixtureResult, fixtureUsage } from './engine-fixture.ts';

function usageEngine(perCall = 200): Engine {
  return {
    name: 'usage-mock',
    async run(_request, onEvent) {
      const usage = fixtureUsage(perCall / 2, perCall / 2);
      onEvent({ type: 'usage', usage, model: 'usage-mock' });
      return fixtureResult('ok', { usage, model: 'usage-mock' });
    },
  };
}

function failingAgent() {
  return agentJob({
    label: 'worker',
    prompt: 'go',
    outcome: () => ({ status: 'fail' as const }),
  });
}

describe('Budget', () => {
  it('checks headroom and unknown usage for host-managed engine calls', () => {
    const log=()=>{};
    const headroom=new Budget({limit:100,headroom:40});
    headroom.add(60);
    expect(()=>assertBudget({budget:headroom,log})).toThrow(expect.objectContaining({code:'BUDGET'}));
    const unknown=new Budget({limit:100});
    unknown.addUsage({kind:'unknown'});
    expect(()=>assertBudget({budget:unknown,log})).toThrow(expect.objectContaining({code:'BUDGET'}));
  });

  it('counts newly read input and output when a continued session reuses cached input', () => {
    const budget = new Budget({ limit: 100 });
    budget.addUsage({ kind: 'reported', inputTokens: 120, cacheReadInputTokens: 90, outputTokens: 5 });
    expect(budget.spent()).toBe(35);
    expect(budget.exceeded()).toBe(false);
  });

  it('gives workflow facts a read-only view of the run’s token spend', async () => {
    const job = async (ctx: Parameters<ReturnType<typeof agentJob>>[0]) =>
      ({ status: 'pass' as const, data: tokenBudgetSnapshot(ctx) });
    expect((await run(job)).outcome.data).toBeUndefined();
    expect((await run(job, { budget: 150 })).outcome.data).toEqual({ limit: 150, spent: 0, remaining: 150 });
  });

  it('restores spent tokens on resume when no callback or checkpoint has been written', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'budget-resume-'));
    try {
      const job = agentJob({ label: 'worker', prompt: 'go' });
      const options = { cwd, recordTo: join(cwd, 'run.jsonl'), budget: 100, engine: 'usage', engines: { usage: usageEngine(100) } };
      const first = await run(job, options);
      expect(first.budget?.spent).toBe(100);
      const again = await run(job, { ...options, resume: true });
      expect(again.outcome.error?.code).toBe('BUDGET');
      expect(again.budget?.spent).toBe(100);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  });

  it('tracks its limit and ignores invalid usage', () => {
    const budget = new Budget({ limit: 100 });
    budget.add(60);
    budget.add(-5);
    budget.add(Number.NaN);
    expect(budget.spent()).toBe(60);
    expect(budget.remaining()).toBe(40);
    expect(budget.exceeded()).toBe(false);

    budget.add(50);
    expect(budget.spent()).toBe(110);
    expect(budget.remaining()).toBe(0);
    expect(budget.exceeded()).toBe(true);
  });

  it('reserves configured headroom before the hard cap', () => {
    const budget = new Budget({ limit: 100, headroom: 30 });
    budget.add(75);
    expect(budget.exceeded()).toBe(true);
  });

  it('stops engine calls when a hard run budget is exhausted', async () => {
    const { outcome, budget } = await run(
      loop({ name: 'bounded', body: failingAgent(), max: 10 }),
      {
        engine: 'usage',
        engines: { usage: usageEngine() },
        budget: 500,
        onLimit: 'fail',
      },
    );

    expect(outcome.status).toBe('fail');
    expect(outcome.error?.code).toBe('BUDGET');
    expect(budget?.spent).toBeGreaterThanOrEqual(500);
  });

  it('lets a soft budget finish through the normal loop cap', async () => {
    const { outcome } = await run(
      loop({ name: 'soft', body: failingAgent(), max: 3 }),
      {
        engine: 'usage',
        engines: { usage: usageEngine() },
        budget: { limit: 100, soft: true },
      },
    );

    expect(outcome.status).toBe('exhausted');
  });

  it('stops a measured budget after an engine reports unknown usage', async () => {
    let calls = 0;
    const unknown: Engine = {
      name: 'unknown-usage',
      async run(_request, onEvent) {
        calls += 1;
        const usage = { kind: 'unknown' as const };
        onEvent({ type: 'usage', usage, model: 'unknown-usage' });
        return fixtureResult('not done', {
          model: 'unknown-usage',
          usage,
        });
      },
    };

    const { outcome } = await run(
      loop({ name: 'bounded', body: failingAgent(), max: 3 }),
      {
        engine: 'unknown',
        engines: { unknown },
        budget: 100,
      },
    );

    expect(calls).toBe(1);
    expect(outcome).toMatchObject({
      status: 'paused',
      error: { code: 'BUDGET' },
    });
    expect(outcome.summary).toContain('usage is unknown');
  });
});
