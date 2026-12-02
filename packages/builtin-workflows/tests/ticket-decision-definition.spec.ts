import { describe, expect, expectTypeOf, it } from 'vitest';
import { decision, decisionValue, defineQuestions, ticketFacts, type OutputValue } from '../src/ticket-decision-definition.js';

const questions = defineQuestions({
  destination: { type: 'choice', question: 'Proceed?', levels: { start: 'Can start.', wait: 'Needs work.' }, mode: 'observe', bar: null },
  blocked: { type: 'noul', question: 'Blocked?', levels: { true: 'Blocked.', false: 'Clear.' }, mode: 'enforce', bar: 0.8 },
  count: { type: 'score', question: 'How much?', levels: ['None.', 'Some.'], mode: 'observe', bar: null },
});
describe('decision authoring', () => {
  const ready = decision({ name: 'ready', engine: 'jev', questions, facts: { ticket: ticketFacts.intake.ticket },
    on: { property: 'destination', branches: { start: 'build', wait: 'defer' } } });
  it('makes each output available as a typed input', () => {
    expect(ready.output.blocked).toEqual({ kind: 'decision-output', stage: 'ready', property: 'blocked' });
    expectTypeOf<OutputValue<typeof ready.output.blocked>>().toEqualTypeOf<boolean>();
    expectTypeOf<OutputValue<typeof ready.output.destination>>().toEqualTypeOf<'start' | 'wait' | null>();
    expectTypeOf<OutputValue<typeof ready.output.count>>().toEqualTypeOf<number | null>();
    // @ts-expect-error Misspelled output properties are unavailable.
    void ready.output.destinaton;
  });
  it('lets an ordinary later job read the typed value from its declared dependency', () => {
    const needs = { ready: { status: 'pass' as const, data: { properties: { blocked: false } } } };
    const blocked = decisionValue({ needs }, ready.output.blocked);
    expectTypeOf(blocked).toEqualTypeOf<boolean>();
    expect(blocked).toBe(false);
    expect(() => decisionValue({ needs }, ready.output.count)).toThrow(/ready.count/);
  });
  it('rejects invalid branch keys even from untyped declarations', () => {
    const base = { name: 'bad', engine: 'jev', questions, facts: {} };
    // @ts-expect-error Misspelled choice key.
    expect(() => decision({ ...base, on: { property: 'destination', branches: { starts: 'build', wait: 'defer' } } })).toThrow(/branch/);
    // @ts-expect-error Misspelled property.
    expect(() => decision({ ...base, on: { property: 'destinaton', branches: { start: 'build', wait: 'defer' } } })).toThrow(/property/);
  });
});
