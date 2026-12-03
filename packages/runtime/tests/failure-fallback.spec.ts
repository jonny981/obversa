import { describe, it, expect } from 'vitest';

import { classifyEngineFailure, LANE_DEAD_FAILURES } from '../src/engines/failure.ts';
import { fallbackEngine, type FallbackInfo } from '../src/engines/fallback.ts';
import { LoopError } from '../src/core/errors.ts';
import type { AgentRequest, Engine } from '../src/engines/engine.ts';
import { finalResultText } from '../src/runtime/result-parts.ts';
import { fixtureResult, fixtureUsage } from './engine-fixture.ts';

describe('classifyEngineFailure', () => {
  it('maps typed LoopError limit codes', () => {
    expect(
      classifyEngineFailure(new LoopError({ code: 'RATE_LIMIT', message: 'x' })),
    ).toBe('rate-limit');
    expect(
      classifyEngineFailure(new LoopError({ code: 'QUOTA', message: 'x' })),
    ).toBe('quota');
    expect(
      classifyEngineFailure(new LoopError({ code: 'TIMEOUT', message: 'x' })),
    ).toBe('timeout');
  });

  it('classifies the field vocabulary by message', () => {
    expect(classifyEngineFailure(new Error('Credit balance is too low'))).toBe('billing');
    expect(classifyEngineFailure(new Error('401 Unauthorized'))).toBe('auth');
    expect(classifyEngineFailure(new Error('invalid api key provided'))).toBe('auth');
    expect(classifyEngineFailure(new Error('model claude-opus-9 not found'))).toBe('model-unavailable');
    expect(classifyEngineFailure(new Error('monthly usage limit reached'))).toBe('quota');
    expect(classifyEngineFailure(new Error('429 Too Many Requests'))).toBe('rate-limit');
    expect(
      classifyEngineFailure(
        new Error("HTTP 400: Invalid value: 'max'. Supported values are: high, xhigh"),
      ),
    ).toBe('invalid-config');
    expect(classifyEngineFailure(new Error('503 Service Unavailable'))).toBe(
      'transient',
    );
    expect(classifyEngineFailure(new Error('599 upstream failure'))).toBe(
      'transient',
    );
    expect(classifyEngineFailure(new Error('request timed out after 60s'))).toBe('timeout');
    expect(classifyEngineFailure(new Error('something exploded'))).toBe('unknown');
  });

  it('classifies a missing binary via errno', () => {
    const enoent = Object.assign(new Error('spawn claude ENOENT'), {
      code: 'ENOENT',
    });
    expect(classifyEngineFailure(enoent)).toBe('missing-cli');
  });

  it('treats quota as lasting and rate limits as temporary', () => {
    expect(LANE_DEAD_FAILURES.has('auth')).toBe(true);
    expect(LANE_DEAD_FAILURES.has('missing-cli')).toBe(true);
    expect(LANE_DEAD_FAILURES.has('invalid-config')).toBe(true);
    expect(LANE_DEAD_FAILURES.has('rate-limit')).toBe(false);
    expect(LANE_DEAD_FAILURES.has('quota')).toBe(true);
    expect(LANE_DEAD_FAILURES.has('transient')).toBe(false);
  });
});

function engineThat(name: string, behavior: () => Promise<string>): Engine {
  return {
    name,
    async run(req: AgentRequest, onEvent) {
      const text = await behavior();
      const usage = fixtureUsage();
      onEvent({ type: 'usage', usage, model: name });
      return fixtureResult(text, { model: name, usage });
    },
  };
}

const req: AgentRequest = { prompt: 'work' };
const signal = new AbortController().signal;

describe('fallbackEngine', () => {
  it('keeps a required session on the original engine when that engine fails', async () => {
    let substituteCalls = 0;
    const primary = engineThat('primary', async () => { throw new Error('401 Unauthorized'); });
    const substitute = engineThat('substitute', async () => { substituteCalls++; return 'fresh'; });
    const chain = fallbackEngine([primary, substitute]);
    const request = { ...req, sessionHandle: 'saved', requireSessionContinuation: true };
    await expect(chain.run(request, () => {}, signal)).rejects.toThrow('Unauthorized');
    await expect(chain.run(request, () => {}, signal)).rejects.toThrow();
    expect(substituteCalls).toBe(0);
  });

  it('falls over to the next lane on a lane-dead failure, and latches', async () => {
    let deadCalls = 0;
    const reroutes: FallbackInfo[] = [];
    const dead = engineThat('dead', async () => {
      deadCalls += 1;
      throw new Error('invalid api key');
    });
    const live = engineThat('live', async () => 'from the live lane');
    const engine = fallbackEngine([dead, live], {
      onFallback: (info) => reroutes.push(info),
    });

    const first = await engine.run(req, () => {}, signal);
    expect(finalResultText(first)).toBe('from the live lane');
    expect(reroutes).toEqual([
      expect.objectContaining({ from: 'dead', to: 'live', failure: 'auth' }),
    ]);

    // Latched: the dead lane is not retried on the next call.
    await engine.run(req, () => {}, signal);
    expect(deadCalls).toBe(1);
  });

  it('does NOT swallow rate limits by default (the onLimit policy owns them)', async () => {
    const throttled = engineThat('throttled', async () => {
      throw new LoopError({ code: 'RATE_LIMIT', message: '429', retryAfterMs: 100 });
    });
    const live = engineThat('live', async () => 'never reached');
    const engine = fallbackEngine([throttled, live]);
    await expect(engine.run(req, () => {}, signal)).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
  });

  it('falls back on quota by default and keeps the exhausted engine skipped', async () => {
    let exhaustedCalls = 0;
    const outOfQuota = engineThat('quota', async () => {
      exhaustedCalls += 1;
      throw new LoopError({ code: 'QUOTA', message: 'usage limit' });
    });
    const live = engineThat('live', async () => 'hopped');
    const engine = fallbackEngine([outOfQuota, live]);
    expect(finalResultText(await engine.run(req, () => {}, signal))).toBe('hopped');
    expect(finalResultText(await engine.run(req, () => {}, signal))).toBe('hopped');
    expect(exhaustedCalls).toBe(1);
  });

  it('keeps an explicit fallback trigger override authoritative', async () => {
    let fallbackCalls = 0;
    const outOfQuota = engineThat('quota', async () => {
      throw new LoopError({ code: 'QUOTA', message: 'usage limit' });
    });
    const live = engineThat('live', async () => {
      fallbackCalls += 1;
      return 'not reached';
    });
    const engine = fallbackEngine([outOfQuota, live], { on: ['auth'] });
    await expect(engine.run(req, () => {}, signal)).rejects.toMatchObject({ code: 'QUOTA' });
    expect(fallbackCalls).toBe(0);
  });

  it('fails with the last lane error when every lane is dead', async () => {
    const a = engineThat('a', async () => {
      throw new Error('invalid api key');
    });
    const b = engineThat('b', async () => {
      throw new Error('credit balance too low');
    });
    const engine = fallbackEngine([a, b]);
    await expect(engine.run(req, () => {}, signal)).rejects.toThrow(
      'credit balance too low',
    );
    // Both latched: the next call has nowhere to go and says so.
    await expect(engine.run(req, () => {}, signal)).rejects.toThrow();
  });

  it('names the chain', () => {
    const claude = engineThat('claude-cli', async () => 'claude');
    const codex = engineThat('codex', async () => 'codex');
    const engine = fallbackEngine([claude, codex]);
    expect(engine.name).toBe('fallback(claude-cli -> codex)');
  });
});
